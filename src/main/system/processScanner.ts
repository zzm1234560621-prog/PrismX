import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { InstalledAppInfo, RunningProcessInfo } from '../../shared/types';

const execFileAsync = promisify(execFile);

const POWERSHELL_EXE = 'powershell.exe';
const POWERSHELL_ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

/** Upper bound for the PowerShell round-trip; enumerating processes is fast. */
const QUERY_TIMEOUT_MS = 20_000;

/** `Get-Process` on a busy machine can produce a few MB of JSON. */
const QUERY_MAX_BUFFER = 32 * 1024 * 1024;

/** `plutil` only reads a single property list, so a short timeout is plenty. */
const PLUTIL_TIMEOUT_MS = 10_000;

/** Property lists for an app bundle are tiny; anything larger is suspicious. */
const PLIST_MAX_BUFFER = 4 * 1024 * 1024;

/** Installed-app enumeration is expensive (PowerShell / plutil); cache it briefly. */
const INSTALLED_APPS_CACHE_TTL_MS = 60_000;

let installedAppsCache: { at: number; apps: InstalledAppInfo[] } | null = null;
let installedAppsScan: Promise<InstalledAppInfo[]> | null = null;

/**
 * Enumerates every process that exposes an executable path (i.e. anything we
 * could route by path) and serialises it as compact JSON.
 *
 * `[Console]::OutputEncoding` is set to UTF-8 up front: without it PowerShell
 * writes the redirected stdout stream as the active ANSI/OEM code page and
 * non-ASCII window titles (e.g. Chinese) come back garbled.
 */
export const PROCESS_QUERY_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "Get-Process | Where-Object { $_.Path } | Select-Object @{N='name';E={[System.IO.Path]::GetFileName($_.Path)}}, @{N='path';E={$_.Path}}, @{N='windowTitle';E={$_.MainWindowTitle}}, @{N='pid';E={$_.Id}} | ConvertTo-Json -Compress",
].join('\n');

/**
 * Lists running processes that have a resolvable executable path, one entry per
 * distinct path (Windows paths are case-insensitive, so duplicates such as the
 * many `chrome.exe` processes collapse into a single entry).
 *
 * Entries with a non-empty window title sort first, then alphabetically by
 * process name, which is what the "pick an app to route" UI wants.
 */
export async function listRunningProcesses(): Promise<RunningProcessInfo[]> {
  if (process.platform === 'darwin') {
    const stdout = await runPosixPsQuery();
    return parseMacPsOutput(stdout);
  }

  if (process.platform === 'linux') {
    return listLinuxProcesses();
  }

  const stdout = await runProcessQuery();
  return parseProcessList(stdout);
}

// ---------------------------------------------------------------------------
// macOS: `ps` based process discovery
// ---------------------------------------------------------------------------

const PS_EXE = 'ps';

/** `pid=,comm=` drops the header and prints the full executable path for `comm`. */
const PS_ARGS = ['-axo', 'pid=,comm='] as const;

