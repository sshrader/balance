'use strict';
// Program address maths for the server, so it can recognise a LaunchLab launch without the Solana libraries.
const crypto = require('crypto');

const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INITIAL_REAL_TOKENS = 793100000000000n; // what the curve starts with (793.1M tokens at 6 decimals)

function b58decode(str) {
  let n = 0n;
  for (const ch of str) { const i = ALPHA.indexOf(ch); if (i < 0) throw new Error('Not base58'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  let zeros = 0; while (zeros < str.length && str[zeros] === '1') zeros++;
  return Buffer.concat([Buffer.alloc(zeros), n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex')]);
}
function b58encode(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b);
  let out = ''; while (n > 0n) { out = ALPHA[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}

// A program derived address is a 32-byte value that is NOT a point on the ed25519 curve.
const P = 2n ** 255n - 19n;
function modpow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
const D = (P - 121665n * modpow(121666n, P - 2n, P) % P) % P;
function isOnCurve(bytes) {
  const y = BigInt('0x' + Buffer.from(bytes).reverse().toString('hex')) & ((1n << 255n) - 1n);
  if (y >= P) return false;
  const y2 = (y * y) % P, num = (y2 - 1n + P) % P, den = (D * y2 + 1n) % P;
  const x2 = (num * modpow(den, P - 2n, P)) % P;
  if (x2 === 0n) return true;
  return modpow(x2, (P - 1n) / 2n, P) === 1n;
}
function findPda(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256').update(Buffer.concat([...seeds, Buffer.from([bump]), b58decode(programId), Buffer.from('ProgramDerivedAddress')])).digest();
    if (!isOnCurve(h)) return b58encode(h);
  }
  throw new Error('No program address found');
}
const NATIVE_MINT = 'So11111111111111111111111111111111111111112';
const PROGRAMS = { mainnet: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj', devnet: 'DRay6fNdQ5J82H7xV6uq2aV3mNrUZ1J4PgSKsWgptcm6' };
// The LaunchLab pool of a coin quoted in SOL (seeds as in raydium-sdk-V2 launchpad/pda.ts).
const poolFor = (mint, program) => findPda([Buffer.from('pool'), b58decode(mint), b58decode(NATIVE_MINT)], program);
module.exports = { PROGRAMS, NATIVE_MINT, poolFor, findPda, b58encode, b58decode, isOnCurve };
