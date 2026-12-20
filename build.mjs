// Bundles the browser side of the launcher (Raydium LaunchLab SDK) into dist/launch.js. It is only loaded by /admin.
import { build } from 'esbuild';
await build({
  entryPoints: ['launchpad/src/launch.js'], bundle: true, outfile: 'dist/launch.js', format: 'iife', globalName: 'MyBagLaunch',
  platform: 'browser', target: 'es2020', minify: true, inject: ['launchpad/src/shim.js'],
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' }, logLevel: 'info',
});