async function runPosixPsQuery(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(PS_EXE, [...PS_ARGS], {
      encoding: 'utf8',
      timeout: QUERY_TIMEOUT_MS,
      maxBuffer: QUERY_MAX_BUFFER,
    });
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to enumerate running processes via ps: ${describeExecError(error)}`,
      { cause: error },
    );
  }
}

/**
 * Parses the output of `ps -axo pid=,comm=`.
 *
 * `comm` is right-aligned after the pid and may itself contain spaces (e.g.
 * `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`), so the pid is
 * matched as a leading run of digits and everything that follows is the path.
 * Rows whose `comm` is not an absolute path (kernel threads report a bare
 * command name such as `kernel_task`) are dropped: they cannot be routed by
 * path.
 *
 * Duplicates are collapsed by exact path and the result is ordered by lowercased
 * name, then pid, to match the picker's expectations. Exported for tests.
 */
export function parseMacPsOutput(stdout: string): RunningProcessInfo[] {
  const text = typeof stdout === 'string' ? stdout : '';
  const byPath = new Map<string, RunningProcessInfo>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;

    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid)) continue;

    const execPath = match[2].trim();
    if (!execPath.startsWith('/')) continue;

    if (byPath.has(execPath)) continue;

    const name = path.posix.basename(execPath);
    if (!name) continue;

    byPath.set(execPath, { name, path: execPath, pid });
  }

  return [...byPath.values()].sort(comparePosixProcesses);
}

// ---------------------------------------------------------------------------
// Windows: PowerShell 5.1 based discovery (unchanged)
// ---------------------------------------------------------------------------

const INSTALLED_APPS_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$apps = @{}
function Add-App($label, $exePath, $running, $title, $store) {
  if ([string]::IsNullOrWhiteSpace($exePath)) { return }
  $clean = $exePath.Trim().Trim('"')
  if ($clean -match '^([^,]+\\.exe)') { $clean = $Matches[1].Trim('"') }
  if (-not $clean.ToLower().EndsWith('.exe')) { return }
  # WindowsApps (MSIX) lives behind an ACL that can deny even reading a single
  # file on some machines; trust the package manifest instead of the probe.
  if (-not $store) {
    if (-not (Test-Path -LiteralPath $clean -PathType Leaf)) { return }
  }
  $fileName = [System.IO.Path]::GetFileName($clean)
  if ($fileName -match '^(unins|uninstall|setup|update|updater|crash|elevate|installer)') { return }
  $key = $clean.ToLower()
  $systemRoot = if ($env:SystemRoot) { $env:SystemRoot.ToLower().TrimEnd('\\') + '\\' } else { 'c:\\windows\\' }
  $isSys = ($key.StartsWith($systemRoot))
  if (-not $apps.ContainsKey($key)) {
    $fallbackLabel = [System.IO.Path]::GetFileNameWithoutExtension($clean)
    $apps[$key] = [pscustomobject]@{
      label = if ($label) { $label.Trim() } else { $fallbackLabel }
      name = $fileName
      path = $clean
      running = [bool]$running
      windowTitle = if ($title) { $title.Trim() } else { '' }
      isSystem = $isSys
      storeApp = [bool]$store
    }
  } else {
    if ($running) { $apps[$key].running = $true }
    if ($title -and -not $apps[$key].windowTitle) { $apps[$key].windowTitle = $title.Trim() }
    $fallbackLabel = [System.IO.Path]::GetFileNameWithoutExtension($clean)
    if ($label -and $apps[$key].label -eq $fallbackLabel) { $apps[$key].label = $label.Trim() }
  }
}
$shell = New-Object -ComObject WScript.Shell
$menuDirs = @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs")
foreach ($dir in $menuDirs) {
  if (Test-Path $dir) {
    Get-ChildItem -Path $dir -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        $lnk = $shell.CreateShortcut($_.FullName)
        Add-App $_.BaseName $lnk.TargetPath $false ''
      } catch {}
    }
  }
}
$regPaths = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
Get-ItemProperty $regPaths -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.DisplayName -and $_.DisplayIcon) { Add-App $_.DisplayName $_.DisplayIcon $false '' }
}
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path } | ForEach-Object {
  Add-App $null $_.Path $true $_.MainWindowTitle $false
}
# Microsoft Store (MSIX) apps: no Uninstall registry entry and no .lnk in the
# Start Menu folders -- both are registered in the package manifest instead.
# Without this they never appear in the list at all (Claude, ChatGPT, Spotify,
# WhatsApp desktop ...), which reads as "有装但分流看不到".
Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object {
  $_.InstallLocation -and -not $_.IsFramework -and -not $_.Name.StartsWith('Microsoft.') -and -not $_.Name.StartsWith('MicrosoftWindows.') -and -not $_.Name.StartsWith('Windows.')
} | ForEach-Object {
  $pkg = $_
  try {
    $manifest = Get-AppxPackageManifest $pkg
    # One entry per package: prefer the application whose exe matches the
    # package name (Claude -> app\\Claude.exe), otherwise the first real one.
    # Side-cars inside the package (ssh helpers, crash handlers, updaters) are
    # not the app the user launches.
    $chosen = $null
    foreach ($app in $manifest.Package.Applications.Application) {
      $rel = [string]$app.Executable
      if ([string]::IsNullOrWhiteSpace($rel)) { continue }
      # AppListEntry="none" marks helpers that must not appear in the Start
      # menu (driver/OEM packages, ssh side-cars); the user-facing app leaves it
      # empty or "default".
      if ($app.VisualElements.AppListEntry -eq 'none') { continue }
      if ($rel -match '(?i)(^|\\\\)resources\\\\' -or $rel -match '(?i)(ssh-|crash|update|installer)') { continue }
      $stem = [System.IO.Path]::GetFileNameWithoutExtension($rel)
      if (-not $chosen) { $chosen = $rel }
      if ($stem -ieq $pkg.Name) { $chosen = $rel; break }
    }
    if ($chosen) {
      $exe = Join-Path $pkg.InstallLocation ($chosen -replace '/', '\\')
      Add-App $pkg.Name $exe $false '' $true
    }
  } catch {}
}
@($apps.Values) | ConvertTo-Json -Compress
`;

/**
 * Lists installable/routable applications for the current platform.
 *
 * Results are cached in memory for {@link INSTALLED_APPS_CACHE_TTL_MS} because
 * scanning is expensive (a PowerShell round-trip on Windows, one `plutil` per
 * bundle on macOS). Pass `forceRefresh` to bypass the cache.
 *
 * Windows keeps the original PowerShell implementation; macOS walks the
 * `.app` bundles in the standard application roots and Linux reads the XDG
 * `.desktop` entries.
 */
export async function scanInstalledApps(forceRefresh = false): Promise<InstalledAppInfo[]> {
  if (!forceRefresh && installedAppsCache && Date.now() - installedAppsCache.at < INSTALLED_APPS_CACHE_TTL_MS) {
    return installedAppsCache.apps;
  }
  // Coalesce concurrent scans (e.g. two windows opening the routing page).
  if (!forceRefresh && installedAppsScan) return installedAppsScan;

  const scan = (async (): Promise<InstalledAppInfo[]> => {
    if (process.platform === 'darwin') {
      return scanMacInstalledApps();
    }

    if (process.platform === 'linux') {
      return scanLinuxInstalledApps();
    }

    return scanWindowsInstalledApps();
  })();
  installedAppsScan = scan;

  try {
    const apps = await scan;
    installedAppsCache = { at: Date.now(), apps };
    return apps;
  } finally {
    if (installedAppsScan === scan) installedAppsScan = null;
  }
}

async function scanWindowsInstalledApps(): Promise<InstalledAppInfo[]> {
  const encoded = Buffer.from(INSTALLED_APPS_PS_SCRIPT, 'utf16le').toString('base64');
  let stdout = '';
  try {
    const res = await execFileAsync(
      POWERSHELL_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: QUERY_MAX_BUFFER,
      },
    );
    stdout = res.stdout;
  } catch (error) {
    throw new Error(
      `扫描本机已安装软件失败: ${describeExecError(error)}`,
      { cause: error },
    );
  }

  const text = normalizeOutput(stdout);
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const result: InstalledAppInfo[] = [];

  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const exePath = asString(raw.path);
    const name = asString(raw.name) || basename(exePath);
    if (!exePath || !name) continue;
    const label = asString(raw.label) || name.replace(/\.exe$/i, '');
    const windowTitle = asString(raw.windowTitle);
    result.push({
      label,
      name,
      path: exePath,
      running: Boolean(raw.running),
      ...(windowTitle ? { windowTitle } : {}),
      isSystem: Boolean(raw.isSystem),
      ...(raw.storeApp === true ? { storeApp: true } : {}),
    });
  }

  return sortInstalledApps(result);
}

