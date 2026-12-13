import { execFile } from 'node:child_process';
import fs from 'node:fs';

import type { EnvProxyEntry, SystemProxyStatus } from '../../shared/types';

const INTERNET_SETTINGS_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const INTERNET_SETTINGS_REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** networksetup lives in /usr/sbin, which is not always on the PATH of a bundled app. */
const MAC_NETWORKSETUP = '/usr/sbin/networksetup';
const GSETTINGS_PROXY_SCHEMA = 'org.gnome.system.proxy';

interface SavedProxyState {
  enabled: boolean;
  server: string;
  /** PAC script URL that was configured before we disabled the system proxy. */
  autoConfigUrl?: string;
}

let savedProxy: SavedProxyState | null = null;

// ---------------------------------------------------------------------------
// Command helpers
// ---------------------------------------------------------------------------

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

/** Run a POSIX helper (networksetup / gsettings) and resolve with its stdout. */
function runCommand(file: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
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

interface RegValue {
  type: string;
  data: string;
}

/**
 * Run a native `reg.exe query` (cheap compared to spawning powershell.exe) and
 * resolve with its stdout. Rejects with the child-process error so callers can
 * distinguish a missing key (numeric exit code) from a spawn failure.
 */
function runRegQuery(keyPath: string, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'reg.exe',
      ['query', keyPath],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const failure = new Error((stderr && stderr.trim()) || error.message) as Error & {
            code?: string | number;
          };
          failure.code = (error as NodeJS.ErrnoException & { code?: string | number }).code;
          reject(failure);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
  });
}

/**
 * Parse `reg.exe query <key>` output. Each value line looks like:
 *
 *     ProxyServer    REG_SZ    http=127.0.0.1:10808
 *
 * Names are matched case-insensitively (registry semantics); the returned map
 * is keyed by lower-cased value name.
 */
function parseRegQueryOutput(output: string): Map<string, RegValue> {
  const values = new Map<string, RegValue>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = rawLine.match(/^\s+(.+?)\s+(REG_[A-Z_]+)(?:\s+(.*))?$/);
    if (!match) continue;
    const name = match[1].trim();
    if (!name) continue;
    values.set(name.toLowerCase(), {
      type: match[2].toUpperCase(),
      data: match[3] ?? '',
    });
  }
  return values;
}

/** Read all values of a key; an absent key yields an empty map, spawn failures throw. */
async function queryRegValues(keyPath: string): Promise<Map<string, RegValue>> {
  try {
    return parseRegQueryOutput(await runRegQuery(keyPath));
  } catch (error) {
    // reg.exe exits with code 1 when the key (or value) does not exist.
    if (typeof (error as { code?: unknown }).code === 'number') return new Map();
    throw error;
  }
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'AGY_PROXY_URL',
] as const;

const REG_PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'AGY_PROXY_URL'] as const;

