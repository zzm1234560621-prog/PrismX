import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const binDir = path.join(root, 'bin');
const targetExe = path.join(binDir, 'sing-box.exe');
const force = process.argv.includes('--force');

if (!force && fs.existsSync(targetExe)) {
  try {
    const out = execFileSync(targetExe, ['version'], { encoding: 'utf8' });
    console.log('sing-box.exe already exists:\n' + out.trim());
    process.exit(0);
  } catch {
    console.log('Existing sing-box.exe failed check, re-downloading...');
  }
}

fs.mkdirSync(binDir, { recursive: true });

const defaultVersion = 'v1.14.7';
let zipUrl = `https://github.com/SagerNet/sing-box/releases/download/${defaultVersion}/sing-box-1.14.7-windows-amd64.zip`;

try {
  const apiOut = execFileSync(
    'curl.exe',
    ['-fsSL', '--max-time', '15', '-H', 'User-Agent: multiroute-browser-setup', 'https://api.github.com/repos/SagerNet/sing-box/releases/latest'],
    { encoding: 'utf8' }
  );
  const data = JSON.parse(apiOut);
  const asset = (data.assets || []).find((a) => /windows-amd64\.zip$/i.test(a.name));
  if (asset?.browser_download_url) {
    zipUrl = asset.browser_download_url;
  }
} catch {
  console.log(`Could not query GitHub latest release, using ${defaultVersion}`);
}

const tempZip = path.join(binDir, 'sing-box-temp.zip');
const tempExtract = path.join(binDir, 'sing-box-extract');

console.log('Downloading via curl.exe:', zipUrl);
execFileSync('curl.exe', ['-fSL', '--retry', '3', '--retry-delay', '2', '-o', tempZip, zipUrl], {
  stdio: 'inherit',
});
console.log(`Downloaded ${(fs.statSync(tempZip).size / 1024 / 1024).toFixed(2)} MB`);

if (fs.existsSync(tempExtract)) {
  fs.rmSync(tempExtract, { recursive: true, force: true });
}
fs.mkdirSync(tempExtract, { recursive: true });

execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `Expand-Archive -Path '${tempZip.replace(/'/g, "''")}' -DestinationPath '${tempExtract.replace(/'/g, "''")}' -Force`,
  ],
  { stdio: 'inherit' }
);

function findExe(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findExe(full);
      if (found) return found;
    } else if (entry.isFile() && entry.name.toLowerCase() === 'sing-box.exe') {
      return full;
    }
  }
  return null;
}

const foundExe = findExe(tempExtract);
if (!foundExe) {
  throw new Error('sing-box.exe was not found inside the downloaded archive.');
}

fs.copyFileSync(foundExe, targetExe);
fs.rmSync(tempZip, { force: true });
fs.rmSync(tempExtract, { recursive: true, force: true });

const versionOut = execFileSync(targetExe, ['version'], { encoding: 'utf8' });
console.log('Installed sing-box.exe:\n' + versionOut.trim());