// ---------------------------------------------------------------------------
// macOS: `.app` bundle discovery
// ---------------------------------------------------------------------------

/** Roots that hold `.app` bundles on macOS. */
function macApplicationRoots(): string[] {
  return [
    '/Applications',
    '/System/Applications',
    path.join(os.homedir(), 'Applications'),
  ];
}

interface MacBundleMetadata {
  label: string;
  bundleExecutable: string;
}

/**
 * Reads `Contents/Info.plist` for a bundle.
 *
 * `plutil -convert json -o - <plist>` handles both binary and XML plists, which
 * is the only reliable way to read modern bundles. When `plutil` is unavailable
 * or the file is malformed we fall back to a plain XML regex over the raw file
 * (only XML plists work in that case, which is fine for older bundles).
 */
async function readMacBundleMetadata(appDir: string): Promise<MacBundleMetadata | null> {
  const fallbackLabel = path.basename(appDir).replace(/\.app$/i, '');
  const plistPath = path.join(appDir, 'Contents', 'Info.plist');

  let dict: Record<string, unknown> | null = null;
  try {
    const { stdout } = await execFileAsync(
      'plutil',
      ['-convert', 'json', '-o', '-', plistPath],
      {
        encoding: 'utf8',
        timeout: PLUTIL_TIMEOUT_MS,
        maxBuffer: PLIST_MAX_BUFFER,
      },
    );
    const parsed = JSON.parse(stdout.trim() || 'null') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      dict = parsed as Record<string, unknown>;
    }
  } catch {
    // Missing plist, non-zero exit or non-JSON output: try the XML fallback.
    dict = null;
  }

  let bundleExecutable = dict ? asString(dict.CFBundleExecutable) : '';
  let label = dict
    ? asString(dict.CFBundleDisplayName) || asString(dict.CFBundleName)
    : '';

  if (!bundleExecutable) {
    const plistXml = readTextFile(plistPath);
    if (plistXml) {
      bundleExecutable = plistStringValue(plistXml, 'CFBundleExecutable');
      if (!label) {
        label = plistStringValue(plistXml, 'CFBundleDisplayName')
          || plistStringValue(plistXml, 'CFBundleName');
      }
    }
  }

  if (!bundleExecutable) return null;
  return { label: label || fallbackLabel, bundleExecutable };
}