/** Collect active proxy environment variables, deduplicating case variants with identical values. */
export function collectProcessEnvProxies(
  env: Record<string, string | undefined>,
): EnvProxyEntry[] {
  const entries: EnvProxyEntry[] = [];
  const seen = new Set<string>();

  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (!value) continue;

    const dedupeKey = `${key.toUpperCase()}=${value}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ name: key, value, scope: 'process' });
  }

  return entries;
}

interface RegEnvScope {
  scope: 'machine' | 'user';
  key: string;
}

const REG_ENV_SCOPES: readonly RegEnvScope[] = [
  { scope: 'machine', key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' },
  { scope: 'user', key: 'HKCU\\Environment' },
];

/** Read the machine/user proxy env vars through the native `reg.exe`. */
async function readRegistryEnvProxiesViaReg(): Promise<EnvProxyEntry[]> {
  const perScope = await Promise.all(
    REG_ENV_SCOPES.map(async ({ scope, key }) => {
      const values = await queryRegValues(key);
      const entries: EnvProxyEntry[] = [];
      for (const name of REG_PROXY_ENV_KEYS) {
        const value = values.get(name.toLowerCase())?.data.trim() ?? '';
        if (value) entries.push({ name, value, scope });
      }
      return entries;
    }),
  );

  const entries: EnvProxyEntry[] = [];
  for (const scopeEntries of perScope) entries.push(...scopeEntries);
  return entries;
}

/** Fallback used only when `reg.exe` itself fails to run. */
async function readRegistryEnvProxiesViaPowerShell(): Promise<EnvProxyEntry[]> {
  const keysLiteral = REG_PROXY_ENV_KEYS.map(psSingleQuote).join(',');
  const script = [
    '$out = @()',
    '$scopes = @(@{ scope = "machine"; path = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" }, @{ scope = "user"; path = "HKCU:\\Environment" })',
    'foreach ($s in $scopes) {',
    '  $props = Get-ItemProperty -Path $s.path -ErrorAction SilentlyContinue',
    '  if (-not $props) { continue }',
    `  foreach ($k in @(${keysLiteral})) {`,
    '    $prop = $props.PSObject.Properties | Where-Object { $_.Name -ieq $k } | Select-Object -First 1',
    '    if ($prop -and $prop.Value) {',
    '      $val = [string]$prop.Value',
    '      if ($val.Trim().Length -gt 0) { $out += [PSCustomObject]@{ name = $k; value = $val.Trim(); scope = $s.scope } }',
    '    }',
    '  }',
    '}',
    'if ($out.Count -gt 0) { ConvertTo-Json -InputObject @($out) -Compress } else { "[]" }',
  ].join('; ');

  const registryEntries: EnvProxyEntry[] = [];
  try {
    const raw = (await runPowerShell(script)).trim();
    if (raw && raw !== '[]') {
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as { name?: unknown; value?: unknown; scope?: unknown };
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        const value = typeof rec.value === 'string' ? rec.value.trim() : '';
        const scope = rec.scope === 'machine' || rec.scope === 'user' ? rec.scope : null;
        if (name && value && scope) {
          registryEntries.push({ name, value, scope });
        }
      }
    }
  } catch {
    // Ignore registry read failure and fall back to process env vars.
  }

  return registryEntries;
}

async function readWindowsEnvProxies(): Promise<EnvProxyEntry[]> {
  const processEntries = collectProcessEnvProxies(process.env);
  if (process.platform !== 'win32') return processEntries;

  let registryEntries: EnvProxyEntry[];
  try {
    registryEntries = await readRegistryEnvProxiesViaReg();
  } catch {
    // `reg.exe` is missing or failed unexpectedly: fall back to the PowerShell read.
    registryEntries = await readRegistryEnvProxiesViaPowerShell();
  }

  // Merge in priority order: machine > user > process, deduplicating on (upperName, value).
  const ordered: EnvProxyEntry[] = [];
  const seen = new Set<string>();
  const sorted = [
    ...registryEntries.filter((e) => e.scope === 'machine'),
    ...registryEntries.filter((e) => e.scope === 'user'),
    ...processEntries,
  ];
  for (const entry of sorted) {
    const key = `${entry.name.toUpperCase()}=${entry.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(entry);
  }
  return ordered;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// ---------------------------------------------------------------------------
// Windows — Registry + WinINet notification (unchanged behaviour)
// ---------------------------------------------------------------------------

function readProxyStateFromRegValues(values: Map<string, RegValue>): {
  enabled: boolean;
  server: string;
  autoConfigUrl: string;
} {
  const proxyEnable = values.get('proxyenable')?.data.trim() ?? '';
  const numeric = proxyEnable ? Number(proxyEnable) : Number.NaN;
  return {
    enabled: Number.isFinite(numeric) && numeric === 1,
    server: values.get('proxyserver')?.data.trim() ?? '',
    autoConfigUrl: values.get('autoconfigurl')?.data.trim() ?? '',
  };
}

async function readWindowsProxyViaPowerShell(): Promise<{
  enabled: boolean;
  server: string;
  autoConfigUrl: string;
}> {
  const script = [
    `$p = Get-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -ErrorAction SilentlyContinue`,
    '$en = if ($p -and $p.ProxyEnable -eq 1) { $true } else { $false }',
    '$srv = if ($p -and $p.ProxyServer) { [string]$p.ProxyServer } else { "" }',
    '$pac = if ($p -and $p.AutoConfigURL) { [string]$p.AutoConfigURL } else { "" }',
    '[PSCustomObject]@{ enabled = $en; server = $srv; pac = $pac } | ConvertTo-Json -Compress',
  ].join('; ');

  try {
    const out = (await runPowerShell(script)).trim();
    if (!out) return { enabled: false, server: '', autoConfigUrl: '' };
    const parsed = JSON.parse(out) as { enabled?: unknown; server?: unknown; pac?: unknown };
    return {
      enabled: Boolean(parsed.enabled),
      server: typeof parsed.server === 'string' ? parsed.server : '',
      autoConfigUrl: typeof parsed.pac === 'string' ? parsed.pac : '',
    };
  } catch {
    return { enabled: false, server: '', autoConfigUrl: '' };
  }
}

async function readWindowsProxy(): Promise<{ enabled: boolean; server: string; autoConfigUrl: string }> {
  if (process.platform !== 'win32') {
    return { enabled: false, server: '', autoConfigUrl: '' };
  }
  try {
    // Polling response path: one cheap `reg.exe query` instead of a powershell.exe spawn.
    return readProxyStateFromRegValues(await queryRegValues(INTERNET_SETTINGS_REG_PATH));
  } catch {
    // `reg.exe` is missing or failed unexpectedly: fall back to PowerShell.
    return readWindowsProxyViaPowerShell();
  }
}

async function writeWindowsProxy(
  enabled: boolean,
  server?: string,
  pac?: { autoConfigUrl?: string; remove?: boolean },
): Promise<void> {
  if (process.platform !== 'win32') return;
  const setServerLine =
    typeof server === 'string'
      ? `Set-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'ProxyServer' -Value ${psSingleQuote(server)} -ErrorAction SilentlyContinue`
      : '';
  const pacLine = pac?.remove
    ? `Remove-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'AutoConfigURL' -ErrorAction SilentlyContinue`
    : typeof pac?.autoConfigUrl === 'string' && pac.autoConfigUrl
      ? `Set-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'AutoConfigURL' -Value ${psSingleQuote(pac.autoConfigUrl)} -ErrorAction SilentlyContinue`
      : '';
  const notifyCode =
    'Add-Type -Namespace WinInet -Name Native -MemberDefinition \'[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);\' -ErrorAction SilentlyContinue; ' +
    '[WinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; ' +
    '[WinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null';

  const script = [
    `$val = ${enabled ? 1 : 0}`,
    `Set-ItemProperty -Path ${psSingleQuote(INTERNET_SETTINGS_KEY)} -Name 'ProxyEnable' -Value $val -Type DWord -ErrorAction Stop`,
    setServerLine,
    pacLine,
    notifyCode,
  ]
    .filter(Boolean)
    .join('; ');

  await runPowerShell(script);
}

// ---------------------------------------------------------------------------
// macOS — networksetup per-service proxy state
// ---------------------------------------------------------------------------

type MacProxyKind = 'web' | 'secureWeb' | 'socks';

interface MacProxyKindSpec {
  kind: MacProxyKind;
  /** `networksetup` flag that reports the state of this proxy type. */
  readFlag: string;
  /** `networksetup` flag that toggles the state of this proxy type. */
  stateFlag: string;
}

const MAC_PROXY_KINDS: readonly MacProxyKindSpec[] = [
  { kind: 'web', readFlag: '-getwebproxy', stateFlag: '-setwebproxystate' },
  { kind: 'secureWeb', readFlag: '-getsecurewebproxy', stateFlag: '-setsecurewebproxystate' },
  { kind: 'socks', readFlag: '-getsocksfirewallproxy', stateFlag: '-setsocksfirewallproxystate' },
];

interface MacProxyReading {
  enabled: boolean;
  server: string;
  port: number;
}

interface MacProxySnapshotEntry extends MacProxyReading {
  service: string;
  spec: MacProxyKindSpec;
}

interface SavedMacServiceState {
  service: string;
  kinds: MacProxyKind[];
}

interface SavedMacState {
  services: SavedMacServiceState[];
}

let savedMacState: SavedMacState | null = null;

function networksetupCommand(): string {
  try {
    return fs.existsSync(MAC_NETWORKSETUP) ? MAC_NETWORKSETUP : 'networksetup';
  } catch {
    return 'networksetup';
  }
}

/**
 * Parse `networksetup -get*proxy <service>` output, which looks like:
 *
 *   Enabled: Yes
 *   Server: 127.0.0.1
 *   Port: 7890
 *   Authenticated Proxy Enabled: 0
 */
function parseMacProxyOutput(output: string): MacProxyReading {
  let enabled = false;
  let server = '';
  let port = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === 'enabled') {
      enabled = /^yes$/i.test(value);
    } else if (key === 'server') {
      server = value;
    } else if (key === 'port') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    }
  }

  return { enabled, server, port };
}

