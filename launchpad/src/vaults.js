// Raydium's two LaunchLab fee vaults (platform and creator) are program addresses. The devnet program was upgraded to derive
// them with an extra seed; the SDK (0.2.87-alpha) and mainnet still use the older form. These helpers find the newer
// addresses and swap them into transactions the SDK built, so either version of the program is served.
import { PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { getPdaCreatorVault, getPdaPlatformVault } from '@raydium-io/raydium-sdk-v2';

const pda = (seed, owner, quote, program) => PublicKey.findProgramAddressSync([Buffer.from(seed), owner.toBuffer(), quote.toBuffer()], program)[0];

export const vaultPair = {
  platform: (program, platform, quote) => ({ sdk: getPdaPlatformVault(program, platform, quote).publicKey, upgraded: pda('platform_fee_vault_seed', platform, quote, program) }),
  creator: (program, creator, quote) => ({ sdk: getPdaCreatorVault(program, creator, quote).publicKey, upgraded: pda('creator_fee_vault_seed', creator, quote, program) })
};

// Replaces account addresses in the launch program's own instructions. Nothing else in them changes.
export function swapKeys(instructions, program, pairs) {
  for (const ix of instructions) {
    if (!ix.programId.equals(program)) continue;
    ix.keys = ix.keys.map((k) => { const p = pairs.find((x) => x.sdk.equals(k.pubkey)); return p ? { ...k, pubkey: p.upgraded } : k; });
  }
  return instructions;
}

export async function withUpgradedVaults(conn, tx, program, pairs) {
  const tables = [];
  for (const l of tx.message.addressTableLookups || []) tables.push((await conn.getAddressLookupTable(l.accountKey)).value);
  const msg = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
  swapKeys(msg.instructions, program, pairs);
  return new VersionedTransaction(msg.compileToV0Message(tables));
}
