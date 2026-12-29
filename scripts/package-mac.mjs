import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Packages a macOS .app bundle for PrismX from the Electron distribution.
 *
 * Usage (must run on macOS for the produced bundle to be usable):
 *   node scripts/package-mac.mjs [--arch=x64|arm64] [--no-dmg]
 *
 * The macOS Electron distribution is expected in node_modules/electron/dist
 * (Electron.app). A DMG is produced only when hdiutil is available on a macOS
 * host; pass --no-dmg to skip it.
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
  process.stderr.write(`package-mac: ${message}\n`);
  process.exit(1);
}

function commandExists(command) {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function copyBundlePreservingSymlinks(src, dest) {
  if (process.platform === 'darwin' && commandExists('ditto')) {
    execFileSync('ditto', [src, dest], { stdio: 'inherit' });
    return;
  }
  fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
}

function assertNoBrokenOrAbsoluteSymlinks(bundleDir) {
  const queue = [bundleDir];
  while (queue.length > 0) {
    const currentDir = queue.pop();
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(fullPath);
        if (path.isAbsolute(target)) {
          throw new Error(`Found absolute symlink inside bundle: ${rel(fullPath)} -> ${target}`);
        }
        const resolved = path.resolve(path.dirname(fullPath), target);
        if (!fs.existsSync(resolved)) {
          throw new Error(`Found broken symlink inside bundle: ${rel(fullPath)} -> ${target}`);
        }
      } else if (entry.isDirectory()) {
        queue.push(fullPath);
      }
    }
  }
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
const wantDmg = !process.argv.includes('--no-dmg');

const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const electronAppSrc = path.join(electronDist, 'Electron.app');
const releaseRoot = path.join(root, 'release');
const outDir = path.join(releaseRoot, `PrismX-darwin-${arch}`);
const stagingDir = path.join(releaseRoot, `.PrismX-darwin-${arch}.staging`);
const backupDir = path.join(releaseRoot, `.PrismX-darwin-${arch}.prev`);
const stagedAppDir = path.join(stagingDir, 'PrismX.app');
const appDir = path.join(outDir, 'PrismX.app');
const contentsDir = path.join(stagedAppDir, 'Contents');
const resourcesDir = path.join(contentsDir, 'Resources');
const macOsDir = path.join(contentsDir, 'MacOS');
const plistPath = path.join(contentsDir, 'Info.plist');

/* -------------------------------------------------------------------------- */
/* required build artifacts                                                   */
/* -------------------------------------------------------------------------- */

const requiredFiles = [
  path.join(electronAppSrc, 'Contents', 'Info.plist'),
  path.join(electronAppSrc, 'Contents', 'MacOS', 'Electron'),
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
    if (file.includes('Electron.app')) {
      hint = ' Install the macOS Electron dist (npm install on macOS) first.';
    } else if (file.endsWith(path.join('bin', 'sing-box'))) {
      hint = ' Run "node scripts/download-singbox.mjs --platform=darwin --arch=' + arch + '" first.';
    } else if (file.includes(`${path.sep}dist${path.sep}`)) {
      hint = ' Run "npm run build" first.';
    }
    throw new Error(`Missing required build artifact: ${file}.${hint}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Info.plist helpers                                                         */
/* -------------------------------------------------------------------------- */

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Fallback for XML plists: replaces `<key>KEY</key><string>…</string>` and
 * appends the key before the closing `</dict>` when it is missing entirely.
 */
function setPlistString(xml, key, value) {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(<key>\\s*${escapedKey}\\s*</key>\\s*<string>)([\\s\\S]*?)(</string>)`);
  if (pattern.test(xml)) {
    return xml.replace(pattern, (_match, pre, _old, post) => `${pre}${escapeXml(value)}${post}`);
  }
  const entry = `\t<key>${escapeXml(key)}</key>\n\t<string>${escapeXml(value)}</string>\n`;
  if (!/<\/dict>\s*<\/plist>\s*$/u.test(xml)) return xml;
  return xml.replace(/(<\/dict>\s*<\/plist>\s*)$/u, `${entry}$1`);
}