async function readMacProxyEntry(service: string, spec: MacProxyKindSpec): Promise<MacProxyReading> {
  const output = await runCommand(networksetupCommand(), [spec.readFlag, service], 8000);
  return parseMacProxyOutput(output);
}

/** Network services that are not disabled; disabled ones are prefixed with `*`. */
async function listMacNetworkServices(): Promise<string[]> {
  const output = await runCommand(networksetupCommand(), ['-listallnetworkservices'], 8000);
  const services: string[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // The first line is the "An asterisk (*) denotes ..." note.
    if (/^an asterisk/i.test(line)) continue;
    // A leading `*` marks a disabled service: never touch those.
    if (line.startsWith('*')) continue;
    if (!services.includes(line)) services.push(line);
  }

  return services;
}

/** `null` means networksetup itself is unavailable (treated as "no system proxy"). */
async function readMacProxySnapshot(): Promise<MacProxySnapshotEntry[] | null> {
  let services: string[];
  try {
    services = await listMacNetworkServices();
  } catch {
    return null;
  }
  if (services.length === 0) return [];

  const entries: MacProxySnapshotEntry[] = [];
  await Promise.all(
    services.flatMap((service) =>
      MAC_PROXY_KINDS.map(async (spec) => {
        try {
          const reading = await readMacProxyEntry(service, spec);
          entries.push({ service, spec, ...reading });
        } catch {
          // One unreadable service must not abort the whole scan.
        }
      }),
    ),
  );

  return entries;
}

