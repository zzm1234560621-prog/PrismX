import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const outFile = path.join(os.tmpdir(), `multiroute-tests-${process.pid}.cjs`);

await esbuild.build({
  entryPoints: [path.join(root, 'tests', 'core.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: outFile,
  external: ['electron'],
});

try {
  execFileSync(process.execPath, ['--test', outFile], { stdio: 'inherit' });
} finally {
  fs.rmSync(outFile, { force: true });
}
