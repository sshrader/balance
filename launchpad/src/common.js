// Network access, step logging and transaction sending shared by both launchpads.
import { Connection } from '@solana/web3.js';

export const PUBLIC_DEVNET = 'https://api.devnet.solana.com';
// Both networks go through this site's admin-only RPC proxy. The page sets MYBAG_ADMIN_TOKEN, which is sent with every call.
const CLUSTERS = {
  devnet: { label: 'Devnet', rpc: () => window.location.origin + '/api/admin/rpc/devnet', explorer: 'devnet' },
  mainnet: { label: 'Mainnet', rpc: () => window.location.origin + '/api/admin/rpc/mainnet', explorer: null, mainnet: true, priority: 300000 }
};
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export function message(e) {
  if (e && e.code === 4001) return 'You declined the request.';
  let m = (e && e.message) || String(e);
  const logs = e && e.logs;
  if (Array.isArray(logs) && logs.length) m += ' Logs: ' + logs.slice(-3).join(' | ');
  return m;
}
// Runs one named step. fn(done) calls done('ok', detail, href) itself; a throw marks the step as failed.
export async function phase(step, label, fn) {
  const done = step(label);
  try { return await fn(done); }
  catch (e) { done('err', message(e)); throw e; }
}
export function config(cluster) {
  const base = CLUSTERS[cluster];
  if (!base) throw new Error('Unknown network: ' + cluster);
  return Object.assign({}, base, { rpc: base.rpc() });
}
export const explorerTx = (cfg, sig) => 'https://explorer.solana.com/tx/' + sig + (cfg.explorer ? '?cluster=' + cfg.explorer : '');

// Connects and refuses to continue if the RPC is not the network the page says it is.
export async function open(cluster) {
  const cfg = config(cluster);
  const conn = new Connection(cfg.rpc, { commitment: 'confirmed', httpHeaders: { Authorization: 'Bearer ' + (globalThis.MYBAG_ADMIN_TOKEN || '') } });
  const genesis = await conn.getGenesisHash();
  if (!!cfg.mainnet !== (genesis === MAINNET_GENESIS)) throw new Error('The RPC is not answering as ' + cfg.label + '. Refusing to continue.');
  return { cfg, conn };
}
const isRateLimit = (e) => /\b429\b|too many requests/i.test(String((e && e.message) || e));
// RPC servers limit how fast transactions may be sent (the free public devnet one strictly), so sends take turns.
export const SEND_GAP = 1200;
let turn = Promise.resolve();
function spacedSend(conn, raw, opts) {
  const mine = turn;
  turn = mine.then(() => wait(SEND_GAP));
  return mine.then(() => conn.sendRawTransaction(raw, opts));
}

// Waits for a transaction by polling, re-sending the same signed bytes now and then (it can only land once).
export async function sendAndPoll(conn, raw, lastValidBlockHeight) {
  let sig = null, stale = 0, refused = 0;
  while (!sig) {
    try { sig = await spacedSend(conn, raw, { skipPreflight: stale >= 4, preflightCommitment: 'processed' }); }
    catch (e) {
      if (isRateLimit(e)) {
        // A refused send never reached the network, so trying the same signed bytes again is safe.
        if (++refused > 4) throw new Error('The RPC server refused to send it (too many requests), so nothing was sent. Wait a minute and try again.');
        await wait(2000 * refused);
      } else if (/blockhash not found/i.test(String((e && e.message) || e)) && ++stale < 6) await wait(1200);
      else throw e;
    }
  }
  for (let i = 0; i < 80; i++) {
    let st = null;
    try { st = (await conn.getSignatureStatuses([sig])).value[0]; } catch (e) { /* ask again */ }
    if (st && st.err) throw Object.assign(new Error('Transaction failed: ' + JSON.stringify(st.err)), { signature: sig, failed: true });
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    if (i > 0 && i % 4 === 0) {
      try { await spacedSend(conn, raw, { skipPreflight: true, maxRetries: 0 }); } catch (e) { /* the first send may have landed */ }
      let height = 0; try { height = await conn.getBlockHeight('confirmed'); } catch (e) { /* ask again */ }
      if (height > lastValidBlockHeight) {
        const last = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
        if (last && !last.err) return sig;
        throw Object.assign(new Error('The transaction expired before it was confirmed, so nothing happened. Try again and approve it promptly.'), { signature: sig, failed: true, expired: true, stale });
      }
    }
    await wait(1200);
  }
  throw Object.assign(new Error('Still waiting after about 90 seconds. Check the signature on Solana Explorer before launching this coin again.'), { signature: sig });
}

// A transaction is only good for 150 blocks, about 30 seconds. This takes a fresh blockhash just before the wallet is
// asked, and if the approval came too late it asks again. Nothing has been sent at that point, so asking again is safe.
const SPARE_BLOCKS = 15; // left over for sending
export async function signInTime(conn, sign, note) {
  for (let n = 1; ; n++) {
    const latest = await conn.getLatestBlockhash('confirmed'), asked = Date.now();
    const signed = await sign(latest.blockhash);
    const seconds = Math.round((Date.now() - asked) / 1000);
    let height = 0; try { height = await conn.getBlockHeight('confirmed'); } catch (e) { /* send and see */ }
    if (height <= latest.lastValidBlockHeight - SPARE_BLOCKS) return { signed, latest, seconds };
    if (n >= 3) throw new Error('Approval took ' + seconds + ' s, longer than the network allows (about 30 s), so nothing was sent. Try again and approve as soon as the button is ready.');
    note('That approval took ' + seconds + ' s, which is too late, so nothing was sent. Approve the new request in your wallet');
  }
}

// Dry run, sign, send one legacy transaction.
export async function signAndSend(step, conn, cfg, wallet, userKey, tx, what) {
  let latest = await conn.getLatestBlockhash('confirmed');
  tx.feePayer = userKey; tx.recentBlockhash = latest.blockhash;
  await phase(step, 'Dry run (' + what + ')', async (done) => {
    const sim = await conn.simulateTransaction(tx);
    if (sim.value.err) throw new Error('The network rejected it: ' + JSON.stringify(sim.value.err) + '. ' + (sim.value.logs || []).slice(-4).join(' | '));
    done('ok', 'Passed');
  });
  let approved, seconds;
  await phase(step, 'Approve ' + what, async (done) => {
    approved = await signInTime(conn, (blockhash) => { tx.recentBlockhash = blockhash; tx.signatures = []; return wallet.signTransaction(tx); }, (text) => done('run', text));
    seconds = approved.seconds; done('ok', 'Signed after ' + seconds + ' s');
  });
  const signed = approved.signed;
  latest = approved.latest;
  return await phase(step, 'Send ' + what, async (done) => {
    let sig;
    try { sig = await sendAndPoll(conn, signed.serialize(), latest.lastValidBlockHeight); }
    catch (e) {
      // What is needed to tell a slow approval from a wallet or RPC problem.
      if (e.expired) e.message += ' [approved after ' + seconds + ' s; wallet ' + (signed.recentBlockhash === latest.blockhash ? 'kept' : 'CHANGED') + ' the blockhash; RPC did not know it ' + e.stale + ' times; signature ' + e.signature + ']';
      throw e;
    }
    done('ok', 'Confirmed', explorerTx(cfg, sig));
    return sig;
  });
}
