import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const releaseRoot = path.join(root, 'release');
const outDir = path.join(releaseRoot, 'PrismX-win-x64');
const stagingDir = path.join(releaseRoot, '.PrismX-win-x64.staging');
const backupDir = path.join(releaseRoot, '.PrismX-win-x64.prev');

const requiredFiles = [
  path.join(electronDist, 'electron.exe'),
  path.join(root, 'dist', 'main', 'index.cjs'),
  path.join(root, 'dist', 'preload', 'index.cjs'),
  path.join(root, 'dist', 'preload', 'tab-stealth.cjs'),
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

for (const dir of [stagingDir, backupDir]) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.mkdirSync(stagingDir, { recursive: true });

try {
  fs.cpSync(electronDist, stagingDir, { recursive: true });

  const defaultAsar = path.join(stagingDir, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultAsar)) {
    fs.rmSync(defaultAsar, { force: true });
  }

  const stagedExePath = path.join(stagingDir, 'PrismX.exe');
  fs.renameSync(path.join(stagingDir, 'electron.exe'), stagedExePath);

  const appDir = path.join(stagingDir, 'resources', 'app');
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
  fs.copyFileSync(
    path.join(root, 'dist', 'preload', 'tab-stealth.cjs'),
    path.join(appDir, 'dist', 'preload', 'tab-stealth.cjs')
  );
  fs.cpSync(
    path.join(root, 'dist', 'renderer'),
    path.join(appDir, 'dist', 'renderer'),
    { recursive: true }
  );

  const binDir = path.join(stagingDir, 'resources', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'bin', 'sing-box.exe'), path.join(binDir, 'sing-box.exe'));

  const scriptsDir = path.join(stagingDir, 'resources', 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.copyFileSync(
    path.join(root, 'scripts', 'tun-helper.cjs'),
    path.join(scriptsDir, 'tun-helper.cjs')
  );
  fs.copyFileSync(
    path.join(root, 'dist', 'mcp', 'server.cjs'),
    path.join(scriptsDir, 'mcp-server.cjs')
  );

  const rulesetsSrc = path.join(root, 'rulesets');
  if (fs.existsSync(rulesetsSrc)) {
    const rulesetsDest = path.join(stagingDir, 'resources', 'rulesets');
    fs.cpSync(rulesetsSrc, rulesetsDest, { recursive: true });
  }

  const icoSrc = path.join(root, 'docs', 'assets', 'prismx.ico');
  if (fs.existsSync(icoSrc)) {
    fs.copyFileSync(icoSrc, path.join(stagingDir, 'PrismX.ico'));
    fs.copyFileSync(icoSrc, path.join(stagingDir, 'resources', 'prismx.ico'));
  }

  // License texts must travel with every redistributed build: MIT for PrismX
  // itself, GPL-3.0 for the bundled sing-box core. They land under
  // `resources/licenses` rather than the bundle root so they never overwrite
  // the `LICENSE` / `LICENSES.chromium.html` that the Electron dist ships.
  const licenseOutDir = path.join(stagingDir, 'resources', 'licenses');
  fs.mkdirSync(licenseOutDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(licenseOutDir, 'PrismX-MIT.txt'));
  fs.copyFileSync(
    path.join(root, 'THIRD_PARTY_NOTICES.md'),
    path.join(licenseOutDir, 'THIRD_PARTY_NOTICES.md')
  );
  fs.copyFileSync(
    path.join(root, 'licenses', 'sing-box-GPL-3.0.txt'),
    path.join(licenseOutDir, 'sing-box-GPL-3.0.txt')
  )

  let movedOldToBackup = false;
  if (fs.existsSync(outDir)) {
    try {
      fs.renameSync(outDir, backupDir);
      movedOldToBackup = true;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : undefined;
      if (code === 'EPERM' || code === 'EBUSY') {
        throw new Error(
          `Cannot replace ${outDir} while PrismX.exe is running (${code}). Please close PrismX.exe and retry.`
        );
      }
      throw err;
    }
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
      // Best-effort cleanup of previous release backup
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

const exePath = path.join(outDir, 'PrismX.exe');
const exeSizeMb = (fs.statSync(exePath).size / 1024 / 1024).toFixed(1);
console.log(`Packaged standalone app: ${exePath} (${exeSizeMb} MB)`);