const MAC_COMMON_SYSTEM_APPS = new Set([
  'safari.app',
  'mail.app',
  'app store.app',
  'calendar.app',
  'contacts.app',
  'notes.app',
  'messages.app',
  'maps.app',
  'music.app',
  'podcasts.app',
  'tv.app',
  'books.app',
  'facetime.app',
  'news.app',
  'reminders.app',
  'weather.app',
]);

/**
 * Returns `true` for internal/utility macOS system bundles under `/System/` that
 * belong under the "System Apps" filter, while keeping everyday user-facing
 * built-in apps (Safari, Mail, Calendar, App Store, etc.) visible in Common Apps.
 */
export function isMacSystemAppBundle(appDir: string): boolean {
  const normalized = appDir.replace(/\\/g, '/');
  if (!normalized.startsWith('/System/')) return false;
  if (normalized.includes('/Utilities/')) return true;
  const bundleName = path.posix.basename(normalized).toLowerCase();
  return !MAC_COMMON_SYSTEM_APPS.has(bundleName);
}

async function scanMacInstalledApps(): Promise<InstalledAppInfo[]> {
  const runningPaths = new Set((await listRunningProcesses()).map((item) => item.path));
  const apps = new Map<string, InstalledAppInfo>();

  // `plutil` is spawned once per bundle; running them serially makes the first
  // visit to the routing page noticeably slow on machines with many apps.
  const bundles = macApplicationRoots().flatMap((root) => listMacAppBundles(root));
  const concurrency = 8;
  let cursor = 0;

  const probeOne = async (appDir: string): Promise<void> => {
    const metadata = await readMacBundleMetadata(appDir);
    if (!metadata) return;
    const execPath = path.join(appDir, 'Contents', 'MacOS', metadata.bundleExecutable);
    if (!isFile(execPath) || apps.has(execPath)) return;
    apps.set(execPath, {
      label: metadata.label,
      name: metadata.bundleExecutable,
      path: execPath,
      running: runningPaths.has(execPath),
      isSystem: isMacSystemAppBundle(appDir),
    });
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, bundles.length)) }, async () => {
      while (cursor < bundles.length) {
        const appDir = bundles[cursor];
        cursor += 1;
        try {
          await probeOne(appDir);
        } catch {
          // A single unreadable bundle must not abort the scan.
        }
      }
    }),
  );

  return sortInstalledApps([...apps.values()]);
}

/**
 * Finds `.app` bundles directly inside an application root, plus the ones nested
 * one level down in `Utilities` (where macOS keeps Terminal, Activity Monitor,
 * …). Deeper nesting is not part of the standard layout.
 */
function listMacAppBundles(root: string): string[] {
  const bundles: string[] = [];

  const collect = (dir: string): void => {
    for (const name of readDirectoryNames(dir)) {
      if (!name.toLowerCase().endsWith('.app')) continue;
      const appDir = path.join(dir, name);
      if (!isDirectory(appDir)) continue;
      bundles.push(appDir);
    }
  };

  collect(root);
  collect(path.join(root, 'Utilities'));
  return bundles;
}