/**
 * Applies string entries to Info.plist. Prefers `plutil` on macOS (handles
 * binary plists as well); otherwise falls back to a string replacement that
 * only touches XML plists.
 */
function updateInfoPlist(filePath, entries) {
  const pending = { ...entries };
  const applied = [];

  if (process.platform === 'darwin' && commandExists('plutil')) {
    for (const [key, value] of Object.entries(entries)) {
      for (const verb of ['-replace', '-insert']) {
        try {
          execFileSync('plutil', [verb, key, '-string', String(value), filePath], { stdio: 'ignore' });
          delete pending[key];
          applied.push(key);
          break;
        } catch {
          // -replace fails when the key is absent; -insert covers that case.
        }
      }
    }
  }

  const fallbackKeys = Object.keys(pending);
  if (fallbackKeys.length === 0) return applied;

  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.includes('<plist')) {
    console.warn(
      `package-mac: could not rewrite ${fallbackKeys.join(', ')} in ${rel(filePath)} (binary plist without plutil).`
    );
    return applied;
  }

  let xml = raw;
  for (const key of fallbackKeys) {
    const next = setPlistString(xml, key, String(pending[key]));
    if (next === xml) {
      console.warn(`package-mac: could not set ${key} in ${rel(filePath)}.`);
      continue;
    }
    xml = next;
    applied.push(key);
  }
  fs.writeFileSync(filePath, xml, 'utf8');
  return applied;
}

/* -------------------------------------------------------------------------- */
/* bundle assembly                                                            */
/* -------------------------------------------------------------------------- */

for (const dir of [stagingDir, backupDir]) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.mkdirSync(stagingDir, { recursive: true });

let executableName = 'Electron';
try {
  console.log(`Copying Electron.app -> ${rel(stagedAppDir)}`);
  copyBundlePreservingSymlinks(electronAppSrc, stagedAppDir);

  // Drop the stock "electron default app" so only PrismX boots.
  const defaultAsar = path.join(resourcesDir, 'default_app.asar');
  if (fs.existsSync(defaultAsar)) {
    fs.rmSync(defaultAsar, { force: true });
  }

  // The bundle executable has to be named like CFBundleExecutable.
  const electronExecutable = path.join(macOsDir, 'Electron');
  const appExecutable = path.join(macOsDir, 'PrismX');
  if (fs.existsSync(electronExecutable)) {
    fs.renameSync(electronExecutable, appExecutable);
    fs.chmodSync(appExecutable, 0o755);
    executableName = 'PrismX';
  } else if (fs.existsSync(appExecutable)) {
    executableName = 'PrismX';
  }

  const plistEntries = {
    CFBundleDisplayName: 'PrismX',
    CFBundleName: 'PrismX',
    CFBundleIdentifier: 'com.prismx.browser',
    CFBundleVersion: version,
    CFBundleShortVersionString: version,
    CFBundleExecutable: executableName,
  };
  const updatedKeys = updateInfoPlist(plistPath, plistEntries);
  console.log(`Info.plist updated: ${updatedKeys.join(', ')}`);

  const appRoot = path.join(resourcesDir, 'app');
  fs.mkdirSync(path.join(appRoot, 'dist', 'main'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'dist', 'preload'), { recursive: true });

  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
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

  fs.copyFileSync(path.join(root, 'dist', 'main', 'index.cjs'), path.join(appRoot, 'dist', 'main', 'index.cjs'));
  fs.copyFileSync(
    path.join(root, 'dist', 'preload', 'index.cjs'),
    path.join(appRoot, 'dist', 'preload', 'index.cjs')
  );
  fs.copyFileSync(
    path.join(root, 'dist', 'preload', 'tab-stealth.cjs'),
    path.join(appRoot, 'dist', 'preload', 'tab-stealth.cjs')
  );
  fs.cpSync(path.join(root, 'dist', 'renderer'), path.join(appRoot, 'dist', 'renderer'), {
    recursive: true,
    verbatimSymlinks: true,
  });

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
    fs.cpSync(rulesetsSrc, path.join(resourcesDir, 'rulesets'), { recursive: true, verbatimSymlinks: true });
  }

  // License texts must travel with every redistributed build: MIT for PrismX
  // itself, GPL-3.0 for the bundled sing-box core. They land under
  // `Contents/Resources/licenses` so they never overwrite the bundle-root
  // `LICENSE` / `LICENSES.chromium.html` that the Electron dist ships.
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

  assertNoBrokenOrAbsoluteSymlinks(stagedAppDir);

  if (process.platform === 'darwin' && commandExists('codesign')) {
    execFileSync('codesign', ['--force', '--sign', '-', singboxOut], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', stagedAppDir], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', stagedAppDir], { stdio: 'inherit' });
    console.log(`Ad-hoc code signed and verified: ${rel(stagedAppDir)}`);
  }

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

