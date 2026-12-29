import fs from 'node:fs';
import path from 'node:path';

/**
 * Packages a Linux PrismX distribution from the Electron dist directory.
 *
 * Usage (must run on Linux for the produced binaries to be usable):
 *   node scripts/package-linux.mjs [--arch=x64|arm64]
 *
 * Output: release/PrismX-linux-<arch>/ with the Electron runtime renamed to
 * `prismx`, the app in resources/app, sing-box under resources/bin, helper
 * scripts under resources/scripts and a prismx.desktop launcher.
 */

const root = process.cwd();
const rel = (filePath) => path.relative(root, filePath).split(path.sep).join('/');

function readFlag(name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}`) {
      const next = process.argv[i + 1];
      if (next && !next.startsWith('--')) return next;
    }
  }
  return null;
}

function normalizeArch(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'x64' || v === 'x86_64' || v === 'amd64') return 'x64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  return null;
}

function fail(message) {
  process.stderr.write(`package-linux: ${message}\n`);
  process.exit(1);
}

const archFlag = readFlag('arch');
if (archFlag !== null && !normalizeArch(archFlag)) {
  fail(`invalid --arch value "${archFlag}" (expected x64 or arm64)`);
}

const arch = normalizeArch(archFlag) || normalizeArch(process.arch);
if (!arch) {
  fail(`unsupported architecture "${process.arch}" (expected x64 or arm64)`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.0.0');

const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const releaseRoot = path.join(root, 'release');
const outDir = path.join(releaseRoot, `PrismX-linux-${arch}`);
const stagingDir = path.join(releaseRoot, `.PrismX-linux-${arch}.staging`);
const backupDir = path.join(releaseRoot, `.PrismX-linux-${arch}.prev`);
const resourcesDir = path.join(stagingDir, 'resources');
const appDir = path.join(resourcesDir, 'app');

/* -------------------------------------------------------------------------- */
/* required build artifacts                                                   */
/* -------------------------------------------------------------------------- */

const requiredFiles = [
  path.join(electronDist, 'electron'),
  path.join(root, 'dist', 'main', 'index.cjs'),
  path.join(root, 'dist', 'preload', 'index.cjs'),
  path.join(root, 'dist', 'preload', 'tab-stealth.cjs'),
  path.join(root, 'dist', 'mcp', 'server.cjs'),
  path.join(root, 'dist', 'renderer', 'index.html'),
  path.join(root, 'bin', 'sing-box'),
  path.join(root, 'scripts', 'tun-helper.cjs'),
];

for (const file of requiredFiles) {
  if (!fs.existsSync(file)) {
    let hint = '';
    if (file.startsWith(electronDist)) {
      hint = ' Install the Linux Electron dist (npm install on Linux) first.';
    } else if (file.endsWith(path.join('bin', 'sing-box'))) {
      hint = ' Run "node scripts/download-singbox.mjs --platform=linux --arch=' + arch + '" first.';
    } else if (file.includes(`${path.sep}dist${path.sep}`)) {
      hint = ' Run "npm run build" first.';
    }
    throw new Error(`Missing required build artifact: ${file}.${hint}`);
  }
}

/* -------------------------------------------------------------------------- */
/* runtime copy                                                               */
/* -------------------------------------------------------------------------- */

for (const dir of [stagingDir, backupDir]) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.mkdirSync(stagingDir, { recursive: true });

try {
  console.log(`Copying Electron runtime -> ${rel(stagingDir)}`);
  fs.cpSync(electronDist, stagingDir, { recursive: true, verbatimSymlinks: true });

  // Drop the stock "electron default app" so only PrismX boots.
  const defaultAsar = path.join(resourcesDir, 'default_app.asar');
  if (fs.existsSync(defaultAsar)) {
    fs.rmSync(defaultAsar, { force: true });
  }

  const electronBinary = path.join(stagingDir, 'electron');
  const prismxBinary = path.join(stagingDir, 'prismx');
  fs.renameSync(electronBinary, prismxBinary);
  fs.chmodSync(prismxBinary, 0o755);

  /* ------------------------------------------------------------------------ */
  /* app payload                                                              */
  /* ------------------------------------------------------------------------ */

  fs.cpSync(path.join(root, 'dist'), path.join(appDir, 'dist'), { recursive: true });

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: pkg.name || 'prismx',
        version,
        description: pkg.description || '',
        main: 'dist/main/index.cjs',
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  /* ------------------------------------------------------------------------ */
  /* sidecar binaries + scripts                                               */
  /* ------------------------------------------------------------------------ */

  const binOutDir = path.join(resourcesDir, 'bin');
  fs.mkdirSync(binOutDir, { recursive: true });
  const singboxOut = path.join(binOutDir, 'sing-box');
  fs.copyFileSync(path.join(root, 'bin', 'sing-box'), singboxOut);
  fs.chmodSync(singboxOut, 0o755);

  const scriptsOutDir = path.join(resourcesDir, 'scripts');
  fs.mkdirSync(scriptsOutDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'tun-helper.cjs'), path.join(scriptsOutDir, 'tun-helper.cjs'));
  fs.copyFileSync(path.join(root, 'dist', 'mcp', 'server.cjs'), path.join(scriptsOutDir, 'mcp-server.cjs'));

  const rulesetsSrc = path.join(root, 'rulesets');
  if (fs.existsSync(rulesetsSrc)) {
    fs.cpSync(rulesetsSrc, path.join(resourcesDir, 'rulesets'), { recursive: true });
  }

  // License texts must travel with every redistributed build: MIT for PrismX
  // itself, GPL-3.0 for the bundled sing-box core. They land under
  // `resources/licenses` so they never overwrite the bundle-root `LICENSE` /
  // `LICENSES.chromium.html` that the Electron dist ships.
  const licenseOutDir = path.join(resourcesDir, 'licenses');
  fs.mkdirSync(licenseOutDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(licenseOutDir, 'PrismX-MIT.txt'));
  fs.copyFileSync(
    path.join(root, 'THIRD_PARTY_NOTICES.md'),
    path.join(licenseOutDir, 'THIRD_PARTY_NOTICES.md')
  );
  fs.copyFileSync(
    path.join(root, 'licenses', 'sing-box-GPL-3.0.txt'),
    path.join(licenseOutDir, 'sing-box-GPL-3.0.txt')
  );

  /* ------------------------------------------------------------------------ */
  /* desktop entry                                                            */
  /* ------------------------------------------------------------------------ */

  // Wrapper launcher: drops to --no-sandbox when chrome-sandbox is missing,
  // not SUID, or not owned by root (the common case for unprivileged installs).
  const launcherPath = path.join(stagingDir, 'prismx-launch.sh');
  fs.writeFileSync(
    launcherPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'SANDBOX="$DIR/chrome-sandbox"',
      'if [ -f "$SANDBOX" ] && [ -u "$SANDBOX" ] && [ "$(stat -c \'%u\' "$SANDBOX" 2>/dev/null || echo 1)" = "0" ]; then',
      '  exec "$DIR/prismx" "$@"',
      'else',
      '  exec "$DIR/prismx" --no-sandbox "$@"',
      'fi',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.chmodSync(launcherPath, 0o755);

  const desktopEntry = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=PrismX',
    'GenericName=Web Browser',
    `Comment=${String(pkg.description || 'PrismX multi-IP browser').split('\n')[0]}`,
    'Exec=prismx-launch.sh %U',
    'Icon=prismx',
    'Terminal=false',
    'Categories=Network;WebBrowser;',
    'Keywords=browser;proxy;tun;sing-box;',
    'MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;',
    'StartupNotify=true',
    'StartupWMClass=PrismX',
    '',
  ].join('\n');

  const desktopPath = path.join(stagingDir, 'prismx.desktop');
  fs.writeFileSync(desktopPath, desktopEntry, 'utf8');
  fs.chmodSync(desktopPath, 0o755);

  let movedOldToBackup = false;
  if (fs.existsSync(outDir)) {
    fs.renameSync(outDir, backupDir);
    movedOldToBackup = true;
  }
  try {
    fs.renameSync(stagingDir, outDir);
  } catch (err) {
    if (movedOldToBackup && !fs.existsSync(outDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, outDir);
      } catch {
        // Best-effort restore
      }
    }
    throw err;
  }
  if (fs.existsSync(backupDir)) {
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
} catch (err) {
  if (fs.existsSync(stagingDir)) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
  throw err;
}

const prismxBinary = path.join(outDir, 'prismx');
const launcherPath = path.join(outDir, 'prismx-launch.sh');
const singboxOut = path.join(outDir, 'resources', 'bin', 'sing-box');
const desktopPath = path.join(outDir, 'prismx.desktop');

/* -------------------------------------------------------------------------- */
/* summary                                                                    */
/* -------------------------------------------------------------------------- */

const runtimeMb = (fs.statSync(prismxBinary).size / 1024 / 1024).toFixed(1);
const singboxMb = (fs.statSync(singboxOut).size / 1024 / 1024).toFixed(1);

console.log('');
console.log(`READY: ${rel(outDir)} (linux-${arch})`);
console.log(`  launcher  : ${rel(prismxBinary)} (${runtimeMb} MB, 0755)`);
console.log(`  wrapper   : ${rel(launcherPath)} (0755, falls back to --no-sandbox when chrome-sandbox is not setuid-root)`);
console.log(`  app       : resources/app (package.json + dist)`);
console.log(`  sidecars  : resources/bin/sing-box (${singboxMb} MB, 0755), resources/scripts/{tun-helper,mcp-server}.cjs`);
console.log(`  desktop   : ${rel(desktopPath)} (Exec=prismx-launch.sh %U)`);
if (process.platform !== 'linux') {
  console.log(
    `NOTE: packaged on ${process.platform}; the Linux runtime was not executed here (chrome-sandbox may need root:root 4755 or --no-sandbox).`
  );
}