// ---------------------------------------------------------------------------
// Linux: /proc + XDG `.desktop` discovery
// ---------------------------------------------------------------------------

const LINUX_PROC_ROOT = '/proc';
const LINUX_APPLICATION_ROOTS = ['/usr/share/applications', '/usr/local/share/applications'];

function linuxApplicationRoots(): string[] {
  return [
    ...LINUX_APPLICATION_ROOTS,
    path.join(os.homedir(), '.local/share/applications'),
  ];
}

/**
 * Lists running processes by walking `/proc/<pid>/exe`.
 *
 * The symlink target is the resolved executable path; processes that exit while
 * we scan (or that belong to another user) simply fail to read and are skipped.
 * Entries whose binary was replaced on disk report `" (deleted)"`, which is
 * stripped so the path still matches an installed app.
 */
function listLinuxProcesses(): RunningProcessInfo[] {
  const byPath = new Map<string, RunningProcessInfo>();

  for (const entry of readDirectoryNames(LINUX_PROC_ROOT)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid)) continue;

    let exePath: string;
    try {
      exePath = fs.readlinkSync(path.posix.join(LINUX_PROC_ROOT, entry, 'exe'));
    } catch {
      // EACCES/ENOENT/ESRCH: not something we can route, keep going.
      continue;
    }

    exePath = exePath.replace(/ \(deleted\)$/, '').trim();
    if (!exePath.startsWith('/') || byPath.has(exePath)) continue;

    const name = path.posix.basename(exePath);
    if (!name) continue;

    byPath.set(exePath, { name, path: exePath, pid });
  }

  return [...byPath.values()].sort(comparePosixProcesses);
}

async function scanLinuxInstalledApps(): Promise<InstalledAppInfo[]> {
  const runningPaths = new Set((await listRunningProcesses()).map((item) => item.path));
  const apps = new Map<string, InstalledAppInfo>();

  for (const dir of linuxApplicationRoots()) {
    for (const name of readDirectoryNames(dir)) {
      if (!name.toLowerCase().endsWith('.desktop')) continue;

      const content = readTextFile(path.join(dir, name));
      if (!content) continue;

      const entry = parseLinuxDesktopEntry(content);
      if (!entry) continue;
      // `Type` must be `Application`; headers, links (Type=Link) and in-app
      // menu stubs (Type=Directory) are not routable executables.
      if (entry.type.toLowerCase() !== 'application') continue;
      if (entry.noDisplay) continue;
      if (!entry.name || !entry.execRaw) continue;

      const execPath = resolveLinuxExecutablePath(entry.execRaw);
      if (!execPath || apps.has(execPath)) continue;

      apps.set(execPath, {
        label: entry.name,
        name: path.posix.basename(execPath),
        path: execPath,
        running: runningPaths.has(execPath),
        isSystem: isLinuxSystemPath(execPath),
      });
    }
  }

  return sortInstalledApps([...apps.values()]);
}

/**
 * Parses one XDG desktop entry.
 *
 * Only the `[Desktop Entry]` group is considered. `Exec=` is normalised into the
 * bare command token: field codes (`%u`, `%U`, `%f`, `%F`, `%i`, `%c`, `%k`, …)
 * are placeholders rather than arguments, and the executable itself may be
 * quoted when its path contains spaces.
 *
 * Returns `null` when the content is not a desktop entry at all (no
 * `[Desktop Entry]` group). Exported for tests.
 */
export function parseLinuxDesktopEntry(
  content: string,
): { name: string; execRaw: string; noDisplay: boolean; type: string } | null {
  const text = typeof content === 'string' ? content : '';
  const values = new Map<string, string>();
  let inDesktopEntry = false;
  let sawDesktopEntry = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      inDesktopEntry = line.toLowerCase() === '[desktop entry]';
      if (inDesktopEntry) sawDesktopEntry = true;
      continue;
    }

    if (!inDesktopEntry) continue;

    const separator = line.indexOf('=');
    if (separator <= 0) continue;

    const key = line.slice(0, separator).trim();
    // Localised keys (`Name[zh_CN]`) are intentionally ignored.
    if (!key || key.includes('[')) continue;

    // The first occurrence wins, mirroring the XDG lookup order.
    if (!values.has(key)) values.set(key, line.slice(separator + 1).trim());
  }

  if (!sawDesktopEntry) return null;

  return {
    name: values.get('Name') ?? '',
    execRaw: extractExecCommand(values.get('Exec') ?? ''),
    noDisplay: /^(true|1)$/i.test(values.get('NoDisplay') ?? ''),
    type: values.get('Type') ?? '',
  };
}

