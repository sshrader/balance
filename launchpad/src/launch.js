// Browser side of the My Bag launcher (adapted from TrumpPad): builds a Raydium LaunchLab launch, checks it, has the wallet approve it, sends it.
// Bundled to dist/launch.js by build.mjs and exposed as window.MyBagLaunch.
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID, createCloseAccountInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import {
  Raydium, TxVersion, DEV_API_URLS, LaunchpadConfig, PlatformConfig,
  getPdaLaunchpadConfigId, getPdaPlatformId
} from '@raydium-io/raydium-sdk-v2';
import BN from 'bn.js';
import { checkLaunchTx, MAX_BATCH } from './guard.js';
import { vaultPair, swapKeys, withUpgradedVaults } from './vaults.js';
import { PUBLIC_DEVNET, signInTime, explorerTx, message, open, phase, sendAndPoll, signAndSend } from './common.js';

const COST_PER_COIN = 0.03; // rough rent and network fees for one launch, in SOL

function loadRaydium(cfg, conn, owner) {
  return Raydium.load(Object.assign(
    { connection: conn, owner, cluster: cfg.mainnet ? 'mainnet' : 'devnet', disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: 'confirmed' },
    cfg.mainnet ? {} : { urlConfigs: DEV_API_URLS }
  ));
}
const priority = (cfg, units) => (cfg.priority ? { units, microLamports: cfg.priority } : undefined);

export async function airdrop(address, sol) {
  const conn = new Connection(PUBLIC_DEVNET, 'confirmed'); // the faucet lives on the public server
  const latest = await conn.getLatestBlockhash('confirmed');
  const sig = await conn.requestAirdrop(new PublicKey(address), (sol || 1) * LAMPORTS_PER_SOL);
  await conn.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
  return sig;
}