function macServerLabel(entries: MacProxySnapshotEntry[]): string {
  const withServer = entries.filter((entry) => entry.enabled && entry.server);
  const preferred =
    withServer.find((entry) => entry.spec.kind === 'web') ??
    withServer.find((entry) => entry.spec.kind === 'secureWeb') ??
    withServer.find((entry) => entry.spec.kind === 'socks') ??
    withServer[0];
  if (!preferred) return '';
  return preferred.port > 0 ? `${preferred.server}:${preferred.port}` : preferred.server;
}

async function getMacSystemProxyStatus(): Promise<SystemProxyStatus> {
  const envProxies = collectProcessEnvProxies(process.env);
  const snapshot = await readMacProxySnapshot();
  if (snapshot === null) {
    return {
      enabled: false,
      server: '',
      disabledByApp: savedMacState !== null,
      envProxies,
    };
  }
  const enabled = snapshot.some((entry) => entry.enabled);
  return {
    enabled,
    server: macServerLabel(snapshot),
    disabledByApp: savedMacState !== null && !enabled,
    envProxies,
  };
}

async function disableMacSystemProxy(permanent = false): Promise<SystemProxyStatus> {
  if (permanent) {
    savedMacState = null;
  }
  const snapshot = await readMacProxySnapshot();
  if (snapshot === null || snapshot.length === 0) return getMacSystemProxyStatus();

  const enabledEntries = snapshot.filter((entry) => entry.enabled);
  if (enabledEntries.length === 0) return getMacSystemProxyStatus();

  if (!permanent) {
    // Remember exactly which (service, proxy kind) pairs this app is about to switch off.
    const byService = new Map<string, MacProxyKind[]>();
    for (const entry of enabledEntries) {
      const kinds = byService.get(entry.service) ?? [];
      if (!kinds.includes(entry.spec.kind)) kinds.push(entry.spec.kind);
      byService.set(entry.service, kinds);
    }
    savedMacState = {
      services: [...byService.entries()].map(([service, kinds]) => ({ service, kinds })),
    };
  }

  try {
    for (const entry of enabledEntries) {
      await runCommand(networksetupCommand(), [entry.spec.stateFlag, entry.service, 'off'], 8000);
    }
  } catch {
    // Keep saved state cleared if disabling failed.
    savedMacState = null;
  }

  return getMacSystemProxyStatus();
}

async function restoreMacSystemProxy(): Promise<SystemProxyStatus> {
  const previous = savedMacState;
  if (!previous) return getMacSystemProxyStatus();
  savedMacState = null;

  try {
    for (const entry of previous.services) {
      for (const kind of entry.kinds) {
        const spec = MAC_PROXY_KINDS.find((candidate) => candidate.kind === kind);
        if (!spec) continue;
        await runCommand(networksetupCommand(), [spec.stateFlag, entry.service, 'on'], 8000);
      }
    }
  } catch {
    // Best effort only during shutdown / manual restore.
  }

  return getMacSystemProxyStatus();
}

// ---------------------------------------------------------------------------
// Linux — GNOME `gsettings org.gnome.system.proxy mode`
// ---------------------------------------------------------------------------

interface SavedLinuxState {
  mode: string;
}

let savedLinuxState: SavedLinuxState | null = null;

/** `gsettings get` returns GVariant text, e.g. `'manual'` or `8080`. */
function unquoteSettingsValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/\\'/g, "'");
  }
  return trimmed;
}

