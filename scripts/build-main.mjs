import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
fs.mkdirSync(path.join(root, 'dist/main'), { recursive: true });
fs.mkdirSync(path.join(root, 'dist/preload'), { recursive: true });
fs.mkdirSync(path.join(root, 'dist/mcp'), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src/main/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(root, 'dist/main/index.cjs'),
  external: ['electron'],
  sourcemap: false,
});

await esbuild.build({
  entryPoints: [path.join(root, 'src/preload/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(root, 'dist/preload/index.cjs'),
  external: ['electron'],
  sourcemap: false,
});

await esbuild.build({
  entryPoints: [path.join(root, 'src/preload/tabStealth.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(root, 'dist/preload/tab-stealth.cjs'),
  external: ['electron'],
  sourcemap: false,
});

await esbuild.build({
  entryPoints: [path.join(root, 'src/mcp/server.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(root, 'dist/mcp/server.cjs'),
  sourcemap: false,
});

console.log('Built main, preload and mcp bundles.');
