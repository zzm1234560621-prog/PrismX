import { execFile } from 'node:child_process';
import type { SystemProxyStatus } from '../../shared/types';

const INTERNET_SETTINGS_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

interface SavedProxyState {
  enabled: boolean;
  server: string;
}

let savedProxy: SavedProxyState | null = null;

function runPowerShell(script: string, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error((stderr && stderr.trim()) || error.message));
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
  });
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function readWindowsProxy(): Promise<{ enabled: boolean; server: string }> {
  if (process.platform !== 'win32') {
    return { enabled: false, server: '' };
  }
  const script = [
    `$p = Get-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -ErrorAction SilentlyContinue`,
    '$en = if ($p -and $p.ProxyEnable -eq 1) { $true } else { $false }',
    '$srv = if ($p -and $p.ProxyServer) { [string]$p.ProxyServer } else { "" }',
    '[PSCustomObject]@{ enabled = $en; server = $srv } | ConvertTo-Json -Compress',
  ].join('; ');

  try {
    const out = (await runPowerShell(script)).trim();
    if (!out) return { enabled: false, server: '' };
    const parsed = JSON.parse(out) as { enabled?: unknown; server?: unknown };
    return {
      enabled: Boolean(parsed.enabled),
      server: typeof parsed.server === 'string' ? parsed.server : '',
    };
  } catch {
    return { enabled: false, server: '' };
  }
}

async function writeWindowsProxy(enabled: boolean, server?: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const setServerLine =
    typeof server === 'string'
      ? `Set-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'ProxyServer' -Value ${psSingleQuote(server)} -ErrorAction SilentlyContinue`
      : '';
  const notifyCode =
    'Add-Type -Namespace WinInet -Name Native -MemberDefinition \'[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);\' -ErrorAction SilentlyContinue; ' +
    '[WinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; ' +
    '[WinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null';

  const script = [
    `$val = ${enabled ? 1 : 0}`,
    `Set-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'ProxyEnable' -Value $val -Type DWord -ErrorAction Stop`,
    setServerLine,
    notifyCode,
  ]
    .filter(Boolean)
    .join('; ');

  await runPowerShell(script);
}

/** Read current Windows Internet Settings system proxy state. */
export async function getSystemProxyStatus(): Promise<SystemProxyStatus> {
  const current = await readWindowsProxy();
  return {
    enabled: current.enabled,
    server: current.server,
    disabledByApp: savedProxy !== null && !current.enabled,
  };
}

/** Temporarily disable Windows system proxy so per-app TUN routing is not bypassed. */
export async function disableSystemProxy(): Promise<SystemProxyStatus> {
  const current = await readWindowsProxy();
  if (!current.enabled) {
    return {
      enabled: false,
      server: current.server,
      disabledByApp: savedProxy !== null,
    };
  }

  savedProxy = { enabled: true, server: current.server };
  try {
    await writeWindowsProxy(false);
  } catch {
    // Keep saved state cleared if disabling failed
    savedProxy = null;
  }
  return getSystemProxyStatus();
}

/** Restore the Windows system proxy that was previously disabled by this app. */
export async function restoreSystemProxy(): Promise<SystemProxyStatus> {
  if (!savedProxy) {
    return getSystemProxyStatus();
  }
  const previous = savedProxy;
  savedProxy = null;
  try {
    await writeWindowsProxy(previous.enabled, previous.server);
  } catch {
    // Best effort only during shutdown / manual restore
  }
  return getSystemProxyStatus();
}
