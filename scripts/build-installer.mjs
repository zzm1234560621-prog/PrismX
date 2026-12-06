import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.0.0');

const releaseDir = path.join(root, 'release');
const portableDir = path.join(releaseDir, 'PrismX-win-x64');
const portableExe = path.join(portableDir, 'PrismX.exe');
const issPath = path.join(root, 'scripts', 'installer.iss');

if (!fs.existsSync(portableExe)) {
  throw new Error(`Missing packaged app: ${portableExe}. Run "npm.cmd run package:win" first.`);
}
if (!fs.existsSync(issPath)) {
  throw new Error(`Missing Inno Setup script: ${issPath}`);
}

const isccCandidates = [
  process.env.ISCC_PATH,
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
].filter(Boolean);

const isccPath = isccCandidates.find((p) => fs.existsSync(p));
if (!isccPath) {
  throw new Error(
    `Inno Setup 6 ISCC.exe not found. Checked: ${isccCandidates.join(', ')}`
  );
}

console.log(`Compiling Windows Setup Installer via ${isccPath}...`);
execFileSync(isccPath, [`/DAppVersion=${version}`, issPath], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
});

const setupExe = path.join(releaseDir, `PrismX-Setup-${version}-x64.exe`);
if (!fs.existsSync(setupExe)) {
  throw new Error(`Expected installer was not created: ${setupExe}`);
}

const portableZipName = `PrismX-${version}-win-x64-portable.zip`;
const portableZip = path.join(releaseDir, portableZipName);
if (fs.existsSync(portableZip)) {
  fs.rmSync(portableZip, { force: true });
}

const sevenZipCandidates = [
  process.env.SEVENZIP_PATH,
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
].filter(Boolean);
const sevenZip = sevenZipCandidates.find((p) => fs.existsSync(p));

if (sevenZip) {
  console.log(`Creating portable zip via ${sevenZip}...`);
  execFileSync(sevenZip, ['a', '-tzip', '-mx=7', portableZipName, 'PrismX-win-x64'], {
    cwd: releaseDir,
    stdio: 'inherit',
    windowsHide: true,
  });
} else {
  console.log('7-Zip not found; falling back to PowerShell Compress-Archive...');
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Compress-Archive -Path '${portableDir.replace(/'/g, "''")}' -DestinationPath '${portableZip.replace(/'/g, "''")}' -Force`,
    ],
    { cwd: releaseDir, stdio: 'inherit', windowsHide: true }
  );
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const releaseAssets = [setupExe, portableZip];
const checksumLines = releaseAssets.map((filePath) => {
  const digest = sha256File(filePath);
  return `${digest}  ${path.basename(filePath)}`;
});

const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt');
fs.writeFileSync(sumsPath, `${checksumLines.join('\n')}\n`, 'utf8');

for (const asset of [...releaseAssets, sumsPath]) {
  const sizeMb = (fs.statSync(asset).size / 1024 / 1024).toFixed(2);
  console.log(`READY: ${asset} (${sizeMb} MB)`);
}