/**
 * Drops XDG field codes and unwraps `env` / `sh -c` launcher indirection.
 *
 * Tokenisation happens first so an argument that merely contains a `%` (e.g. a
 * URL with an encoded character) is not mistaken for a field code; only tokens
 * that consist of a single field code are removed, and `%%` is an escaped `%`.
 */
function extractExecCommand(execValue: string): string {
  const text = typeof execValue === 'string' ? execValue.trim() : '';
  if (!text) return '';

  let tokens = stripXdgFieldCodes(splitShellTokens(text));
  if (tokens.length === 0) return '';

  // `Exec=env BAMF_DESKTOP_FILE_HINT=... /usr/bin/app %U`
  for (let guard = 0; guard < 4; guard += 1) {
    const head = (tokens[0] || '').toLowerCase();
    if (head === 'env' || head.endsWith('/env')) {
      let index = 1;
      while (index < tokens.length) {
        const token = tokens[index];
        // `-u NAME` / `--unset NAME` consume the next token; other flags do not.
        if (token === '-u' || token === '--unset') {
          index += 2;
          continue;
        }
        if (token.startsWith('-')) {
          index += 1;
          continue;
        }
        // Drop `VAR=value` assignments in front of the real command.
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
          index += 1;
          continue;
        }
        break;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if ((head === 'sh' || head.endsWith('/sh') || head.endsWith('/bash') || head === 'bash') && tokens[1] === '-c') {
      // `Exec=sh -c "/opt/app --flag %U"` — parse the command string inside.
      const inner = tokens.slice(2).join(' ');
      tokens = stripXdgFieldCodes(splitShellTokens(inner));
      continue;
    }
    break;
  }

  return tokens[0] ?? '';
}

/** Removes standalone XDG `%` field codes and unescapes literal `%%`. */
function stripXdgFieldCodes(tokens: string[]): string[] {
  const cleaned: string[] = [];
  for (const token of tokens) {
    const unescaped = token.replace(/%%/g, '%');
    if (/^%[fFuUdDnNickvm]$/.test(unescaped)) continue;
    cleaned.push(unescaped);
  }
  return cleaned;
}

/**
 * Splits a shell-ish command line into tokens, honouring single/double quotes.
 * XDG `Exec=` values are not a full shell, but quoting rules (and the occasional
 * `sh -c "..."` wrapper) are common enough to need this.
 */
function splitShellTokens(input: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let quote: '"' | "'" | null = null;

  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null;
      else token += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (token) {
        tokens.push(token);
        token = '';
      }
      continue;
    }
    token += char;
  }
  if (token) tokens.push(token);
  return tokens;
}

/**
 * Resolves the executable for a desktop entry command: absolute/relative paths
 * are taken as-is when they exist, bare names are looked up on `$PATH`.
 */
function resolveLinuxExecutablePath(command: string): string | null {
  const token = command.trim();
  if (!token) return null;

  if (token.includes('/')) {
    const absolute = path.posix.isAbsolute(token) ? token : path.posix.resolve('/', token);
    return isExecutableFile(absolute) ? absolute : null;
  }

  for (const dir of linuxPathDirectories()) {
    const candidate = path.posix.join(dir, token);
    if (isExecutableFile(candidate)) return candidate;
  }

  return null;
}

function linuxPathDirectories(): string[] {
  const rawPath = process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  return rawPath.split(':').filter(Boolean);
}

