import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

mkdirSync(resolve(rootDir, 'dist/server'), { recursive: true });

await Promise.all([
  build({
    entryPoints: [resolve(rootDir, 'server/index.ts')],
    outfile: resolve(rootDir, 'dist/server/server.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    minify: false,
    logLevel: 'info',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
  build({
    entryPoints: [resolve(rootDir, 'server/sidecar.ts')],
    outfile: resolve(rootDir, 'dist/server/sidecar.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    minify: false,
    logLevel: 'info',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
  build({
    entryPoints: [resolve(rootDir, 'server/track-hook.ts')],
    outfile: resolve(rootDir, 'dist/server/track-hook.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: false,
    minify: true,
    logLevel: 'info',
  }),
]);

console.log('Built server.cjs, sidecar.cjs, and track-hook.cjs successfully.');
