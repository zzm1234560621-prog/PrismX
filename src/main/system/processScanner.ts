import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { InstalledAppInfo, RunningProcessInfo } from '../../shared/types';

const execFileAsync = promisify(execFile);

const POWERSHELL_EXE = 'powershell.exe';
const POWERSHELL_ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

/** Upper bound for the PowerShell round-trip; enumerating processes is fast. */
const QUERY_TIMEOUT_MS = 20_000;

/** `Get-Process` on a busy machine can produce a few MB of JSON. */
const QUERY_MAX_BUFFER = 32 * 1024 * 1024;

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
  const stdout = await runProcessQuery();
  return parseProcessList(stdout);
}

const INSTALLED_APPS_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$apps = @{}
function Add-App($label, $exePath, $running, $title) {
  if ([string]::IsNullOrWhiteSpace($exePath)) { return }
  $clean = $exePath.Trim().Trim('"')
  if ($clean -match '^([^,]+\\.exe)') { $clean = $Matches[1].Trim('"') }
  if (-not $clean.ToLower().EndsWith('.exe')) { return }
  if (-not (Test-Path -LiteralPath $clean -PathType Leaf)) { return }
  $fileName = [System.IO.Path]::GetFileName($clean)
  if ($fileName -match '^(unins|uninstall|setup|update|updater|crash|elevate|installer)') { return }
  $key = $clean.ToLower()
  $isSys = ($key.StartsWith('c:\\windows\\'))
  if (-not $apps.ContainsKey($key)) {
    $fallbackLabel = [System.IO.Path]::GetFileNameWithoutExtension($clean)
    $apps[$key] = [pscustomobject]@{
      label = if ($label) { $label.Trim() } else { $fallbackLabel }
      name = $fileName
      path = $clean
      running = [bool]$running
      windowTitle = if ($title) { $title.Trim() } else { '' }
      isSystem = $isSys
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
  Add-App $null $_.Path $true $_.MainWindowTitle
}
@($apps.Values) | ConvertTo-Json -Compress
`;

export async function scanInstalledApps(): Promise<InstalledAppInfo[]> {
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
    });
  }

  return result.sort((a, b) => {
    const rank = (x: InstalledAppInfo) => (x.isSystem ? 2 : x.running ? 0 : 1);
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    return a.label.toLowerCase().localeCompare(b.label.toLowerCase());
  });
}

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
  const path = asString(raw.path);
  if (!path) return null;

  const pid = asInteger(raw.pid);
  if (pid === null) return null;

  const name = asString(raw.name) || basename(path);
  const windowTitle = asString(raw.windowTitle);

  return windowTitle ? { name, path, windowTitle, pid } : { name, path, pid };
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

function normalizeOutput(stdout: string | Buffer | null | undefined): string {
  if (!stdout) return '';
  const text = typeof stdout === 'string' ? stdout : stdout.toString('utf8');
  // Windows tools occasionally prefix redirected UTF-8 output with a BOM.
  return text.replace(/^\uFEFF/, '').trim();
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