/** `null` means gsettings (or the proxy schema) is unavailable. */
async function readLinuxProxyMode(): Promise<string | null> {
  try {
    const output = await runCommand('gsettings', ['get', GSETTINGS_PROXY_SCHEMA, 'mode'], 5000);
    const mode = unquoteSettingsValue(output);
    return mode || null;
  } catch {
    return null;
  }
}

async function readLinuxProxyServer(): Promise<string> {
  for (const schema of ['org.gnome.system.proxy.http', 'org.gnome.system.proxy.socks']) {
    try {
      const host = unquoteSettingsValue(await runCommand('gsettings', ['get', schema, 'host'], 5000));
      if (!host) continue;
      const port = Number.parseInt(
        unquoteSettingsValue(await runCommand('gsettings', ['get', schema, 'port'], 5000)),
        10,
      );
      if (Number.isFinite(port) && port > 0) return `${host}:${port}`;
      return host;
    } catch {
      // Try the next schema.
    }
  }
  return '';
}

async function getLinuxSystemProxyStatus(): Promise<SystemProxyStatus> {
  const envProxies = collectProcessEnvProxies(process.env);
  const mode = await readLinuxProxyMode();
  if (mode === null) {
    return {
      enabled: false,
      server: '',
      disabledByApp: savedLinuxState !== null,
      envProxies,
    };
  }
  const enabled = mode === 'manual' || mode === 'auto';
  return {
    enabled,
    server: enabled ? await readLinuxProxyServer() : '',
    disabledByApp: savedLinuxState !== null && !enabled,
    envProxies,
  };
}

async function disableLinuxSystemProxy(permanent = false): Promise<SystemProxyStatus> {
  if (permanent) {
    savedLinuxState = null;
  }
  const mode = await readLinuxProxyMode();
  if (mode === null) return getLinuxSystemProxyStatus();
  if (mode !== 'manual' && mode !== 'auto') return getLinuxSystemProxyStatus();

  if (!permanent) {
    savedLinuxState = { mode };
  }
  try {
    await runCommand('gsettings', ['set', GSETTINGS_PROXY_SCHEMA, 'mode', 'none'], 8000);
  } catch {
    // Keep saved state cleared if disabling failed.
    savedLinuxState = null;
  }

  return getLinuxSystemProxyStatus();
}

