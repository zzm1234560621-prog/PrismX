import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const binDir = path.join(root, 'bin');
const force = process.argv.includes('--force');

/* -------------------------------------------------------------------------- */
/* CLI flags                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Reads `--name=value` (and the `--name value` form) from argv.
 * Returns null when the flag is absent.
 */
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

function normalizePlatform(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'win32' || v === 'windows' || v === 'win') return 'win32';
  if (v === 'darwin' || v === 'mac' || v === 'macos' || v === 'osx') return 'darwin';
  if (v === 'linux') return 'linux';
  return null;
}

function normalizeArch(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'x64' || v === 'x86_64' || v === 'amd64') return 'x64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  return null;
}

function fail(message) {
  process.stderr.write(`download-singbox: ${message}\n`);
  process.exit(1);
}

const platformFlag = readFlag('platform');
const archFlag = readFlag('arch');

if (platformFlag !== null && !normalizePlatform(platformFlag)) {
  fail(`invalid --platform value "${platformFlag}" (expected win32, darwin or linux)`);
}
if (archFlag !== null && !normalizeArch(archFlag)) {
  fail(`invalid --arch value "${archFlag}" (expected x64 or arm64)`);
}

const targetPlatform = normalizePlatform(platformFlag) || normalizePlatform(process.platform);
const targetArch = normalizeArch(archFlag) || normalizeArch(process.arch);

if (!targetPlatform) {
  fail(`unsupported host platform "${process.platform}" (expected win32, darwin or linux)`);
}
if (!targetArch) {
  fail(`unsupported host architecture "${process.arch}" (expected x64 or arm64)`);
}

/* -------------------------------------------------------------------------- */
/* target matrix                                                              */
/* -------------------------------------------------------------------------- */

const DEFAULT_VERSION = 'v1.14.7';
const numericVersion = DEFAULT_VERSION.replace(/^v/u, '');

/**
 * Per-target sing-box release assets.
 * `assetPattern` matches the GitHub release asset name; `fallbackAsset` builds
 * the same name for the pinned version when the API is unreachable.
 */
const TARGETS = {
  'win32-x64': {
    assetPattern: /windows-amd64\.zip$/i,
    fallbackAsset: `sing-box-${numericVersion}-windows-amd64.zip`,
    archiveKind: 'zip',
    binaryName: 'sing-box.exe',
  },
  'darwin-arm64': {
    assetPattern: /darwin-arm64\.tar\.gz$/i,
    fallbackAsset: `sing-box-${numericVersion}-darwin-arm64.tar.gz`,
    archiveKind: 'tar.gz',
    binaryName: 'sing-box',
  },
  'darwin-x64': {
    assetPattern: /darwin-amd64\.tar\.gz$/i,
    fallbackAsset: `sing-box-${numericVersion}-darwin-amd64.tar.gz`,
    archiveKind: 'tar.gz',
    binaryName: 'sing-box',
  },
  'linux-x64': {
    assetPattern: /linux-amd64\.tar\.gz$/i,
    fallbackAsset: `sing-box-${numericVersion}-linux-amd64.tar.gz`,
    archiveKind: 'tar.gz',
    binaryName: 'sing-box',
  },
  'linux-arm64': {
    assetPattern: /linux-arm64\.tar\.gz$/i,
    fallbackAsset: `sing-box-${numericVersion}-linux-arm64.tar.gz`,
    archiveKind: 'tar.gz',
    binaryName: 'sing-box',
  },
};

const targetKey = `${targetPlatform}-${targetArch}`;
const target = TARGETS[targetKey];
if (!target) {
  fail(`unsupported target ${targetKey} (supported: ${Object.keys(TARGETS).join(', ')})`);
}

const targetBin = path.join(binDir, target.binaryName);
const hostIsTarget = process.platform === targetPlatform;
const rel = (filePath) => path.relative(root, filePath).split(path.sep).join('/');

/* -------------------------------------------------------------------------- */
/* existing binary short-circuit                                              */
/* -------------------------------------------------------------------------- */

if (!force && fs.existsSync(targetBin)) {
  if (hostIsTarget) {
    try {
      const out = execFileSync(targetBin, ['version'], { encoding: 'utf8' });
      console.log(`${rel(targetBin)} already exists:\n${out.trim()}`);
      process.exit(0);
    } catch {
      console.log(`Existing ${rel(targetBin)} failed the version check, re-downloading...`);
    }
  } else {
    console.log(
      `${rel(targetBin)} already exists for ${targetKey}; a ${targetPlatform} binary cannot be executed on ${process.platform}, so the version check was skipped.`
    );
    console.log(`Pass --force to download the latest release again.`);
    process.exit(0);
  }
}

fs.mkdirSync(binDir, { recursive: true });

/* -------------------------------------------------------------------------- */
/* release discovery                                                          */
/* -------------------------------------------------------------------------- */

// curl.exe on Windows hosts, plain curl on POSIX hosts.
const curlCmd = process.platform === 'win32' ? 'curl.exe' : 'curl';

let downloadUrl = `https://github.com/SagerNet/sing-box/releases/download/${DEFAULT_VERSION}/${target.fallbackAsset}`;

