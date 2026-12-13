import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AppUpdateStatus } from '../../shared/types';

export const GITHUB_RELEASE_OWNER = 'zzm1234560621-prog';
export const GITHUB_RELEASE_REPO = 'PrismX';
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_RELEASE_OWNER}/${GITHUB_RELEASE_REPO}/releases/latest`;

export interface ReleaseAssetInfo {
  name: string;
  size: number;
  browser_download_url: string;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(input: string): ParsedSemver | null {
  const cleaned = String(input || '')
    .trim()
    .replace(/^refs\/tags\//i, '')
    .replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    cleaned,
  );
  if (!match) return null;
  return {
    major: Number(match[1] ?? 0),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ?? '',
  };
}

/**
 * Compares two semver strings (`1.5.12`, `v1.5.11`, `1.5.12-beta.1`).
 * Returns `1` when `a > b`, `-1` when `a < b`, and `0` when equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) {
    const na = a.trim().replace(/^v/i, '');
    const nb = b.trim().replace(/^v/i, '');
    return na === nb ? 0 : na > nb ? 1 : -1;
  }
  if (!pa) return -1;
  if (!pb) return 1;

  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) {
      return pa[key] > pb[key] ? 1 : -1;
    }
  }
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

/**
 * Parses standard `sha256sum` output (`<64-hex>  <filename>` or `<64-hex> *<filename>`).
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+[* ]?(.+?)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.posix.basename(match[2].trim().replace(/\\/g, '/')).toLowerCase();
    if (filename) {
      map.set(filename, digest);
    }
  }
  return map;
}

/**
 * Selects the matching installer/archive asset from a GitHub Release for the current OS & arch.
 *
 * Architecture is matched strictly. A release that only publishes `darwin-arm64` must never
 * be offered to an Intel Mac (and `linux-arm64` must never fall back to the x64 tarball):
 * installing a foreign-arch build leaves the user with an app that no longer launches and no
 * way back from inside the app. `null` means "no asset for this machine" — the caller then
 * reports it instead of downloading something unrunnable.
 *
 * Universal macOS binaries are the one legitimate cross-arch match because they contain slices
 * for both architectures.
 */
export function selectReleaseAsset(
  assets: ReleaseAssetInfo[],
  opts: {
    platform: NodeJS.Platform;
    arch: string;
    isWindowsInstalled?: boolean;
  },
): ReleaseAssetInfo | null {
  const valid = assets.filter(
    (a) => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string',
  );
  const findMatch = (predicate: (lowerName: string) => boolean): ReleaseAssetInfo | null =>
    valid.find((a) => predicate(a.name.toLowerCase())) ?? null;

  const arch = String(opts.arch || '').toLowerCase();

  if (opts.platform === 'win32') {
    const archTokens = arch === 'arm64' ? ['arm64', 'x64'] : ['x64'];
    const findSetup = () => {
      for (const tok of archTokens) {
        const hit = findMatch((n) => n.startsWith('prismx-setup-') && n.includes(tok) && n.endsWith('.exe'));
        if (hit) return hit;
      }
      return findMatch((n) => n.startsWith('prismx-setup-') && n.endsWith('.exe'));
    };
    const findPortable = () => {
      for (const tok of archTokens) {
        const hit = findMatch(
          (n) => n.includes(`win-${tok}`) && n.includes('portable') && n.endsWith('.zip'),
        );
        if (hit) return hit;
      }
      return findMatch((n) => n.includes('win') && n.endsWith('.zip'));
    };
    if (opts.isWindowsInstalled !== false) {
      return findSetup() ?? findPortable();
    }
    return findPortable() ?? findSetup();
  }

  if (opts.platform === 'darwin') {
    const archTokens = arch === 'x64' ? ['x64', 'amd64'] : arch === 'arm64' ? ['arm64', 'aarch64'] : [arch];
    const matchesArch = (n: string): boolean =>
      n.includes('darwin-universal') || archTokens.some((tok) => n.includes(`darwin-${tok}`));
    return (
      findMatch((n) => matchesArch(n) && n.endsWith('.dmg')) ??
      findMatch((n) => matchesArch(n) && n.endsWith('.zip')) ??
      null
    );
  }

  if (opts.platform === 'linux') {
    const archTokens = arch === 'arm64' ? ['arm64', 'aarch64'] : ['x64', 'amd64'];
    return (
      findMatch(
        (n) =>
          n.includes('linux-') &&
          archTokens.some((tok) => n.includes(`linux-${tok}`)) &&
          n.endsWith('.tar.gz'),
      ) ?? null
    );
  }

  return null;
}

/**
 * Resolves the target macOS `.app` bundle path from `process.execPath`.
 * Falls back to `/Applications/PrismX.app` when launched directly from a read-only DMG volume or AppTranslocation.
 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  const normalized = String(execPath || '').replace(/\\/g, '/').trim();
  const match = /^(.*?\.app)\/Contents\/MacOS\//i.exec(normalized);
  if (!match) return null;
  const appBundle = match[1];
  if (appBundle.startsWith('/Volumes/') || appBundle.includes('/AppTranslocation/')) {
    return '/Applications/PrismX.app';
  }
  return appBundle;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

function escapePowerShellSingleQuoted(value: string): string {
  return String(value || '').replace(/'/g, "''");
}

function escapePosixSingleQuoted(value: string): string {
  return `'${String(value || '').replace(/'/g, "'\"'\"'")}'`;
}