async function restoreLinuxSystemProxy(): Promise<SystemProxyStatus> {
  const previous = savedLinuxState;
  if (!previous) return getLinuxSystemProxyStatus();
  savedLinuxState = null;

  try {
    await runCommand('gsettings', ['set', GSETTINGS_PROXY_SCHEMA, 'mode', previous.mode], 8000);
  } catch {
    // Best effort only during shutdown / manual restore.
  }

  return getLinuxSystemProxyStatus();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Read the current system proxy state (Windows Registry, macOS networksetup, GNOME gsettings). */
export async function getSystemProxyStatus(): Promise<SystemProxyStatus> {
  if (process.platform === 'darwin') return getMacSystemProxyStatus();
  if (process.platform === 'linux') return getLinuxSystemProxyStatus();

  const [current, envProxies] = await Promise.all([
    readWindowsProxy(),
    readWindowsEnvProxies(),
  ]);
  return {
    enabled: current.enabled || Boolean(current.autoConfigUrl),
    server: current.server || current.autoConfigUrl,
    disabledByApp: savedProxy !== null && !current.enabled && !current.autoConfigUrl,
    envProxies,
  };
}

/**
 * Disable the OS system proxy so per-app TUN routing is not bypassed.
 * By default this saves the previous state for automatic restoration when TUN
 * stops or PrismX exits; pass `{ permanent: true }` to turn it off without
 * restoring it later (also discards any previously saved restore snapshot).
 */
export async function disableSystemProxy(options?: { permanent?: boolean }): Promise<SystemProxyStatus> {
  const permanent = Boolean(options?.permanent);
  if (process.platform === 'darwin') return disableMacSystemProxy(permanent);
  if (process.platform === 'linux') return disableLinuxSystemProxy(permanent);

  if (permanent) {
    savedProxy = null;
  }

  const current = await readWindowsProxy();
  if (!current.enabled && !current.autoConfigUrl) {
    return {
      enabled: false,
      server: current.server,
      disabledByApp: savedProxy !== null,
      envProxies: await readWindowsEnvProxies(),
    };
  }

  if (!permanent) {
    savedProxy = {
      enabled: current.enabled,
      server: current.server,
      ...(current.autoConfigUrl ? { autoConfigUrl: current.autoConfigUrl } : {}),
    };
  }
  try {
    // PAC scripts (`AutoConfigURL`) also bypass TUN routing, so they must be
    // suspended together with the fixed WinINet proxy setting.
    await writeWindowsProxy(false, undefined, { remove: Boolean(current.autoConfigUrl) });
  } catch {
    // Keep saved state cleared if disabling failed
    savedProxy = null;
  }
  return getSystemProxyStatus();
}

/** Restore only the system proxy state that this app disabled earlier. */
export async function restoreSystemProxy(): Promise<SystemProxyStatus> {
  if (process.platform === 'darwin') return restoreMacSystemProxy();
  if (process.platform === 'linux') return restoreLinuxSystemProxy();

  if (!savedProxy) {
    return getSystemProxyStatus();
  }
  const previous = savedProxy;
  savedProxy = null;
  try {
    await writeWindowsProxy(previous.enabled, previous.server, {
      ...(previous.autoConfigUrl ? { autoConfigUrl: previous.autoConfigUrl } : {}),
    });
  } catch {
    // Best effort only during shutdown / manual restore
  }
  return getSystemProxyStatus();
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Extract deduplicated local loopback proxy ports (`1024..65535`, capped at 4)
 * from URLs, `host:port` pairs, or Windows multi-scheme `http=...;https=...` strings.
 */
export function extractLoopbackProxyPorts(
  values: Array<string | undefined | null>,
  excludePorts?: Iterable<number>,
): number[] {
  const excluded = new Set<number>();
  if (excludePorts) {
    for (const p of excludePorts) {
      if (Number.isInteger(p)) excluded.add(p);
    }
  }

  const found: number[] = [];
  const seen = new Set<number>();

  for (const rawValue of values) {
    if (typeof rawValue !== 'string') continue;
    for (const segment of rawValue.split(/[;,\s]+/)) {
      let token = segment.trim();
      if (!token) continue;
      // Strip optional scheme= prefix used by WinINet ProxyServer (e.g. "http=127.0.0.1:10808")
      if (/^[a-zA-Z0-9_-]+=/.test(token)) {
        token = token.slice(token.indexOf('=') + 1).trim();
      }
      if (!token) continue;

      let host = '';
      let portStr = '';
      try {
        const candidate = token.includes('://') ? token : `http://${token}`;
        const parsed = new URL(candidate);
        host = parsed.hostname.toLowerCase();
        portStr = parsed.port;
      } catch {
        const match = token.match(/^(\[::1\]|127\.0\.0\.1|localhost|::1):(\d{1,5})(?:\/.*)?$/i);
        if (!match) continue;
        host = match[1].toLowerCase();
        portStr = match[2];
      }

      if (!LOOPBACK_HOSTS.has(host) || !portStr) continue;
      const port = Number.parseInt(portStr, 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
      if (excluded.has(port) || seen.has(port)) continue;
      seen.add(port);
      found.push(port);
      if (found.length >= 4) return found;
    }
  }

  return found;
}

/**
 * Clear conflicting proxy environment variables across the current process and,
 * on Windows, User (`HKCU`) and Machine (`HKLM`, elevating via UAC only if needed) scopes.
 */
export async function clearProxyEnvVars(): Promise<SystemProxyStatus> {
  for (const key of PROXY_ENV_KEYS) {
    delete process.env[key];
  }

  if (process.platform === 'win32') {
    const keysLiteral = REG_PROXY_ENV_KEYS.map(psSingleQuote).join(',');
    await runPowerShell(
      `foreach ($k in @(${keysLiteral})) { if ([Environment]::GetEnvironmentVariable($k, 'User')) { [Environment]::SetEnvironmentVariable($k, $null, 'User') } }`,
    );

    const remaining = await readWindowsEnvProxies();
    const machineKeys = [...new Set(remaining.filter((e) => e.scope === 'machine').map((e) => e.name))];
    if (machineKeys.length > 0) {
      const mLiteral = machineKeys.map(psSingleQuote).join(',');
      const inner = `foreach ($k in @(${mLiteral})) { [Environment]::SetEnvironmentVariable($k, $null, 'Machine') }`;
      const encoded = Buffer.from(inner, 'utf16le').toString('base64');
      await runPowerShell(
        `Start-Process powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}' -Verb RunAs -Wait -WindowStyle Hidden`,
        60000,
      );
    }
  }

  return getSystemProxyStatus();
}