/* -------------------------------------------------------------------------- */
/* optional DMG                                                               */
/* -------------------------------------------------------------------------- */

let dmgPath = null;
if (wantDmg && process.platform === 'darwin' && commandExists('hdiutil')) {
  const target = path.join(root, 'release', `PrismX-${version}-darwin-${arch}.dmg`);
  const dmgStagingDir = path.join(releaseRoot, `.PrismX-darwin-${arch}.dmg-staging`);
  try {
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    if (fs.existsSync(dmgStagingDir)) fs.rmSync(dmgStagingDir, { recursive: true, force: true });
    fs.mkdirSync(dmgStagingDir, { recursive: true });
    copyBundlePreservingSymlinks(appDir, path.join(dmgStagingDir, 'PrismX.app'));
    fs.symlinkSync('/Applications', path.join(dmgStagingDir, 'Applications'));

    console.log(`Creating DMG -> ${rel(target)}`);
    const createArgs = ['create', '-volname', 'PrismX', '-srcfolder', dmgStagingDir, '-ov', '-format', 'UDZO', target];
    try {
      execFileSync('hdiutil', createArgs, { stdio: 'inherit' });
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      execFileSync('hdiutil', createArgs, { stdio: 'inherit' });
    }
    dmgPath = target;
  } catch (err) {
    if (process.env.CI) {
      throw err;
    }
    console.warn(`package-mac: DMG creation failed (${err.message}); the .app bundle is still usable.`);
  } finally {
    if (fs.existsSync(dmgStagingDir)) {
      try {
        fs.rmSync(dmgStagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* summary                                                                    */
/* -------------------------------------------------------------------------- */

const finalResourcesDir = path.join(appDir, 'Contents', 'Resources');
const finalMacOsDir = path.join(appDir, 'Contents', 'MacOS');
const appSizeMb = (fs.statSync(path.join(finalMacOsDir, executableName)).size / 1024 / 1024).toFixed(1);
console.log('');
console.log(`READY: ${rel(appDir)} (${arch}, launcher ${appSizeMb} MB)`);
console.log(`  executable: Contents/MacOS/${executableName}`);
console.log(`  bundle id : com.prismx.browser`);
console.log(`  resources : app bundles -> ${rel(path.join(finalResourcesDir, 'app'))}, sing-box -> bin/sing-box`);
if (dmgPath) {
  console.log(`  dmg       : ${rel(dmgPath)} (${(fs.statSync(dmgPath).size / 1024 / 1024).toFixed(1)} MB)`);
} else {
  const reason = !wantDmg
    ? 'skipped (--no-dmg)'
    : process.platform !== 'darwin'
      ? `skipped (hdiutil needs macOS, this host is ${process.platform})`
      : 'skipped (hdiutil not found)';
  console.log(`  dmg       : ${reason}`);
}
if (process.platform !== 'darwin') {
  console.log(
    `NOTE: packaged on ${process.platform}; the bundle was not code-signed or executable-checked on this host.`
  );
}
