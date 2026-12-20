// Browser stand-ins for the two Node globals the Solana libraries expect.
import { Buffer } from 'buffer';
const process = globalThis.process || { env: {}, browser: true, version: '', nextTick: (f, ...a) => queueMicrotask(() => f(...a)) };
export { Buffer, process };