// coins: [{ id, name, symbol, uri, buySol }]. Returns one result per coin: { id, symbol, mint, ok, signature, atomic, error, buyError }.
export async function launchBatch(opts, step) {
  const { cluster, wallet, user, programId, platformId, coins } = opts;
  if (!coins.length || coins.length > MAX_BATCH) throw new Error('Launch one coin at a time.');
  const userKey = new PublicKey(user), program = new PublicKey(programId), platformKey = new PublicKey(platformId);

  const ctx = await phase(step, 'Network and wallet check', async (done) => {
    const { cfg, conn } = await open(cluster);
    const configId = getPdaLaunchpadConfigId(program, NATIVE_MINT, 0, 0).publicKey; // SOL pairs, constant product curve
    const [conf, plat, bal] = await Promise.all([conn.getAccountInfo(configId), conn.getAccountInfo(platformKey), conn.getBalance(userKey)]);
    if (!conf) throw new Error('The LaunchLab curve settings were not found on ' + cfg.label + '.');
    if (!plat || !plat.owner.equals(program)) throw new Error('The platform account was not found on ' + cfg.label + '. Check PLATFORM_ID.');
    const need = coins.reduce((s, c) => s + c.buySol * 1.03 + COST_PER_COIN, 0);
    if (bal / LAMPORTS_PER_SOL < need) throw new Error('This wallet has ' + (bal / LAMPORTS_PER_SOL).toFixed(3) + ' SOL and the batch needs about ' + need.toFixed(3) + ' SOL.');
    done('ok', cfg.label + ', ' + (bal / LAMPORTS_PER_SOL).toFixed(3) + ' SOL available');
    return { cfg, conn, configId, configInfo: LaunchpadConfig.decode(conf.data), platform: PlatformConfig.decode(plat.data) };
  });
  const { cfg, conn } = ctx;
  const raydium = await loadRaydium(cfg, conn, userKey);

  const built = [];
  for (const coin of coins) {
    await phase(step, 'Build $' + coin.symbol, async (done) => {
      const mint = Keypair.generate();
      const lamports = new BN(Math.round(coin.buySol * LAMPORTS_PER_SOL));
      const out = await raydium.launchpad.createLaunchpad({
        programId: program, platformId: platformKey, mintA: mint.publicKey, decimals: 6,
        name: coin.name, symbol: coin.symbol, uri: coin.uri, migrateType: 'cpmm',
        configId: ctx.configId, configInfo: ctx.configInfo, platformAllowConfig: !!ctx.platform.restrictGlobalConfig,
        txVersion: TxVersion.V0, slippage: new BN(100), buyAmount: lamports, createOnly: lamports.isZero(),
        extraSigners: [mint], computeBudgetConfig: priority(cfg, 400000)
      });
      const txs = out.transactions;
      for (let i = 0; i < txs.length; i++) await checkLaunchTx(conn, txs[i], { user: userKey, mint: mint.publicKey, program, platform: platformKey, lamports, first: i === 0 });
      built.push({ coin, mint, txs, lamports });
      done('ok', (txs.length === 1 ? 'one transaction' : txs.length + ' transactions: the first buy is NOT in the same transaction as the launch') + ', checked');
    });
  }

  await phase(step, 'Dry run', async (done) => {
    const simulate = (tx) => conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    const pairs = [vaultPair.platform(program, platformKey, NATIVE_MINT), vaultPair.creator(program, userKey, NATIVE_MINT)];
    for (const b of built) {
      let sim = await simulate(b.txs[0]);
      // InvalidInput (6002) on the first buy: this program version wants the newer fee vault addresses.
      if (sim.value.err && /"Custom":6002/.test(JSON.stringify(sim.value.err)) && (sim.value.logs || []).some((l) => /buy_exact_in/.test(l))) {
        const txs = [];
        for (let i = 0; i < b.txs.length; i++) {
          const tx = await withUpgradedVaults(conn, b.txs[i], program, pairs);
          await checkLaunchTx(conn, tx, { user: userKey, mint: b.mint.publicKey, program, platform: platformKey, lamports: b.lamports, first: i === 0 });
          txs.push(tx);
        }
        b.txs = txs;
        sim = await simulate(b.txs[0]);
      }
      if (sim.value.err) throw new Error('$' + b.coin.symbol + ' was rejected: ' + JSON.stringify(sim.value.err) + '. ' + (sim.value.logs || []).slice(-4).join(' | '));
    }
    done('ok', 'The network accepts every launch');
  });

  let latest;
  await phase(step, 'Approve in your wallet', async (done) => {
    if (typeof wallet.signAllTransactions !== 'function') throw new Error('This wallet cannot approve several transactions at once.');
    const all = built.flatMap((b) => b.txs);
    const approved = await signInTime(conn, (blockhash) => {
      for (const t of all) { t.message.recentBlockhash = blockhash; t.signatures = t.signatures.map(() => new Uint8Array(64)); }
      return wallet.signAllTransactions(all);
    }, (text) => done('run', text));
    latest = approved.latest;
    const signed = approved.signed;
    // The wallet signs first, then each new coin signs its own transaction.
    let n = 0;
    for (const b of built) {
      b.txs = b.txs.map(() => signed[n++]);
      for (const t of b.txs) {
        const signers = t.message.staticAccountKeys.slice(0, t.message.header.numRequiredSignatures);
        if (signers.some((k) => k.equals(b.mint.publicKey))) t.sign([b.mint]);
      }
    }
    done('ok', all.length + ' transaction' + (all.length === 1 ? '' : 's') + ' approved');
  });

  // Coins are sent side by side and succeed or fail on their own. One coin's transactions go in order.
  return await Promise.all(built.map(async (b) => {
    const done = step('Launch $' + b.coin.symbol);
    const res = { id: b.coin.id, symbol: b.coin.symbol, mint: b.mint.publicKey.toBase58(), ok: false, signature: '', atomic: b.txs.length === 1, error: '', buyError: '' };
    for (let i = 0; i < b.txs.length; i++) {
      try {
        const sig = await sendAndPoll(conn, b.txs[i].serialize(), latest.lastValidBlockHeight);
        if (i === 0) { res.ok = true; res.signature = sig; }
      } catch (e) {
        if (i === 0) { res.error = message(e); res.signature = e.signature || ''; res.unknown = !!e.signature && !e.failed; }
        else res.buyError = message(e);
        break;
      }
    }
    if (res.ok) done(res.buyError ? 'warn' : 'ok', res.buyError ? 'Created, but the first buy did not go through: ' + res.buyError : 'Created', explorerTx(cfg, res.signature));
    else done('err', res.error, res.signature ? explorerTx(cfg, res.signature) : '');
    return res;
  }));
}

// ---------- creator fees ----------

const vaultBalance = async (conn, vault) => {
  const info = await conn.getAccountInfo(vault);
  return info ? Number((await conn.getTokenAccountBalance(vault)).value.uiAmountString) : 0;
};

// The upgraded program's vault is used once it exists; otherwise the address the SDK knows.
async function liveVault(conn, pair) { return (await conn.getAccountInfo(pair.upgraded)) ? { key: pair.upgraded, upgraded: true } : { key: pair.sdk, upgraded: false }; }

export async function creatorFees(cluster, programId, address) {
  const { conn } = await open(cluster);
  const v = await liveVault(conn, vaultPair.creator(new PublicKey(programId), new PublicKey(address), NATIVE_MINT));
  return vaultBalance(conn, v.key);
}
// The one wallet that may claim a platform's fees: the wallet that created the platform.
export async function platformClaimWallet(cluster, programId, platformId) {
  const { conn } = await open(cluster);
  const info = await conn.getAccountInfo(new PublicKey(platformId));
  if (!info || !info.owner.equals(new PublicKey(programId))) throw new Error('The platform account was not found on this network. Check PLATFORM_ID.');
  return PlatformConfig.decode(info.data).platformClaimFeeWallet.toBase58();
}
export async function platformFees(cluster, programId, platformId) {
  const { conn } = await open(cluster);
  const v = await liveVault(conn, vaultPair.platform(new PublicKey(programId), new PublicKey(platformId), NATIVE_MINT));
  return vaultBalance(conn, v.key);
}