try {
  const headers = ['-H', 'User-Agent: prismx-setup'];
  const githubToken = (process.env.GITHUB_TOKEN || '').trim();
  if (githubToken) {
    // Never log the token; only forward it to curl when it is actually set.
    headers.push('-H', `Authorization: Bearer ${githubToken}`);
  }
  const apiOut = execFileSync(
    curlCmd,
    [
      '-fsSL',
      '--max-time',
      '15',
      ...headers,
      'https://api.github.com/repos/SagerNet/sing-box/releases/latest',
    ],
    { encoding: 'utf8' }
  );
  const data = JSON.parse(apiOut);
  const asset = (data.assets || []).find((a) => target.assetPattern.test(a.name || ''));
  if (asset?.browser_download_url) {
    downloadUrl = asset.browser_download_url;
  }
} catch {
  console.log(`Could not query GitHub latest release, using ${DEFAULT_VERSION}`);
}

/* -------------------------------------------------------------------------- */
/* download + extract                                                         */
/* -------------------------------------------------------------------------- */

const archiveSuffix = target.archiveKind === 'zip' ? 'zip' : 'tar.gz';
const tempArchive = path.join(binDir, `sing-box-temp.${archiveSuffix}`);
const tempExtract = path.join(binDir, 'sing-box-extract');

console.log(`Downloading ${targetKey} via ${curlCmd}: ${downloadUrl}`);
execFileSync(curlCmd, ['-fSL', '--retry', '3', '--retry-delay', '2', '-o', tempArchive, downloadUrl], {
  stdio: 'inherit',
});
console.log(`Downloaded ${(fs.statSync(tempArchive).size / 1024 / 1024).toFixed(2)} MB`);

if (fs.existsSync(tempExtract)) {
  fs.rmSync(tempExtract, { recursive: true, force: true });
}
fs.mkdirSync(tempExtract, { recursive: true });

if (target.archiveKind === 'zip') {
  // `tar -xf` unpacks zips natively on Win10+/Server2022 (bsdtar) and on
  // macOS/Linux, so try it first everywhere.
  let tarOk = false;
  try {
    execFileSync('tar', ['-xf', tempArchive, '-C', tempExtract], { stdio: 'inherit' });
    tarOk = true;
  } catch {
    tarOk = false;
  }

  if (!tarOk || !findBinary(tempExtract, target.binaryName)) {
    if (process.platform === 'win32') {
      // Start from a clean directory so .NET never collides with partial tar output.
      fs.rmSync(tempExtract, { recursive: true, force: true });
      fs.mkdirSync(tempExtract, { recursive: true });
      // Explicit 2-arg .NET call (paths passed via env): immune to the PS7
      // Microsoft.PowerShell.Archive module conflict that can break Expand-Archive.
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:PX_ZIP_SRC, $env:PX_ZIP_DST)',
        ],
        {
          env: { ...process.env, PX_ZIP_SRC: tempArchive, PX_ZIP_DST: tempExtract },
          stdio: 'inherit',
        }
      );
    } else {
      // bsdtar on macOS/Linux can unpack zips too, but fall back explicitly when
      // a POSIX host was asked to prefetch (or cross-package) the Windows build.
      fs.rmSync(tempExtract, { recursive: true, force: true });
      fs.mkdirSync(tempExtract, { recursive: true });
      let unzipOk = false;
      try {
        execFileSync('unzip', ['-oq', tempArchive, '-d', tempExtract], { stdio: 'inherit' });
        unzipOk = true;
      } catch {
        unzipOk = false;
      }
      if (!unzipOk || !findBinary(tempExtract, target.binaryName)) {
        execFileSync('python3', ['-m', 'zipfile', '-e', tempArchive, tempExtract], { stdio: 'inherit' });
      }
    }
  }
} else {
  // `tar -xzf` works on macOS, Linux and Windows (bsdtar shipped with Win10+),
  // so a POSIX target can also be fetched from a Windows dev box.
  execFileSync('tar', ['-xzf', tempArchive, '-C', tempExtract], { stdio: 'inherit' });
}

function findBinary(dir, binaryName) {
  const wanted = binaryName.toLowerCase();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBinary(full, binaryName);
      if (found) return found;
    } else if (entry.isFile() && entry.name.toLowerCase() === wanted) {
      return full;
    }
  }
  return null;
}

const foundBin = findBinary(tempExtract, target.binaryName);
if (!foundBin) {
  throw new Error(`${target.binaryName} was not found inside the downloaded archive (${downloadUrl}).`);
}

fs.copyFileSync(foundBin, targetBin);
fs.rmSync(tempArchive, { force: true });
fs.rmSync(tempExtract, { recursive: true, force: true });

if (targetPlatform !== 'win32') {
  // POSIX targets must stay executable; harmless no-op on a Windows host.
  fs.chmodSync(targetBin, 0o755);
}

/* -------------------------------------------------------------------------- */
/* verification                                                               */
/* -------------------------------------------------------------------------- */

if (hostIsTarget) {
  const versionOut = execFileSync(targetBin, ['version'], { encoding: 'utf8' });
  console.log(`Installed ${rel(targetBin)} (${targetKey}):\n${versionOut.trim()}`);
} else {
  const sizeMb = (fs.statSync(targetBin).size / 1024 / 1024).toFixed(2);
  console.log(
    `Installed ${rel(targetBin)} for ${targetKey} (${sizeMb} MB). Skipped execution check: a ${targetPlatform} binary cannot run on ${process.platform}.`
  );
}
