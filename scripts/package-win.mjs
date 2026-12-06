import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const outDir = path.join(root, 'release', 'PrismX-win-x64');

const requiredFiles = [
  path.join(electronDist, 'electron.exe'),
  path.join(root, 'dist', 'main', 'index.cjs'),
  path.join(root, 'dist', 'preload', 'index.cjs'),
  path.join(root, 'dist', 'mcp', 'server.cjs'),
  path.join(root, 'dist', 'renderer', 'index.html'),
  path.join(root, 'bin', 'sing-box.exe'),
  path.join(root, 'scripts', 'tun-helper.cjs'),
];

for (const file of requiredFiles) {
  if (!fs.existsSync(file)) {
    throw new Error(`Missing required build artifact: ${file}`);
  }
}

if (fs.existsSync(outDir)) {
  fs.rmSync(outDir, { recursive: true, force: true });
}
fs.mkdirSync(outDir, { recursive: true });

fs.cpSync(electronDist, outDir, { recursive: true });

const defaultAsar = path.join(outDir, 'resources', 'default_app.asar');
if (fs.existsSync(defaultAsar)) {
  fs.rmSync(defaultAsar, { force: true });
}

const exePath = path.join(outDir, 'PrismX.exe');
fs.renameSync(path.join(outDir, 'electron.exe'), exePath);

const appDir = path.join(outDir, 'resources', 'app');
fs.mkdirSync(path.join(appDir, 'dist', 'main'), { recursive: true });
fs.mkdirSync(path.join(appDir, 'dist', 'preload'), { recursive: true });

const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  JSON.stringify(
    {
      name: rootPkg.name || 'prismx',
      version: rootPkg.version || '1.0.0',
      description: rootPkg.description || '',
      main: 'dist/main/index.cjs',
    },
    null,
    2
  ) + '\n',
  'utf8'
);

fs.copyFileSync(
  path.join(root, 'dist', 'main', 'index.cjs'),
  path.join(appDir, 'dist', 'main', 'index.cjs')
);
fs.copyFileSync(
  path.join(root, 'dist', 'preload', 'index.cjs'),
  path.join(appDir, 'dist', 'preload', 'index.cjs')
);
fs.cpSync(
  path.join(root, 'dist', 'renderer'),
  path.join(appDir, 'dist', 'renderer'),
  { recursive: true }
);

const binDir = path.join(outDir, 'resources', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.copyFileSync(path.join(root, 'bin', 'sing-box.exe'), path.join(binDir, 'sing-box.exe'));

const scriptsDir = path.join(outDir, 'resources', 'scripts');
fs.mkdirSync(scriptsDir, { recursive: true });
fs.copyFileSync(
  path.join(root, 'scripts', 'tun-helper.cjs'),
  path.join(scriptsDir, 'tun-helper.cjs')
);
fs.copyFileSync(
  path.join(root, 'dist', 'mcp', 'server.cjs'),
  path.join(scriptsDir, 'mcp-server.cjs')
);

const icoSrc = path.join(root, 'docs', 'assets', 'prismx.ico');
if (fs.existsSync(icoSrc)) {
  fs.copyFileSync(icoSrc, path.join(outDir, 'PrismX.ico'));
  fs.copyFileSync(icoSrc, path.join(outDir, 'resources', 'prismx.ico'));
}

const exeSizeMb = (fs.statSync(exePath).size / 1024 / 1024).toFixed(1);
console.log(`Packaged standalone app: ${exePath} (${exeSizeMb} MB)`);