// A claim states its own compute limit and priority fee, so the wallet has less to work out before it shows the fee.
function setBudget(tx, cfg) {
  if (tx.instructions.some((i) => i.programId.equals(ComputeBudgetProgram.programId))) return;
  tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cfg.priority || 10000 }));
}

// Fees arrive as wrapped SOL. Closing that account in the same transaction turns it back into ordinary SOL.
const unwrap = (userKey) => createCloseAccountInstruction(getAssociatedTokenAddressSync(NATIVE_MINT, userKey, false, TOKEN_PROGRAM_ID), userKey, userKey);

export async function claimCreatorFees({ cluster, programId, wallet, user }, step) {
  const { cfg, conn } = await open(cluster);
  const userKey = new PublicKey(user);
  const raydium = await loadRaydium(cfg, conn, userKey);
  const program = new PublicKey(programId), pair = vaultPair.creator(program, userKey, NATIVE_MINT);
  const { transaction } = await raydium.launchpad.claimCreatorFee({ programId: program, mintB: NATIVE_MINT, txVersion: TxVersion.LEGACY });
  if ((await liveVault(conn, pair)).upgraded) swapKeys(transaction.instructions, program, [pair]);
  transaction.add(unwrap(userKey));
  setBudget(transaction, cfg);
  return signAndSend(step, conn, cfg, wallet, userKey, transaction, 'claim');
}

export async function claimPlatformFees({ cluster, programId, platformId, wallet, user }, step) {
  const { cfg, conn } = await open(cluster);
  const userKey = new PublicKey(user);
  const owner = await platformClaimWallet(cluster, programId, platformId);
  if (owner !== user) throw new Error('Platform fees can only be claimed by ' + owner + ', the wallet that created the platform. Switch Phantom to that account and try again.');
  const raydium = await loadRaydium(cfg, conn, userKey);
  const program = new PublicKey(programId), pair = vaultPair.platform(program, new PublicKey(platformId), NATIVE_MINT);
  const { transaction } = await raydium.launchpad.claimVaultPlatformFee({ programId: program, platformId: new PublicKey(platformId), mintB: NATIVE_MINT, txVersion: TxVersion.LEGACY });
  if ((await liveVault(conn, pair)).upgraded) swapKeys(transaction.instructions, program, [pair]);
  transaction.add(unwrap(userKey));
  setBudget(transaction, cfg);
  return signAndSend(step, conn, cfg, wallet, userKey, transaction, 'platform fee claim');
}

// ---------- the owner's one-time platform setup ----------

// Creates this site's own LaunchLab platform account, so the platform fee goes to the signing wallet. Returns its address.
export async function createPlatform({ cluster, programId, wallet, user, web, img, feeBps, creatorFeeBps }, step) {
  const { cfg, conn } = await open(cluster);
  const userKey = new PublicKey(user), program = new PublicKey(programId);
  const platformId = getPdaPlatformId(program, userKey).publicKey;
  if (await conn.getAccountInfo(platformId)) { step('Platform')('ok', 'This wallet already has a platform account'); return platformId.toBase58(); }
  if (!(feeBps >= 0 && feeBps <= 200)) throw new Error('The platform fee must be 0 to 2%.');
  if (!(creatorFeeBps >= 0 && creatorFeeBps <= 50)) throw new Error('The creator fee must be 0 to 0.5%.');
  const raydium = await loadRaydium(cfg, conn, userKey);
  const cpmm = await raydium.api.getCpmmConfigs();
  const first = cpmm.find((c) => c.index === 0) || cpmm[0];
  if (!first) throw new Error('Could not read the CPMM pool settings from Raydium.');
  const { transaction } = await raydium.launchpad.createPlatformConfig({
    programId: program, platformAdmin: userKey, platformClaimFeeWallet: userKey, platformLockNftWallet: userKey, platformVestingWallet: userKey,
    cpConfigId: new PublicKey(first.id), transferFeeExtensionAuth: userKey,
    // At graduation 90% of the pool's liquidity is burned and 10% is locked for the platform.
    migrateCpLockNftScale: { platformScale: new BN(100000), creatorScale: new BN(0), burnScale: new BN(900000) },
    feeRate: new BN(Math.round(feeBps * 100)), creatorFeeRate: new BN(Math.round(creatorFeeBps * 100)),
    name: 'My Bag', web, img, txVersion: TxVersion.LEGACY
  });
  await signAndSend(step, conn, cfg, wallet, userKey, transaction, 'platform setup');
  return platformId.toBase58();
}