/** Per-request HTTP deadline for metadata/checksum fetches. */
const HTTP_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Combines abort signals (user cancel + per-request timeout) without relying on
 * `AbortSignal.any`, which is unavailable on some older Node/Electron runtimes.
 */
function anyAbortSignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const list = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (list.length === 0) return new AbortController().signal;
  if (list.length === 1) return list[0];
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function abortedByUserError(): Error {
  const err = new Error('下载已取消');
  err.name = 'AbortError';
  return err;
}

/**
 * Waits for a write-stream event but also settles on `error`, premature `close` and abort.
 * Awaiting a bare `'drain'` event would hang forever as soon as the underlying write fails.
 */
function waitForStreamEvent(
  ws: fs.WriteStream,
  event: 'drain' | 'finish',
  readError: () => Error | null,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      ws.off(event, onDone);
      ws.off('error', onError);
      ws.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onDone = (): void => settle(() => resolve());
    const onError = (err: Error): void => settle(() => reject(err));
    const onClose = (): void =>
      settle(() => reject(readError() ?? new Error('更新包写入流在完成前被关闭')));
    const onAbort = (): void => settle(() => reject(abortedByUserError()));

    const existing = readError();
    if (existing) {
      settle(() => reject(existing));
      return;
    }
    if (signal?.aborted) {
      settle(() => reject(abortedByUserError()));
      return;
    }
    // `close` already fired when the stream is destroyed before we subscribe.
    if (ws.destroyed && event !== 'finish') {
      settle(() => reject(new Error('更新包写入流在完成前被关闭')));
      return;
    }

    ws.once(event, onDone);
    ws.once('error', onError);
    ws.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Builds the Windows command that runs the update script after the app exits.
 *
 * `powershell.exe` must **not** be spawned directly with `detached: true`: on Windows such a
 * child is created as a detached console process and never executes its script (verified on
 * Windows 11 with both Node 22 and Node 24 — the process is created and dies immediately,
 * leaving the script in %TEMP% and no install log). Launching it through `cmd.exe` gives
 * PowerShell a console to attach to, and the detached `cmd.exe` survives the app quitting.
 */
export function buildWindowsUpdaterSpawn(scriptPath: string): { command: string; args: string[] } {
  return {
    command: 'cmd.exe',
    args: [
      '/d',
      '/s',
      '/c',
      'powershell.exe',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      scriptPath,
    ],
  };
}

export function buildWindowsUpdateScript(opts: {
  pid: number;
  assetPath: string;
  isPortableZip: boolean;
  installDir: string;
  exePath: string;
  logPath: string;
}): string {
  const pid = Math.max(0, Math.floor(opts.pid));
  const asset = escapePowerShellSingleQuoted(opts.assetPath);
  const installDir = escapePowerShellSingleQuoted(opts.installDir);
  const exePath = escapePowerShellSingleQuoted(opts.exePath);
  const logPath = escapePowerShellSingleQuoted(opts.logPath);

  const applyBlock = opts.isPortableZip
    ? [
        `$extractDir = Join-Path $env:TEMP ("prismx-upd-" + [Guid]::NewGuid().ToString("N"))`,
        `New-Item -ItemType Directory -Force -Path $extractDir | Out-Null`,
        `Add-Content -Path $logPath -Value "Expanding portable archive..."`,
        `Expand-Archive -Path $assetPath -DestinationPath $extractDir -Force`,
        `$srcExe = Get-ChildItem -Path $extractDir -Recurse -Filter 'PrismX.exe' | Select-Object -First 1`,
        `if (-not $srcExe) { throw 'PrismX.exe not found inside update zip' }`,
        `$srcDir = $srcExe.DirectoryName`,
        // Electron's renderer/GPU/utility children can still hold file handles for a moment
        // after the main process exits, so retry until every locked file is replaceable.
        `$copied = $false`,
        `$code = 0`,
        `for ($try = 0; $try -lt 10; $try++) {`,
        `  & robocopy $srcDir $installDir /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null`,
        `  $code = $LASTEXITCODE`,
        `  if ($code -lt 8) { $copied = $true; break }`,
        `  Add-Content -Path $logPath -Value ("robocopy retry " + ($try + 1) + " exit " + $code)`,
        `  Start-Sleep -Milliseconds 800`,
        `}`,
        `if (-not $copied) { throw ("robocopy failed with exit code " + $code) }`,
        `Remove-Item -Path $extractDir -Recurse -Force -ErrorAction SilentlyContinue`,
      ].join('\r\n')
    : [
        `Add-Content -Path $logPath -Value "Running silent installer..."`,
        // Start-Process joins the argument array with spaces and does not re-quote entries, so an
        // unquoted /DIR= would split "C:\Program Files\PrismX" into two arguments. Embed escaped
        // double quotes so the installer receives a single /DIR="..." token.
        `$installerArgs = @('/SILENT', '/SP-', '/SUPPRESSMSGBOXES', '/CLOSEAPPLICATIONS', '/NORESTART', "/DIR=\`"$installDir\`"")`,
        `$proc = Start-Process -FilePath $assetPath -ArgumentList $installerArgs -Wait -PassThru`,
        `Add-Content -Path $logPath -Value ("Installer exited with code " + $proc.ExitCode)`,
        `if ($proc.ExitCode -ne 0) { throw ("Installer failed with code " + $proc.ExitCode) }`,
      ].join('\r\n');

  return [
    `$ErrorActionPreference = 'Stop'`,
    `$parentPid = ${pid}`,
    `$assetPath = '${asset}'`,
    `$installDir = '${installDir}'`,
    `$exePath = '${exePath}'`,
    `$logPath = '${logPath}'`,
    `Set-Content -Path $logPath -Value ("Starting PrismX update at " + (Get-Date -Format o))`,
    `for ($i = 0; $i -lt 60; $i++) {`,
    `  if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }`,
    `  Start-Sleep -Milliseconds 500`,
    `}`,
    `Start-Sleep -Milliseconds 400`,
    // If the app is still alive (tray/background mode, or a stuck quit) copying over it can
    // only produce a half-updated install, so abort instead of fighting locked files.
    `if (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) {`,
    `  Add-Content -Path $logPath -Value 'ERROR: PrismX did not exit; update aborted. Quit PrismX from the tray menu and retry.'`,
    `  Remove-Item -Path $PSCommandPath -Force -ErrorAction SilentlyContinue`,
    `  exit 1`,
    `}`,
    `try {`,
    applyBlock,
    // Log the version that actually landed on disk so a silent "still on the old build" is visible.
    `  $pkg = Join-Path $installDir 'resources\\app\\package.json'`,
    `  if (Test-Path $pkg) { Add-Content -Path $logPath -Value ("Installed version: " + ((Get-Content $pkg -Raw | ConvertFrom-Json).version)) }`,
    `  Add-Content -Path $logPath -Value 'Update completed successfully.'`,
    `} catch {`,
    `  Add-Content -Path $logPath -Value ("ERROR: " + $_.Exception.Message)`,
    `}`,
    // Always bring the app back, even when the copy failed, so the user is not stranded.
    `if (Test-Path $exePath) { Start-Process -FilePath $exePath }`,
    `Remove-Item -Path $PSCommandPath -Force -ErrorAction SilentlyContinue`,
    ``,
  ].join('\r\n');
}

export function buildMacUpdateScript(opts: {
  pid: number;
  assetPath: string;
  targetAppPath: string;
  logPath: string;
}): string {
  const pid = Math.max(0, Math.floor(opts.pid));
  const assetLower = opts.assetPath.toLowerCase();
  const isDmg = assetLower.endsWith('.dmg');
  const assetQ = escapePosixSingleQuoted(opts.assetPath);
  const targetQ = escapePosixSingleQuoted(opts.targetAppPath);
  const logQ = escapePosixSingleQuoted(opts.logPath);

  const lines = [
    '#!/bin/sh',
    'set -e',
    `PARENT_PID=${pid}`,
    `ASSET=${assetQ}`,
    `TARGET_APP=${targetQ}`,
    `LOG=${logQ}`,
    'MOUNT_DIR=""',
    'STAGE_DIR=$(mktemp -d /tmp/prismx-upd.XXXXXX)',
    'cleanup() {',
    '  if [ -n "$MOUNT_DIR" ]; then',
    '    hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || hdiutil detach -force "$MOUNT_DIR" >/dev/null 2>&1 || true',
    '    rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true',
    '  fi',
    '  rm -rf "$STAGE_DIR" >/dev/null 2>&1 || true',
    '  rm -f "$0" >/dev/null 2>&1 || true',
    '}',
    'trap cleanup EXIT',
    'echo "Starting PrismX macOS update at $(date)" > "$LOG"',
    'i=0',
    'while [ "$i" -lt 50 ]; do',
    '  if ! kill -0 "$PARENT_PID" >/dev/null 2>&1; then break; fi',
    '  sleep 0.5',
    '  i=$((i + 1))',
    'done',
  ];

  if (isDmg) {
    lines.push(
      'MOUNT_DIR=$(mktemp -d /tmp/prismx-dmg.XXXXXX)',
      'ATTACHED=0',
      'for attempt in 1 2 3; do',
      '  if hdiutil attach "$ASSET" -noverify -nobrowse -readonly -mountpoint "$MOUNT_DIR" >>"$LOG" 2>&1; then',
      '    ATTACHED=1',
      '    break',
      '  fi',
      '  sleep 2',
      'done',
      'if [ "$ATTACHED" -ne 1 ]; then echo "Failed to attach DMG" >> "$LOG"; exit 1; fi',
      'SRC_APP=$(find "$MOUNT_DIR" -maxdepth 2 -name "*.app" | head -n 1)',
      'if [ -z "$SRC_APP" ]; then echo "No .app found inside DMG" >> "$LOG"; exit 1; fi',
      'ditto "$SRC_APP" "$STAGE_DIR/PrismX.app" >>"$LOG" 2>&1',
    );
  } else {
    lines.push(
      'ditto -x -k "$ASSET" "$STAGE_DIR" >>"$LOG" 2>&1',
      'SRC_APP=$(find "$STAGE_DIR" -maxdepth 2 -name "*.app" | head -n 1)',
      'if [ -z "$SRC_APP" ]; then echo "No .app found inside ZIP" >> "$LOG"; exit 1; fi',
      'if [ "$SRC_APP" != "$STAGE_DIR/PrismX.app" ]; then mv "$SRC_APP" "$STAGE_DIR/PrismX.app"; fi',
    );
  }

  lines.push(
    'TARGET_PARENT=$(dirname "$TARGET_APP")',
    'if [ -w "$TARGET_PARENT" ] && { [ ! -e "$TARGET_APP" ] || [ -w "$TARGET_APP" ]; }; then',
    '  rm -rf "$TARGET_APP"',
    '  ditto "$STAGE_DIR/PrismX.app" "$TARGET_APP" >>"$LOG" 2>&1',
    '  xattr -cr "$TARGET_APP" >/dev/null 2>&1 || true',
    'else',
    // Never interpolate the app path into AppleScript source (a quote or backslash in the path
    // would break out of the `do shell script` string). Pass the paths as osascript run
    // arguments and let AppleScript's `quoted form of` escape them for the shell instead.
    `  osascript -e 'on run argv' -e 'do shell script ("rm -rf " & quoted form of item 1 of argv & " && ditto " & quoted form of item 2 of argv & " " & quoted form of item 1 of argv & " && (xattr -cr " & quoted form of item 1 of argv & " || true)") with administrator privileges' -e 'end run' -- "$TARGET_APP" "$STAGE_DIR/PrismX.app" >>"$LOG" 2>&1`,
    'fi',
    'echo "Relaunching $TARGET_APP" >> "$LOG"',
    'open -n "$TARGET_APP" >>"$LOG" 2>&1 || true',
  );

  return `${lines.join('\n')}\n`;
}

export function buildLinuxUpdateScript(opts: {
  pid: number;
  assetPath: string;
  installDir: string;
  exePath: string;
  logPath: string;
}): string {
  const pid = Math.max(0, Math.floor(opts.pid));
  const lines = [
    '#!/bin/sh',
    'set -e',
    `PARENT_PID=${pid}`,
    `ASSET=${escapePosixSingleQuoted(opts.assetPath)}`,
    `INSTALL_DIR=${escapePosixSingleQuoted(opts.installDir)}`,
    `EXE_PATH=${escapePosixSingleQuoted(opts.exePath)}`,
    `LOG=${escapePosixSingleQuoted(opts.logPath)}`,
    'STAGE_DIR=$(mktemp -d /tmp/prismx-upd.XXXXXX)',
    'cleanup() {',
    '  rm -rf "$STAGE_DIR" >/dev/null 2>&1 || true',
    '  rm -f "$0" >/dev/null 2>&1 || true',
    '}',
    'trap cleanup EXIT',
    'echo "Starting PrismX Linux update at $(date)" > "$LOG"',
    'i=0',
    'while [ "$i" -lt 50 ]; do',
    '  if ! kill -0 "$PARENT_PID" >/dev/null 2>&1; then break; fi',
    '  sleep 0.5',
    '  i=$((i + 1))',
    'done',
    'tar -xzf "$ASSET" -C "$STAGE_DIR" >>"$LOG" 2>&1',
    'SRC_BIN=$(find "$STAGE_DIR" -maxdepth 3 -type f -name "prismx" | head -n 1)',
    'if [ -z "$SRC_BIN" ]; then echo "prismx binary not found inside tar.gz" >> "$LOG"; exit 1; fi',
    'SRC_DIR=$(dirname "$SRC_BIN")',
    'cp -a "$SRC_DIR/." "$INSTALL_DIR/" >>"$LOG" 2>&1',
    'chmod +x "$EXE_PATH" >/dev/null 2>&1 || true',
    'nohup "$EXE_PATH" >/dev/null 2>&1 &',
  ];
  return `${lines.join('\n')}\n`;
}

export type UpdaterFetchFn = (
  url: string,
  init: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<{ response: Response; viaProxy?: string }>;

export interface AppUpdaterOptions {
  currentVersion: string;
  userDataDir: string;
  isPackaged: boolean;
  execPath: string;
  platform: NodeJS.Platform;
  arch: string;
  releaseApiUrl?: string;
  fetchUrl: UpdaterFetchFn;
  onStatusChange?: (status: AppUpdateStatus) => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  onPrepareInstall?: () => Promise<void> | void;
  onRevealFile?: (filePath: string) => void;
  onQuitApp?: () => void;
}

export class AppUpdater {
  private readonly opts: AppUpdaterOptions;
  private readonly isWindowsInstalled: boolean;
  private readonly canAutoInstallFlag: boolean;
  private status: AppUpdateStatus;
  private selectedAsset: ReleaseAssetInfo | null = null;
  private checksumAsset: ReleaseAssetInfo | null = null;
  private activeAbort: AbortController | null = null;
  private checkPromise: Promise<AppUpdateStatus> | null = null;
  private downloadPromise: Promise<AppUpdateStatus> | null = null;

  constructor(opts: AppUpdaterOptions) {
    this.opts = opts;
    this.isWindowsInstalled =
      opts.platform === 'win32'
        ? fs.existsSync(path.join(path.dirname(opts.execPath || ''), 'unins000.exe'))
        : false;
    this.canAutoInstallFlag = this.computeCanAutoInstall();
    this.status = {
      stage: 'idle',
      currentVersion: String(opts.currentVersion || '1.0.0').replace(/^v/i, ''),
      canAutoInstall: this.canAutoInstallFlag,
    };
  }

  private computeCanAutoInstall(): boolean {
    if (!this.opts.isPackaged) return false;
    if (this.opts.platform === 'win32') return true;
    if (this.opts.platform === 'darwin') return resolveMacAppBundlePath(this.opts.execPath) !== null;
    if (this.opts.platform === 'linux') return Boolean(this.opts.execPath);
    return false;
  }

  getStatus(): AppUpdateStatus {
    return { ...this.status };
  }

  private setStatus(next: Partial<AppUpdateStatus> & { stage: AppUpdateStatus['stage'] }): AppUpdateStatus {
    this.status = {
      ...this.status,
      ...next,
      currentVersion: this.status.currentVersion,
      canAutoInstall: this.canAutoInstallFlag,
    };
    this.opts.onStatusChange?.({ ...this.status });
    return { ...this.status };
  }

  dispose(): void {
    try {
      this.activeAbort?.abort();
    } catch { /* abort() on a finished controller is a no-op */ }
    this.activeAbort = null;
  }

  async checkForUpdates(options?: {
    silent?: boolean;
    autoDownload?: boolean;
  }): Promise<AppUpdateStatus> {
    if (this.downloadPromise) {
      return this.getStatus();
    }
    if (this.checkPromise) {
      return this.checkPromise;
    }

    const silent = Boolean(options?.silent);
    const autoDownload = Boolean(options?.autoDownload);

    this.checkPromise = (async () => {
      if (!silent || this.status.stage === 'idle' || this.status.stage === 'error') {
        this.setStatus({ stage: 'checking', error: undefined });
      }
      const apiUrl = this.opts.releaseApiUrl || GITHUB_LATEST_RELEASE_API;
      try {
        const { response, viaProxy } = await this.opts.fetchUrl(apiUrl, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `PrismX/${this.status.currentVersion}`,
          },
          // A hung release-metadata request must not leave the updater in 'checking' forever.
          signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(`GitHub Release API HTTP ${response.status}`);
        }
        const payload = (await response.json()) as {
          tag_name?: string;
          html_url?: string;
          body?: string;
          published_at?: string;
          assets?: ReleaseAssetInfo[];
        };
        const latestVersion = String(payload.tag_name || '').trim().replace(/^v/i, '');
        if (!latestVersion) {
          throw new Error('Release tag_name is missing');
        }
        const checkedAt = Date.now();
        const assets = Array.isArray(payload.assets) ? payload.assets : [];
        const matched = selectReleaseAsset(assets, {
          platform: this.opts.platform,
          arch: this.opts.arch,
          isWindowsInstalled: this.isWindowsInstalled,
        });
        const sumsAsset =
          assets.find((a) => String(a.name || '').toLowerCase() === 'sha256sums.txt') ?? null;

        const isNewer = compareSemver(latestVersion, this.status.currentVersion) > 0;
        if (!isNewer) {
          this.selectedAsset = null;
          this.checksumAsset = null;
          return this.setStatus({
            stage: 'up-to-date',
            latestVersion,
            releaseUrl: payload.html_url,
            releaseNotes: typeof payload.body === 'string' ? payload.body : undefined,
            publishedAt: payload.published_at,
            assetName: undefined,
            assetSize: undefined,
            downloadedBytes: undefined,
            totalBytes: undefined,
            speedBps: undefined,
            downloadedPath: undefined,
            checkedAt,
            error: undefined,
            viaProxy,
          });
        }

        // A newer release exists but ships nothing this machine can run (e.g. an Intel Mac
        // against an arm64-only release). Report it instead of installing a broken build.
        if (!matched) {
          this.selectedAsset = null;
          this.checksumAsset = null;
          const archLabel = `${this.opts.platform}-${this.opts.arch || 'unknown'}`;
          const message = `v${latestVersion} 未提供 ${archLabel} 架构的安装包，已跳过本次更新（不会跨架构安装）`;
          this.opts.onLog?.('warn', message);
          return this.setStatus({
            stage: 'error',
            latestVersion,
            releaseUrl: payload.html_url,
            releaseNotes: typeof payload.body === 'string' ? payload.body : undefined,
            publishedAt: payload.published_at,
            assetName: undefined,
            assetSize: undefined,
            downloadedBytes: undefined,
            totalBytes: undefined,
            speedBps: undefined,
            downloadedPath: undefined,
            checkedAt,
            error: message,
            viaProxy,
          });
        }

        this.selectedAsset = matched;
        this.checksumAsset = sumsAsset;
        const nextStatus = this.setStatus({
          stage: 'available',
          latestVersion,
          releaseUrl: payload.html_url,
          releaseNotes: typeof payload.body === 'string' ? payload.body : undefined,
          publishedAt: payload.published_at,
          assetName: matched?.name,
          assetSize: matched?.size,
          downloadedBytes: 0,
          totalBytes: matched?.size,
          speedBps: 0,
          downloadedPath: undefined,
          checkedAt,
          error: undefined,
          viaProxy,
        });

        this.opts.onLog?.(
          'info',
          `检测到 PrismX 新版本 v${latestVersion}（当前 v${this.status.currentVersion}${viaProxy ? ` · 经由 ${viaProxy}` : ''}）`,
        );

        if (autoDownload && matched) {
          return await this.downloadUpdate();
        }
        return nextStatus;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (silent) {
          this.opts.onLog?.('warn', `后台检查更新失败：${msg}`);
          if (this.status.stage === 'checking') {
            return this.setStatus({ stage: 'idle', error: undefined });
          }
          return this.getStatus();
        }
        this.opts.onLog?.('warn', `检查更新失败：${msg}`);
        return this.setStatus({
          stage: 'error',
          checkedAt: Date.now(),
          error: msg,
        });
      } finally {
        this.checkPromise = null;
      }
    })();

    return this.checkPromise;
  }

  async downloadUpdate(): Promise<AppUpdateStatus> {
    if (this.downloadPromise) {
      return this.downloadPromise;
    }
    if (!this.selectedAsset) {
      const msg = '未找到适用于当前系统的安装包资产，请打开 GitHub 发布页手动下载。';
      return this.setStatus({ stage: 'error', error: msg });
    }

    const asset = this.selectedAsset;
    const checksumAsset = this.checksumAsset;
    const updatesDir = path.join(this.opts.userDataDir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const safeAssetName = path.basename(asset.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalPath = path.join(updatesDir, safeAssetName);
    const partPath = `${finalPath}.part`;

    const abort = new AbortController();
    this.activeAbort = abort;

    this.downloadPromise = (async () => {
      try {
        this.setStatus({
          stage: 'downloading',
          assetName: asset.name,
          assetSize: asset.size,
          downloadedBytes: 0,
          totalBytes: asset.size,
          speedBps: 0,
          downloadedPath: undefined,
          error: undefined,
        });

        const { response, viaProxy } = await this.opts.fetchUrl(asset.browser_download_url, {
          headers: {
            Accept: 'application/octet-stream',
            'User-Agent': `PrismX/${this.status.currentVersion}`,
          },
          signal: abort.signal,
        });
        if (!response.ok) {
          throw new Error(`下载安装包失败：HTTP ${response.status}`);
        }
        const headerTotal = Number(response.headers.get('content-length') || 0);
        const totalBytes = headerTotal > 0 ? headerTotal : asset.size || 0;

        fs.rmSync(partPath, { force: true });
        const ws = fs.createWriteStream(partPath);
        // Attach immediately: without an 'error' listener a failed write crashes the process, and
        // a drain wait that only listens for 'drain' would hang forever on disk-full/EIO.
        let streamError: Error | null = null;
        ws.on('error', (err) => {
          streamError = err;
        });
        const readStreamError = (): Error | null => streamError;
        let received = 0;
        let lastSpeedAt = Date.now();
        let lastSpeedBytes = 0;
        let lastEmitAt = lastSpeedAt;
        let speedBps = 0;

        try {
          if (response.body) {
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (abort.signal.aborted) {
                throw new Error('ABORTED_BY_USER');
              }
              if (value && value.byteLength > 0) {
                const canContinue = ws.write(Buffer.from(value));
                if (!canContinue) {
                  await waitForStreamEvent(ws, 'drain', readStreamError, abort.signal);
                }
                received += value.byteLength;
                const now = Date.now();
                if (now - lastSpeedAt >= 250) {
                  speedBps = Math.round(((received - lastSpeedBytes) * 1000) / Math.max(1, now - lastSpeedAt));
                  lastSpeedAt = now;
                  lastSpeedBytes = received;
                }
                if (now - lastEmitAt >= 200) {
                  lastEmitAt = now;
                  this.setStatus({
                    stage: 'downloading',
                    downloadedBytes: received,
                    totalBytes: Math.max(totalBytes, received),
                    speedBps,
                    viaProxy,
                  });
                }
              }
            }
          } else {
            const buf = Buffer.from(await response.arrayBuffer());
            ws.write(buf);
            received = buf.byteLength;
          }
          ws.end();
          await waitForStreamEvent(ws, 'finish', readStreamError, abort.signal);
        } catch (streamErr) {
          try {
            ws.destroy();
          } catch { /* socket already failed; destroy is best-effort */ }
          fs.rmSync(partPath, { force: true });
          throw streamErr;
        }

        if (checksumAsset) {
          this.setStatus({
            stage: 'verifying',
            downloadedBytes: received,
            totalBytes: Math.max(totalBytes, received),
            speedBps: 0,
            viaProxy,
          });
          // Fail closed: when the release advertises a checksum file, the install must not
          // proceed unless the asset entry is present and its digest matches. A failed fetch,
          // a non-200 response or a missing entry is an error — never a reason to skip
          // verification.
          let sumsText: string;
          try {
            const { response: sumRes } = await this.opts.fetchUrl(checksumAsset.browser_download_url, {
              headers: { 'User-Agent': `PrismX/${this.status.currentVersion}` },
              signal: anyAbortSignal([abort.signal, AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS)]),
            });
            if (!sumRes.ok) {
              throw new Error(`HTTP ${sumRes.status}`);
            }
            sumsText = await sumRes.text();
          } catch (verifyErr) {
            fs.rmSync(partPath, { force: true });
            if (abort.signal.aborted) {
              throw verifyErr;
            }
            const reason = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
            throw new Error(
              `无法校验更新包：拉取校验文件 ${checksumAsset.name} 失败（${reason}），已中止安装`,
            );
          }

          const expected = parseSha256Sums(sumsText).get(asset.name.toLowerCase());
          if (!expected) {
            fs.rmSync(partPath, { force: true });
            throw new Error(
              `无法校验更新包：校验文件 ${checksumAsset.name} 中未找到 ${asset.name} 的 SHA-256 条目，已中止安装`,
            );
          }
          const actual = await computeFileSha256(partPath);
          if (actual !== expected) {
            fs.rmSync(partPath, { force: true });
            throw new Error(`SHA-256 校验失败（期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`);
          }
        } else {
          this.opts.onLog?.('warn', '发布版本未提供校验文件，已跳过 SHA-256 校验');
        }

        fs.rmSync(finalPath, { force: true });
        try {
          fs.renameSync(partPath, finalPath);
        } catch {
          fs.copyFileSync(partPath, finalPath);
          fs.rmSync(partPath, { force: true });
        }

        const sizeOnDisk = fs.statSync(finalPath).size;
        this.opts.onLog?.('info', `PrismX v${this.status.latestVersion} 更新包下载并校验完成：${finalPath}`);
        return this.setStatus({
          stage: 'downloaded',
          downloadedBytes: sizeOnDisk,
          totalBytes: sizeOnDisk,
          speedBps: 0,
          downloadedPath: finalPath,
          error: undefined,
          viaProxy,
        });
      } catch (err) {
        fs.rmSync(partPath, { force: true });
        const aborted =
          abort.signal.aborted ||
          (err instanceof Error && (err.name === 'AbortError' || err.message === 'ABORTED_BY_USER'));
        if (aborted) {
          return this.setStatus({
            stage: 'available',
            downloadedBytes: 0,
            speedBps: 0,
            downloadedPath: undefined,
            error: undefined,
          });
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.onLog?.('error', `下载更新失败：${msg}`);
        return this.setStatus({
          stage: 'error',
          speedBps: 0,
          error: msg,
        });
      } finally {
        if (this.activeAbort === abort) {
          this.activeAbort = null;
        }
        this.downloadPromise = null;
      }
    })();

    return this.downloadPromise;
  }

  cancelDownload(): AppUpdateStatus {
    if (this.activeAbort) {
      try {
        this.activeAbort.abort();
      } catch { /* abort() on a finished controller is a no-op */ }
    }
    if (this.status.stage === 'downloading' || this.status.stage === 'verifying') {
      return this.setStatus({
        stage: this.selectedAsset ? 'available' : 'idle',
        downloadedBytes: 0,
        speedBps: 0,
        error: undefined,
      });
    }
    return this.getStatus();
  }

  async installUpdate(): Promise<{ launchedInstaller: boolean; revealedInFolder?: boolean }> {
    const assetPath = this.status.downloadedPath;
    if (!assetPath || !fs.existsSync(assetPath)) {
      throw new Error('更新包文件不存在，请重新下载。');
    }
    if (!this.canAutoInstallFlag) {
      this.opts.onRevealFile?.(assetPath);
      return { launchedInstaller: false, revealedInFolder: true };
    }

    this.setStatus({ stage: 'installing', error: undefined });
    try {
      await this.opts.onPrepareInstall?.();
    } catch (err) {
      this.opts.onLog?.('warn', `安装前清理后台服务出现警告：${err instanceof Error ? err.message : String(err)}`);
    }

    const logPath = path.join(this.opts.userDataDir, 'updates', 'install.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    if (this.opts.platform === 'win32') {
      const scriptPath = path.join(os.tmpdir(), `prismx-update-${Date.now()}.ps1`);
      const isPortableZip = assetPath.toLowerCase().endsWith('.zip');
      const script = buildWindowsUpdateScript({
        pid: process.pid,
        assetPath,
        isPortableZip,
        installDir: path.dirname(this.opts.execPath),
        exePath: this.opts.execPath,
        logPath,
      });
      fs.writeFileSync(scriptPath, script, 'utf8');
      // Launch through cmd.exe: a detached powershell.exe child never runs on Windows.
      const spawnSpec = buildWindowsUpdaterSpawn(scriptPath);
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      this.opts.onQuitApp?.();
      return { launchedInstaller: true };
    }

    if (this.opts.platform === 'darwin') {
      const targetAppPath = resolveMacAppBundlePath(this.opts.execPath);
      if (!targetAppPath) {
        this.opts.onRevealFile?.(assetPath);
        return { launchedInstaller: false, revealedInFolder: true };
      }
      const scriptPath = path.join(os.tmpdir(), `prismx-update-${Date.now()}.sh`);
      const script = buildMacUpdateScript({
        pid: process.pid,
        assetPath,
        targetAppPath,
        logPath,
      });
      fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
      const child = spawn('/bin/sh', [scriptPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      this.opts.onQuitApp?.();
      return { launchedInstaller: true };
    }

    const scriptPath = path.join(os.tmpdir(), `prismx-update-${Date.now()}.sh`);
    const script = buildLinuxUpdateScript({
      pid: process.pid,
      assetPath,
      installDir: path.dirname(this.opts.execPath),
      exePath: this.opts.execPath,
      logPath,
    });
    fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    this.opts.onQuitApp?.();
    return { launchedInstaller: true };
  }
}