function isLinuxSystemPath(execPath: string): boolean {
  return ['/usr/bin/', '/bin/', '/sbin/'].some((prefix) => execPath.startsWith(prefix));
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function runProcessQuery(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      POWERSHELL_EXE,
      [...POWERSHELL_ARGS, PROCESS_QUERY_SCRIPT],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: QUERY_TIMEOUT_MS,
        maxBuffer: QUERY_MAX_BUFFER,
      },
    );
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to enumerate running processes via PowerShell: ${describeExecError(error)}`,
      { cause: error },
    );
  }
}

/**
 * Parses the JSON emitted by {@link PROCESS_QUERY_SCRIPT}. `ConvertTo-Json` returns a
 * bare object when exactly one process matches and an array otherwise, so both
 * shapes are accepted. Exported for tests.
 */
export function parseProcessList(stdout: string | Buffer | null | undefined): RunningProcessInfo[] {
  const text = normalizeOutput(stdout);
  if (!text) {
    // No matching process at all: Get-Process exits quietly with empty stdout.
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Failed to parse PowerShell process list: response was not valid JSON');
  }

  const entries: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const byPath = new Map<string, RunningProcessInfo>();

  for (const entry of entries) {
    const info = toProcessInfo(entry);
    if (!info) continue;

    const key = info.path.toLowerCase();
    const existing = byPath.get(key);
    // Several processes can share one executable; prefer the windowed one so
    // the picker shows a recognisable title instead of a blank entry.
    if (!existing || (!existing.windowTitle && info.windowTitle)) {
      byPath.set(key, info);
    }
  }

  return [...byPath.values()].sort(compareProcesses);
}

function toProcessInfo(entry: unknown): RunningProcessInfo | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;

  const raw = entry as Record<string, unknown>;
  const exePath = asString(raw.path);
  if (!exePath) return null;

  const pid = asInteger(raw.pid);
  if (pid === null) return null;

  const name = asString(raw.name) || basename(exePath);
  const windowTitle = asString(raw.windowTitle);

  return windowTitle ? { name, path: exePath, windowTitle, pid } : { name, path: exePath, pid };
}

function compareProcesses(a: RunningProcessInfo, b: RunningProcessInfo): number {
  const aWindowed = a.windowTitle ? 0 : 1;
  const bWindowed = b.windowTitle ? 0 : 1;
  if (aWindowed !== bWindowed) return aWindowed - bWindowed;

  const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  if (byName !== 0) return byName;

  // Keep the order stable when two executables share a file name.
  return a.pid - b.pid;
}

/** Ordering used by the POSIX parsers: alphabetical by name, then pid. */
function comparePosixProcesses(a: RunningProcessInfo, b: RunningProcessInfo): number {
  const aName = a.name.toLowerCase();
  const bName = b.name.toLowerCase();
  if (aName !== bName) return aName < bName ? -1 : 1;
  return a.pid - b.pid;
}

/**
 * Running, non-system apps first, then the rest alphabetically. Shared by every
 * platform so the picker keeps one ordering.
 */
function sortInstalledApps(apps: InstalledAppInfo[]): InstalledAppInfo[] {
  return apps.sort((a, b) => {
    const rank = (x: InstalledAppInfo) => (x.isSystem ? 2 : x.running ? 0 : 1);
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    return a.label.toLowerCase().localeCompare(b.label.toLowerCase());
  });
}

function normalizeOutput(stdout: string | Buffer | null | undefined): string {
  if (!stdout) return '';
  const text = typeof stdout === 'string' ? stdout : stdout.toString('utf8');
  // Windows tools occasionally prefix redirected UTF-8 output with a BOM.
  return text.replace(/^\uFEFF/, '').trim();
}

function readTextFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function readDirectoryNames(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return false;
    // Windows has no exec bit; POSIX needs at least one of them set.
    return process.platform === 'win32' || (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Extracts `<key>…</key><string>value</string>` from an XML property list. */
function plistStringValue(plistXml: string, key: string): string {
  const pattern = new RegExp(
    `<key>\\s*${key}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`,
    'i',
  );
  const match = pattern.exec(plistXml);
  return match ? decodeXmlEntities(match[1]).trim() : '';
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function basename(filePath: string): string {
  const separator = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
  return separator >= 0 ? filePath.slice(separator + 1) : filePath;
}

function describeExecError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const stderr = (error as { stderr?: unknown }).stderr;
  const details = typeof stderr === 'string'
    ? stderr.trim()
    : Buffer.isBuffer(stderr)
      ? stderr.toString('utf8').trim()
      : '';

  return details ? `${error.message}: ${details}` : error.message;
}
