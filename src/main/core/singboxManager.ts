import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  buildSingboxMemoryEnv,
  resolveRuntimePerformanceProfile,
  type RuntimePerformanceProfile,
} from '../../shared/performanceProfile';
import type {
  AppRouteRule,
  ClashApiEndpoint,
  CoreStatus,
  LogEntry,
  ProxyNode,
  TunSettings,
  VirtualAdapterInfo,
} from '../../shared/types';
import {
  TUN_DNS_ADDRESS,
  buildBrowserConfig,
  buildTunConfig,
  computeCountryAutoPorts,
  stringifySingboxConfig,
  validateOutboundNodeForSingbox,
  type CnRuleSetPaths,
  type SingboxConfig,
} from './configBuilder';
import { ClashApiClient, inspectTunBlindWindowConnections } from './clashApiClient';

/**
 * sing-box process supervisor.
 *
 * Two independent cores are managed:
 *  - "browser core": one `mixed` inbound per node, used by the per-tab Electron proxies.
 *  - "TUN core": either a directly spawned sing-box (when the app already runs as admin)
 *    or an elevated helper process launched through `scripts/tun-helper.cjs` via UAC.
 *
 * Every config is validated with `sing-box check -c <file>` before it is started.
 */

const MAX_LOG_ENTRIES = 500;
const BROWSER_CONFIG_NAME = 'browser-config.json';
const TUN_CONFIG_NAME = 'tun-config.json';
const TUN_SESSION_NAME = 'tun-session.json';
const TUN_STATUS_NAME = 'tun-status.json';
const TUN_LOG_NAME = 'tun-core.log';
const TUN_LAUNCHER_PS1_NAME = 'tun-launch.ps1';
const TUN_LAUNCHER_BAT_NAME = 'tun-launch.bat';
const TUN_LAUNCHER_SH_NAME = 'tun-launch.sh';

/** sing-box ships as `sing-box.exe` on Windows and as a bare binary on macOS / Linux. */
const SINGBOX_BIN_NAME = process.platform === 'win32' ? 'sing-box.exe' : 'sing-box';

const DEFAULT_TUN_START_TIMEOUT_MS = 15000;
const BROWSER_START_TIMEOUT_MS = 15000;
const CONFIG_CHECK_TIMEOUT_MS = 20000;

export interface SingboxManagerOptions {
  /** Called for every log entry (also appended to the internal ring buffer). */
  onLog?: (entry: LogEntry) => void;
  /** Called whenever the aggregated core status changes. */
  onStatusChange?: (status: CoreStatus) => void;
  /** Override the sing-box binary (tests / portable installs). */
  singboxPath?: string;
  /** Override the writable data directory. */
  userDataDir?: string;
  /** Override the directory containing `tun-helper.cjs`. */
  scriptsDir?: string;
  /** Override the directory containing offline sing-box `.srs` rule-sets. */
  rulesetsDir?: string;
  /** Live performance profile provider for Go GC / memory limits. */
  getPerformanceProfile?: () => RuntimePerformanceProfile;
  /** How long to wait for the elevated TUN helper to publish its status file. */
  tunStartTimeoutMs?: number;
}

interface ElectronAppLike {
  isPackaged?: boolean;
  getPath?: (name: string) => string;
  getAppPath?: () => string;
}

interface TunStatusFilePayload {
  port?: number;
  pid?: number;
  error?: string;
}

type TunMode = 'none' | 'direct' | 'helper';

interface TunHelperAuth {
  port: number;
  token: string;
}

/**
 * Executables of other proxy clients whose loopback ports we must never adopt.
 *
 * `sing-box.exe` is deliberately absent: that is our own browser/TUN core, and
 * there is always one running while a TUN session is up.
 */
const RIVAL_PROXY_CLIENT_EXES: readonly string[] = [
  'v2rayn.exe',
  'v2ray.exe',
  'xray.exe',
  'clash.exe',
  'clash-meta.exe',
  'clash-verge.exe',
  'mihomo.exe',
  'nekoray.exe',
  'nekobox.exe',
  'hysteria.exe',
  'hysteria2.exe',
  'winsw.exe', // v2rayN's WinTUN helper on some builds
];

/**
 * Pure parser over `tasklist /fo csv /nh` output: returns ALL rival proxy
 * clients present, in deterministic order.
 */
export function detectAllRivalProxyClientsFromTasklistCsv(csv: string): string[] {
  const running = new Set<string>();
  for (const line of csv.split(/\r?\n/)) {
    const first = line.split('","')[0];
    if (!first) continue;
    const name = first.replace(/^"/, '').trim().toLowerCase();
    if (name) running.add(name);
  }
  const found: string[] = [];
  for (const exe of RIVAL_PROXY_CLIENT_EXES) {
    if (running.has(exe)) found.push(exe);
  }
  return found;
}

/**
 * Pure parser over `tasklist /fo csv /nh` output: returns the first rival proxy
 * client present, or null.
 *
 * Exported for tests; the caller feeds it real tasklist output.
 */
export function detectRivalProxyClientFromTasklistCsv(csv: string): string | null {
  return detectAllRivalProxyClientsFromTasklistCsv(csv)[0] ?? null;
}

/**
 * How long a rival-client probe stays valid.
 *
 * The probe spawns `tasklist.exe`, which on a busy machine takes 1-3 seconds.
 * It used to run *synchronously* from every TUN start/reload, which froze the
 * Electron main thread long enough for Windows to paint "Not Responding" --
 * deleting a routing rule (which rebuilds the tunnel) felt like a hang. A few
 * seconds of staleness is harmless: the check exists to avoid stealing a port
 * from a client that is already running, not to race one that starts mid-reload.
 */
const RIVAL_PROBE_CACHE_MS = 30_000;

let rivalProbeCache: { at: number; rivals: string[] } | null = null;
let rivalProbeInFlight: Promise<string[]> | null = null;

/** Runs `tasklist` once (asynchronously, cached & deduplicated) and reports all running rival proxy clients. */
export function detectRivalProxyClients(force = false): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  if (!force && rivalProbeCache && Date.now() - rivalProbeCache.at < RIVAL_PROBE_CACHE_MS) {
    return Promise.resolve([...rivalProbeCache.rivals]);
  }
  if (!force && rivalProbeInFlight) {
    return rivalProbeInFlight.then((list) => [...list]);
  }
  const task = new Promise<string[]>((resolve) => {
    try {
      execFile(
        'tasklist.exe',
        ['/fo', 'csv', '/nh'],
        { encoding: 'utf8', windowsHide: true, timeout: 4000 },
        (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          const rivals = detectAllRivalProxyClientsFromTasklistCsv(String(stdout ?? ''));
          rivalProbeCache = { at: Date.now(), rivals };
          resolve([...rivals]);
        }
      );
    } catch {
      resolve([]);
    }
  }).finally(() => {
    if (rivalProbeInFlight === task) {
      rivalProbeInFlight = null;
    }
  });
  rivalProbeInFlight = task;
  return task;
}

/** Runs `tasklist` once (asynchronously, briefly cached) and reports the first rival proxy client. */
export async function detectRivalProxyClient(): Promise<string | null> {
  const rivals = await detectRivalProxyClients(false);
  return rivals[0] ?? null;
}

/**
 * Inspects `os.networkInterfaces()` for coexisting overlay/VPN virtual adapters
 * (Tailscale, ZeroTier, extra WinTUN / WireGuard tunnels), excluding PrismX's
 * own TUN device (`PrismXTUN` / `prismx0`) and loopback adapters.
 */
export function detectVirtualAdapters(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): VirtualAdapterInfo[] {
  const results: VirtualAdapterInfo[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    const lower = name.toLowerCase();
    if (lower.includes('prismx') || lower === 'lo' || lower.startsWith('loopback')) continue;
    let ipv4: string | undefined;
    for (const entry of entries ?? []) {
      const isV4 = entry.family === 'IPv4' || (entry.family as unknown as number) === 4;
      if (isV4 && !entry.internal && entry.address) {
        ipv4 = entry.address;
        break;
      }
    }

    let kind: VirtualAdapterInfo['kind'] | null = null;
    if (/tailscale/i.test(name) || (ipv4 && /^100\.(?:6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ipv4))) {
      kind = 'tailscale';
    } else if (/zerotier|^zt[a-z0-9]/i.test(name)) {
      kind = 'zerotier';
    } else if (/wintun|clash|mihomo|sing-box|v2ray|nekobox/i.test(name)) {
      kind = 'wintun';
    } else if (/wireguard|^wg\d*$/i.test(name)) {
      kind = 'wireguard';
    }

    if (kind) {
      results.push({ name, kind, ...(ipv4 ? { ipv4 } : {}) });
    }
  }
  return results;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Whether this host owns a usable global IPv6 address.
 *
 * ULA (`fd00::/8` / `fc00::/7`), link-local (`fe80::/10`) and loopback
 * addresses deliberately do not count: none of them can reach the public IPv6
 * internet, which is precisely the situation where a `direct`-targeted IPv6
 * dial can only ever fail. Many consumer links hand out a ULA prefix (most home
 * routers do) so "IPv6 is enabled" is not the same question as "IPv6 works".
 */
export function detectHostGlobalIpv6(): boolean {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      const isV6 = entry.family === 'IPv6' || (entry.family as unknown as number) === 6;
      if (!isV6 || entry.internal) continue;
      const address = entry.address.toLowerCase();
      if (address.startsWith('fe80')) continue;
      if (address.startsWith('fd') || address.startsWith('fc')) continue;
      if (address.startsWith('::')) continue;
      return true;
    }
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function parseMacScutilDirectDns(output: string): string | undefined {
  if (!output) return undefined;
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/nameserver\[\d+\]\s*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/i);
    if (!match) continue;
    const ip = match[1].trim();
    const parts = ip.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
    if (ip === '0.0.0.0') continue;
    if (ip.startsWith('127.')) continue;
    if (ip.startsWith('172.19.0.')) continue;
    if (ip.startsWith('198.18.') || ip.startsWith('198.19.')) continue;
    return ip;
  }
  return undefined;
}

/**
 * Identify which node (`out-<id>`) caused a `sing-box check` failure such as
 * `initialize outbound[60]: decode public_key: ...` or `initialize endpoint[0]: ...`.
 */
export function extractFailingOutboundFromSingboxError(
  errorText: string,
  config: SingboxConfig
): { tag: string; nodeId: string } | null {
  const match = errorText.match(/initialize\s+(outbound|endpoint)\[(\d+)\]/i);
  if (!match) return null;
  const kind = match[1].toLowerCase();
  const idx = Number.parseInt(match[2], 10);
  if (!Number.isInteger(idx) || idx < 0) return null;
  const list = kind === 'endpoint' ? (config.endpoints ?? []) : config.outbounds;
  const entry = list?.[idx];
  const tag = typeof entry?.tag === 'string' ? entry.tag : '';
  if (!tag.startsWith('out-')) return null;
  return { tag, nodeId: tag.slice('out-'.length) };
}

function shQuote(value: string): string {
  if (value === '') return "''";
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface PosixShellLauncherOptions {
  nodeExe: string | null;
  execPath: string;
  helperPath: string;
  sessionPath: string;
  logPath: string;
  statusFile: string;
  platform?: NodeJS.Platform;
}

/**
 * Builds the elevated POSIX shell wrapper invoked by `osascript` (macOS) or
 * `pkexec` (Linux). Double-forks via `POSIX::setsid()` so tearing down the
 * temporary `osascript` / `pkexec` session never sends SIGHUP/kills the helper,
 * tees startup output into `tun-core.log`, and enforces `0644` permissions so
 * the non-root Electron UI can always read status & logs.
 */
export function buildPosixShellLauncherScript(options: PosixShellLauncherOptions): string {
  const exe = options.nodeExe ?? options.execPath;
  const lines = [
    '#!/bin/sh',
    '# PrismX elevated TUN helper launcher (auto-generated, do not edit)',
    `LOG=${shQuote(options.logPath)}`,
    `STATUS=${shQuote(options.statusFile)}`,
    `EXE=${shQuote(exe)}`,
    `HELPER=${shQuote(options.helperPath)}`,
    `SESSION=${shQuote(options.sessionPath)}`,
  ];
  if (!options.nodeExe) {
    // The Electron binary doubles as a plain node runtime when this flag is set.
    lines.push('export ELECTRON_RUN_AS_NODE=1');
  }
  const targetOs = options.platform ?? process.platform;
  lines.push(
    'mkdir -p "$(dirname "$LOG")" "$(dirname "$STATUS")" 2>/dev/null || true',
    `printf '[%s] [launcher] starting (%s) %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo boot)" ${shQuote(targetOs)} "$EXE" >>"$LOG" 2>/dev/null || true`,
    'chmod 0644 "$LOG" 2>/dev/null || true',
    'if command -v /usr/bin/perl >/dev/null 2>&1 || command -v perl >/dev/null 2>&1; then',
    '  PERL_BIN=$(command -v /usr/bin/perl 2>/dev/null || command -v perl)',
    '  "$PERL_BIN" -MPOSIX -e \'',
    '    $SIG{HUP} = "IGNORE";',
    '    my $log = shift @ARGV;',
    '    open(STDIN, "<", "/dev/null");',
    '    open(STDOUT, ">>", $log);',
    '    open(STDERR, ">>", $log);',
    '    my $pid = fork();',
    '    exit(0) if defined($pid) && $pid > 0;',
    '    POSIX::setsid() if defined($pid);',
    '    my $pid2 = fork();',
    '    exit(0) if defined($pid2) && $pid2 > 0;',
    '    exec { $ARGV[0] } @ARGV;',
    '    print STDERR "[launcher] exec failed: $!\\n";',
    '    exit(1);',
    '  \' "$LOG" "$EXE" "$HELPER" "$SESSION"',
    'elif command -v setsid >/dev/null 2>&1; then',
    '  setsid "$EXE" "$HELPER" "$SESSION" </dev/null >>"$LOG" 2>&1 &',
    'else',
    '  nohup "$EXE" "$HELPER" "$SESSION" </dev/null >>"$LOG" 2>&1 &',
    'fi',
    'i=0',
    'while [ "$i" -lt 40 ]; do',
    '  if [ -s "$STATUS" ]; then',
    '    chmod 0644 "$STATUS" 2>/dev/null || true',
    '    break',
    '  fi',
    '  sleep 0.1 2>/dev/null || sleep 1',
    '  i=$((i + 1))',
    'done',
    'chmod 0644 "$LOG" 2>/dev/null || true',
    'exit 0',
    '',
  );
  return lines.join('\n');
}

/** `require` is only available in the CJS main bundle; never crash without it. */
function nodeRequire(id: string): unknown {
  const req = (globalThis as unknown as { require?: (moduleId: string) => unknown }).require;
  if (typeof req !== 'function') return undefined;
  try {
    return req(id);
  } catch {
    return undefined;
  }
}

function getElectronApp(): ElectronAppLike | undefined {
  const mod = nodeRequire('electron') as
    | { app?: ElectronAppLike; default?: { app?: ElectronAppLike } }
    | undefined;
  const app = mod?.app ?? mod?.default?.app;
  return app && typeof app === 'object' ? app : undefined;
}

function firstExisting(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore unreadable candidates
    }
  }
  return undefined;
}

function resolveUserDataDir(explicit?: string): string {
  if (explicit) return explicit;
  const app = getElectronApp();
  if (app?.getPath) {
    try {
      const dir = app.getPath('userData');
      if (dir) return dir;
    } catch {
      // fall through
    }
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'PrismX');
  }
  if (process.platform === 'linux') {
    return process.env.XDG_CONFIG_HOME
      ? path.join(process.env.XDG_CONFIG_HOME, 'PrismX')
      : path.join(os.homedir(), '.config', 'PrismX');
  }
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, 'PrismX');
}

function appRootCandidates(): string[] {
  const candidates: string[] = [];
  const app = getElectronApp();
  if (app?.getAppPath) {
    try {
      const appPath = app.getAppPath();
      if (appPath) candidates.push(appPath);
    } catch {
      // ignore
    }
  }
  candidates.push(process.cwd());
  // Bundled layout: dist/main/index.cjs -> ../../bin ; source layout: src/main/core -> ../../../bin
  if (typeof __dirname === 'string' && __dirname) {
    candidates.push(path.resolve(__dirname, '..', '..'));
    candidates.push(path.resolve(__dirname, '..', '..', '..'));
  }
  return candidates;
}

/** Electron sets `process.resourcesPath` at runtime; the ambient type only exists when electron types are loaded. */
function resourcesPath(): string | undefined {
  const value = (process as unknown as { resourcesPath?: string }).resourcesPath;
  return typeof value === 'string' && value ? value : undefined;
}

function resolveSingboxPath(explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = process.env.PRISMX_SINGBOX_PATH || process.env.MULTIROUTE_SINGBOX_PATH;
  if (fromEnv) return fromEnv;

  const app = getElectronApp();
  const packagedResources = resourcesPath();
  if (app?.isPackaged && packagedResources) {
    return path.join(packagedResources, 'bin', SINGBOX_BIN_NAME);
  }

  const candidates = appRootCandidates().map((root) => path.join(root, 'bin', SINGBOX_BIN_NAME));
  return (
    firstExisting(candidates) ??
    candidates[0] ??
    path.join(process.cwd(), 'bin', SINGBOX_BIN_NAME)
  );
}

function resolveScriptsDir(explicit?: string): string {
  if (explicit) return explicit;

  const roots = appRootCandidates();
  const packagedResources = resourcesPath();
  if (packagedResources) {
    roots.push(packagedResources);
  }

  const dirs = roots.map((root) => path.join(root, 'scripts'));
  const withHelper = dirs.find((dir) => {
    try {
      return fs.existsSync(path.join(dir, 'tun-helper.cjs'));
    } catch {
      return false;
    }
  });
  if (withHelper) return withHelper;

  const existingDir = dirs.find((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  return existingDir ?? dirs[0] ?? path.join(process.cwd(), 'scripts');
}

function resolveRulesetsDir(explicit?: string): string {
  if (explicit) return explicit;

  const roots = appRootCandidates();
  const packagedResources = resourcesPath();
  if (packagedResources) {
    roots.push(packagedResources);
  }

  const dirs = roots.map((root) => path.join(root, 'rulesets'));
  const withRuleset = dirs.find((dir) => {
    try {
      return (
        fs.existsSync(path.join(dir, 'geoip-cn.srs')) ||
        fs.existsSync(path.join(dir, 'geosite-cn.srs'))
      );
    } catch {
      return false;
    }
  });
  if (withRuleset) return withRuleset;

  const existingDir = dirs.find((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  return existingDir ?? dirs[0] ?? path.join(process.cwd(), 'rulesets');
}

function writeFileAtomic(target: string, content: string): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.tmp`);
  fs.writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(temp, target);
  } catch {
    // Windows: rename over an open file can fail; fall back to a direct write.
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // ignore
    }
    fs.renameSync(temp, target);
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // ignore
    }
  }
}

function writeJsonAtomic(target: string, value: unknown): void {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write a POSIX shell launcher and make it executable by the (possibly root) caller. */
function writeExecutableScript(target: string, content: string): void {
  writeFileAtomic(target, content);
  try {
    fs.chmodSync(target, 0o755);
  } catch {
    // Best effort: the script is invoked through an explicit `sh` anyway.
  }
}

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = 15000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (error) {
          const enriched = error as Error & { stdout?: string; stderr?: string };
          enriched.stdout = out;
          enriched.stderr = err;
          reject(enriched);
          return;
        }
        resolve({ stdout: out, stderr: err });
      }
    );
  });
}

/**
 * Locate an executable on POSIX systems: ask `which` first, then scan `PATH`,
 * then probe explicit absolute candidates.
 */
async function findExecutable(name: string, extraCandidates: string[] = []): Promise<string | null> {
  const candidates: string[] = [];

  try {
    const { stdout } = await execFileAsync('which', [name], 5000);
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && path.isAbsolute(trimmed)) candidates.push(trimmed);
    }
  } catch {
    // `which` is missing on some minimal systems; the PATH scan below covers it.
  }

  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  candidates.push(...extraCandidates);

  return firstExisting(candidates) ?? null;
}

function classifyLogLine(line: string): LogEntry['level'] {
  const lower = line.toLowerCase();
  if (lower.includes('panic') || lower.includes('fatal') || lower.includes(' error')) return 'error';
  if (lower.includes('warn')) return 'warn';
  return 'info';
}

function isPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new net.Socket();
    const finish = (open: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, '127.0.0.1');
    } catch {
      finish(false);
    }
  });
}

/** Check whether a loopback port is completely free and bindable before adopting it in TUN. */
function canBindLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const server = net.createServer();
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    server.once('error', () => finish(false));
    try {
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
        server.close(() => finish(true));
      });
    } catch {
      finish(false);
    }
  });
}

/** Bounded-concurrency map used for port probes (a 200-node subscription opens no more than 16 sockets). */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(1, Math.floor(concurrency)), items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index], index);
      }
    }
  );
  await Promise.all(runners);
  return results;
}

/** Terminate a child process, escalating to taskkill on Windows. */
async function terminateChild(child: ChildProcess, timeoutMs = 4000): Promise<void> {
  if (child.exitCode !== null || child.signalCode) return;

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });

  try {
    child.kill();
  } catch {
    // ignore
  }

  const graceful = await Promise.race([
    exited.then(() => true),
    delay(2500).then(() => false),
  ]);
  if (graceful) return;

  if (process.platform === 'win32' && typeof child.pid === 'number' && child.exitCode === null) {
    try {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], 8000);
    } catch {
      // ignore
    }
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }

  await Promise.race([exited, delay(timeoutMs)]);
}

function attachLineReader(stream: NodeJS.ReadableStream | null | undefined, onLine: (line: string) => void): void {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) onLine(trimmed);
    }
  });
  stream.on('end', () => {
    const trimmed = buffer.trim();
    buffer = '';
    if (trimmed) onLine(trimmed);
  });
}

export class SingboxManager {
  private readonly onLogCallback?: (entry: LogEntry) => void;
  private readonly onStatusChangeCallback?: (status: CoreStatus) => void;
  private readonly singboxPath: string;
  private readonly userDataDir: string;
  private readonly scriptsDir: string;
  private readonly rulesetsDir: string;
  private readonly getPerformanceProfileCallback?: () => RuntimePerformanceProfile;
  private readonly tunStartTimeoutMs: number;

  private readonly browserConfigPath: string;
  private readonly tunConfigPath: string;
  private readonly sessionFile: string;
  private readonly statusFile: string;
  private readonly tunLogPath: string;
  private readonly launcherPs1Path: string;
  private readonly launcherBatPath: string;
  private readonly launcherShPath: string;

  private readonly logs: LogEntry[] = [];
  private nextLogId = 1;
  private readonly status: CoreStatus;

  private adminCache?: boolean;
  private browserChild?: ChildProcess;
  private directTunChild?: ChildProcess;
  private tunMode: TunMode = 'none';
  private helperAuth?: TunHelperAuth;
  private browserClashApi: ClashApiEndpoint | null = null;
  private tunClashApi: ClashApiEndpoint | null = null;
  /**
   * JSON fingerprint of the TUN config the helper is currently running.
   * `sing-box` has no config reload for a TUN core, so every "reload" kills and
   * respawns the process and blackholes all TUN traffic for ~5s. Rebuilding an
   * identical config (which happens whenever a health probe merely reorders a
   * country group) must therefore be a no-op.
   */
  private tunConfigFingerprint: string | null = null;
  private tunReloadPending = false;
  private tunReloadActive = false;
  private suspendedForwarding: Array<{ index: number; alias: string; family: 'ipv4' | 'ipv6' }> = [];
  private macDirectDnsServer?: string;
  private adoptedProxyPorts: number[] = [];
  private forwardingLoopWarned = false;
  /** Throttle for the auto-repair triggered by sing-box's forwarding warning. */
  private forwardingGuardAt = 0;
  private logTailTimer?: NodeJS.Timeout;
  private logTailOffset = 0;
  private logTailInFlight = false;
  private uiVisible = true;
  private readonly clashApiClient = new ClashApiClient();
  private tunGeneration = 0;
  private blindWindowTimer?: NodeJS.Timeout;
  private shuttingDown = false;
  /** Serialized lifecycle queues (see `enqueue`). */
  private tunQueue: Promise<unknown> = Promise.resolve();
  private browserQueue: Promise<unknown> = Promise.resolve();
  /**
   * A `reloadTun` that is queued but has not started yet. Newer callers fold
   * their arguments into it instead of queueing another restart.
   */
  private pendingTunReload: {
    nodes: ProxyNode[];
    rules: AppRouteRule[];
    tunSettings: TunSettings;
    options?: { adoptCandidatePorts?: number[]; force?: boolean };
    promise: Promise<CoreStatus>;
  } | null = null;

  constructor(options: SingboxManagerOptions = {}) {
    this.onLogCallback = options.onLog;
    this.onStatusChangeCallback = options.onStatusChange;
    this.userDataDir = resolveUserDataDir(options.userDataDir);
    this.singboxPath = resolveSingboxPath(options.singboxPath);
    this.scriptsDir = resolveScriptsDir(options.scriptsDir);
    this.rulesetsDir = resolveRulesetsDir(options.rulesetsDir);
    this.getPerformanceProfileCallback = options.getPerformanceProfile;
    this.tunStartTimeoutMs =
      Number.isFinite(options.tunStartTimeoutMs) && (options.tunStartTimeoutMs as number) > 0
        ? (options.tunStartTimeoutMs as number)
        : DEFAULT_TUN_START_TIMEOUT_MS;

    this.browserConfigPath = path.join(this.userDataDir, BROWSER_CONFIG_NAME);
    this.tunConfigPath = path.join(this.userDataDir, TUN_CONFIG_NAME);
    this.sessionFile = path.join(this.userDataDir, TUN_SESSION_NAME);
    this.statusFile = path.join(this.userDataDir, TUN_STATUS_NAME);
    this.tunLogPath = path.join(this.userDataDir, TUN_LOG_NAME);
    this.launcherPs1Path = path.join(this.userDataDir, TUN_LAUNCHER_PS1_NAME);
    this.launcherBatPath = path.join(this.userDataDir, TUN_LAUNCHER_BAT_NAME);
    this.launcherShPath = path.join(this.userDataDir, TUN_LAUNCHER_SH_NAME);

    this.status = {
      singboxAvailable: false,
      browserCoreRunning: false,
      tunRunning: false,
      tunElevated: false,
      tunReloading: false,
      isProcessAdmin: false,
      adoptedProxyPorts: [],
    };
  }

  // ---------------------------------------------------------------------------
  // Introspection
  // ---------------------------------------------------------------------------

  /** Marks a debounced rule-change reload as pending so the UI reflects it immediately. */
  setTunReloadPending(pending: boolean): void {
    const next = Boolean(pending) && this.status.tunRunning;
    if (this.tunReloadPending === next) return;
    this.tunReloadPending = next;
    const reloading = this.tunReloadPending || this.tunReloadActive;
    if (this.status.tunReloading !== reloading) {
      this.status.tunReloading = reloading;
      this.emitStatus();
    }
  }

  getStatus(): CoreStatus {
    return {
      ...this.status,
      adoptedProxyPorts: [...this.adoptedProxyPorts],
    };
  }

  getLogs(): LogEntry[] {
    return this.logs.slice();
  }

  clearLogs(): void {
    this.logs.length = 0;
  }

  getSingboxPath(): string {
    return this.singboxPath;
  }

  private resolveCnRuleSetPaths(): CnRuleSetPaths | undefined {
    const geoipCandidate = path.join(this.rulesetsDir, 'geoip-cn.srs');
    const geositeCandidate = path.join(this.rulesetsDir, 'geosite-cn.srs');
    const geoipCnPath = fs.existsSync(geoipCandidate) ? geoipCandidate : undefined;
    const geositeCnPath = fs.existsSync(geositeCandidate) ? geositeCandidate : undefined;
    if (!geoipCnPath && !geositeCnPath) return undefined;
    return {
      ...(geoipCnPath ? { geoipCnPath } : {}),
      ...(geositeCnPath ? { geositeCnPath } : {}),
    };
  }

  getTunConfigPreview(nodes: ProxyNode[], rules: AppRouteRule[], tunSettings: TunSettings): string {
    const cnRuleSetPaths = this.resolveCnRuleSetPaths();
    return stringifySingboxConfig(
      buildTunConfig(nodes, rules, tunSettings, process.platform, {
        ...(cnRuleSetPaths ? { cnRuleSetPaths } : {}),
      })
    );
  }

  /** Live Clash API endpoints for the running cores (`null` when a core is stopped). */
  getClashApiEndpoints(): { browser: ClashApiEndpoint | null; tun: ClashApiEndpoint | null } {
    return {
      browser: this.browserClashApi ? { ...this.browserClashApi } : null,
      tun: this.tunClashApi ? { ...this.tunClashApi } : null,
    };
  }

  /** Ask the OS for an unused loopback TCP port (bind to :0, read it, release). */
  findFreeLoopbackPort(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      let settled = false;

      const finish = (run: () => void): void => {
        if (settled) return;
        settled = true;
        run();
      };

      server.once('error', (error) => finish(() => reject(error)));
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        server.close(() => {
          if (port > 0) {
            finish(() => resolve(port));
          } else {
            finish(() => reject(new Error('无法分配本地回环端口')));
          }
        });
      });
    });
  }

  private async allocateClashApiEndpoint(): Promise<ClashApiEndpoint> {
    const port = await this.findFreeLoopbackPort();
    return { port, secret: crypto.randomBytes(12).toString('hex') };
  }

  private static clashApiOptions(endpoint: ClashApiEndpoint): {
    clashApi: { externalController: string; secret: string };
  } {
    return {
      clashApi: {
        externalController: `127.0.0.1:${endpoint.port}`,
        secret: endpoint.secret,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async init(): Promise<void> {
    fs.mkdirSync(this.userDataDir, { recursive: true });

    // Drop artifacts from a previous (possibly crashed) session.
    for (const stale of [this.statusFile, this.sessionFile, this.tunConfigPath, this.browserConfigPath]) {
      try {
        fs.rmSync(stale, { force: true });
      } catch {
        // ignore
      }
    }

    this.status.singboxAvailable = fs.existsSync(this.singboxPath);
    this.status.browserCoreRunning = false;
    this.status.tunRunning = false;
    this.status.tunElevated = false;
    this.tunReloadPending = false;
    this.tunReloadActive = false;
    this.status.tunReloading = false;
    this.tunMode = 'none';
    this.browserClashApi = null;
    this.tunClashApi = null;
    this.tunConfigFingerprint = null;

    if (this.status.singboxAvailable) {
      try {
        const { stdout, stderr } = await execFileAsync(this.singboxPath, ['version'], 10000);
        const raw = `${stdout}\n${stderr}`.trim();
        const match = raw.match(/sing-box version\s+(\S+)/i);
        this.status.singboxVersion = match?.[1] ?? raw.split(/\r?\n/)[0]?.trim();
        this.appendLog('app', 'info', `sing-box 已就绪: ${this.status.singboxVersion ?? 'unknown'}`);
      } catch (error) {
        this.status.singboxAvailable = false;
        this.appendLog('app', 'error', `sing-box 无法运行 (${this.singboxPath}): ${errorMessage(error)}`);
      }
    } else {
      this.appendLog(
        'app',
        'warn',
        `未找到 sing-box: ${this.singboxPath}，请先执行 npm run download:singbox`
      );
    }

    const isAdmin = await this.checkIsAdmin();
    this.status.isProcessAdmin = isAdmin;
    this.emitStatus();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const [tunResult, browserResult] = await Promise.allSettled([
      this.stopTun(),
      this.stopBrowserCore(),
    ]);
    if (tunResult.status === 'rejected') {
      this.appendLog('app', 'warn', `关闭 TUN 时出错: ${errorMessage(tunResult.reason)}`);
    }
    if (browserResult.status === 'rejected') {
      this.appendLog(
        'app',
        'warn',
        `关闭浏览器内核时出错: ${errorMessage(browserResult.reason)}`,
      );
    }
    this.stopLogTail();
    for (const stale of [this.statusFile, this.sessionFile, this.tunConfigPath, this.browserConfigPath]) {
      try {
        fs.rmSync(stale, { force: true });
      } catch {
        // ignore
      }
    }
  }

  /** Deletes a config file that may contain plaintext proxy credentials. */
  private removeSecretConfig(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
    } catch {
      // best effort: the file is 0o600 even when deletion fails
    }
  }

  // ---------------------------------------------------------------------------
  // Browser core (per-node mixed inbounds)
  // ---------------------------------------------------------------------------

  async startBrowserCore(nodes: ProxyNode[]): Promise<void> {
    return this.enqueue('browser', () => this.startBrowserCoreUnlocked(nodes));
  }

  async stopBrowserCore(): Promise<void> {
    return this.enqueue('browser', () => this.stopBrowserCoreUnlocked());
  }

  /**
   * Serializes core lifecycle operations. Rapid UI toggles, tray actions and
   * config reloads used to race each other (two `sing-box` processes fighting for
   * the same TUN adapter / inbound ports); every public start/stop/reload now
   * runs through a single per-core promise chain.
   */
  private enqueue<T>(kind: 'browser' | 'tun', task: () => Promise<T>): Promise<T> {
    const previous = kind === 'tun' ? this.tunQueue : this.browserQueue;
    const run = previous.then(task, task);
    const settled = run.catch(() => undefined);
    if (kind === 'tun') this.tunQueue = settled;
    else this.browserQueue = settled;
    return run;
  }

  /** Pre-flight: verify every per-node inbound port can actually be bound. */
  async ensureBindableNodePorts(nodes: ProxyNode[]): Promise<{ nodes: ProxyNode[]; changed: number }> {
    const input = Array.isArray(nodes) ? nodes : [];
    const out: ProxyNode[] = [];
    const used = new Set<number>();
    let changed = 0;

    // Probe each distinct port once, concurrently. Sequential `canBind` calls
    // took several seconds for a 200-node subscription.
    const distinctPorts = [
      ...new Set(
        input
          .map((node) => Number(node.localPort))
          .filter((port) => Number.isInteger(port) && port >= 1024 && port <= 65535),
      ),
    ];
    const probeResults = await mapWithConcurrency(distinctPorts, 16, (port) =>
      canBindLoopbackPort(port),
    );
    const bindable = new Map<number, boolean>();
    distinctPorts.forEach((port, index) => bindable.set(port, probeResults[index] === true));

    for (const node of input) {
      const port = Number(node.localPort);
      const valid = Number.isInteger(port) && port >= 1024 && port <= 65535;
      const free = valid && !used.has(port) && bindable.get(port) === true;
      if (free) {
        used.add(port);
        out.push(node);
        continue;
      }
      let replacement = 0;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const candidate = await this.findFreeLoopbackPort();
          if (candidate <= 0 || used.has(candidate)) continue;
          // `findFreeLoopbackPort` closes its probe socket before returning, so
          // another process can grab the port in between. Verify before use.
          if (!(await canBindLoopbackPort(candidate))) continue;
          replacement = candidate;
          break;
        } catch {
          break;
        }
      }
      if (replacement > 0) {
        used.add(replacement);
        out.push({ ...node, localPort: replacement });
        changed += 1;
      } else {
        out.push(node);
      }
    }

    if (changed > 0) {
      this.appendLog(
        'browser-core',
        'warn',
        `检测到 ${changed} 个本地端口被占用，已自动重新分配节点端口（避免内核绑定失败）`
      );
    }
    return { nodes: out, changed };
  }

  private async startBrowserCoreUnlocked(nodes: ProxyNode[]): Promise<void> {
    this.ensureSingbox();

    const rawNodes = Array.isArray(nodes) ? nodes : [];
    const candidateNodes: ProxyNode[] = [];
    for (const node of rawNodes) {
      const invalidReason = validateOutboundNodeForSingbox(node);
      if (invalidReason) {
        this.appendLog('browser-core', 'warn', `已跳过配置异常节点「${node.name}」: ${invalidReason}`);
      } else {
        candidateNodes.push(node);
      }
    }
    if (rawNodes.length > 0 && candidateNodes.length === 0) {
      throw new Error('没有可用的有效节点可启动浏览器内核');
    }

    const clashApi = await this.allocateClashApiEndpoint();
    // Validate the candidate config in a throwaway file *before* stopping the
    // running core: a bad subscription node used to kill the working browser
    // core and only then fail `sing-box check`, leaving every tab offline.
    const validationConfigPath = path.join(
      this.userDataDir,
      `.${BROWSER_CONFIG_NAME}.${process.pid}.validate.tmp`,
    );
    let validatedConfig: SingboxConfig | null = null;
    const maxQuarantineAttempts = 20;
    for (let attempt = 0; attempt <= maxQuarantineAttempts; attempt += 1) {
      const config = buildBrowserConfig(candidateNodes, {
        ...SingboxManager.clashApiOptions(clashApi),
        enableCountryUrltest: true,
      });
      writeJsonAtomic(validationConfigPath, config);
      try {
        await this.validateConfig(validationConfigPath);
        validatedConfig = config;
        break;
      } catch (error) {
        const msg = errorMessage(error);
        const failing = extractFailingOutboundFromSingboxError(msg, config);
        if (failing && candidateNodes.length > 1 && attempt < maxQuarantineAttempts) {
          const badIdx = candidateNodes.findIndex((n) => n.id === failing.nodeId);
          if (badIdx >= 0) {
            const [badNode] = candidateNodes.splice(badIdx, 1);
            this.appendLog(
              'browser-core',
              'warn',
              `已自动隔离异常节点「${badNode.name}」并重新校验: ${msg}`
            );
            continue;
          }
        }
        this.browserClashApi = null;
        this.removeSecretConfig(validationConfigPath);
        this.removeSecretConfig(this.browserConfigPath);
        throw error;
      }
    }
    if (!validatedConfig) {
      this.browserClashApi = null;
      this.removeSecretConfig(validationConfigPath);
      this.removeSecretConfig(this.browserConfigPath);
      throw new Error('浏览器内核配置校验失败：异常节点过多');
    }

    // Config is valid: only now replace the running core. Must use the unlocked
    // variant: calling the public (queued) `stopBrowserCore` from inside the
    // browser queue deadlocks forever.
    await this.stopBrowserCoreUnlocked();
    try {
      writeJsonAtomic(this.browserConfigPath, validatedConfig);
    } catch (error) {
      this.removeSecretConfig(validationConfigPath);
      this.removeSecretConfig(this.browserConfigPath);
      this.browserClashApi = null;
      throw error;
    } finally {
      this.removeSecretConfig(validationConfigPath);
    }

    let child: ChildProcess;
    try {
      child = this.spawnCore(['run', '-c', this.browserConfigPath], 'browser-core');
    } catch (error) {
      this.browserClashApi = null;
      throw error;
    }
    this.browserClashApi = clashApi;
    this.browserChild = child;
    this.status.browserCoreRunning = true;
    this.status.browserCoreError = undefined;
    this.emitStatus();

    child.once('error', (error) => {
      if (this.browserChild !== child) return;
      this.browserClashApi = null;
      this.status.browserCoreRunning = false;
      this.status.browserCoreError = errorMessage(error);
      this.appendLog('browser-core', 'error', `浏览器内核启动失败: ${errorMessage(error)}`);
      this.emitStatus();
    });

    child.once('exit', (code, signal) => {
      if (this.browserChild !== child) return;
      this.browserChild = undefined;
      this.browserClashApi = null;
      this.status.browserCoreRunning = false;
      if (!this.shuttingDown && code !== 0 && code !== null) {
        this.status.browserCoreError = `浏览器内核退出 (code=${code}${signal ? `, signal=${signal}` : ''})`;
        this.appendLog('browser-core', 'error', this.status.browserCoreError);
      } else {
        this.appendLog('browser-core', 'info', `浏览器内核已退出 (code=${code ?? 'null'})`);
      }
      this.emitStatus();
    });

    const ports = [
      ...candidateNodes.map((node) => node.localPort),
      ...computeCountryAutoPorts(candidateNodes).values(),
    ].filter((port) => Number.isInteger(port) && port > 0);

    try {
      await this.waitForPorts(ports, BROWSER_START_TIMEOUT_MS, child);
    } catch (error) {
      const detail = errorMessage(error);
      this.status.browserCoreError = detail;
      this.appendLog('browser-core', 'error', `浏览器内核未能就绪: ${detail}`);
      if (this.browserChild === child) {
        this.browserChild = undefined;
        await terminateChild(child);
      }
      this.browserClashApi = null;
      this.status.browserCoreRunning = false;
      this.removeSecretConfig(this.browserConfigPath);
      this.emitStatus();
      throw new Error(`浏览器内核未能就绪: ${detail}`);
    }

    this.appendLog('browser-core', 'info', `浏览器内核已启动，共 ${ports.length} 个本地代理端口`);
    // The config holds plaintext node credentials; sing-box has parsed it by now,
    // so drop the file instead of leaving secrets on disk for the whole session.
    this.removeSecretConfig(this.browserConfigPath);
    this.emitStatus();
  }

  private async stopBrowserCoreUnlocked(): Promise<void> {
    const child = this.browserChild;
    this.browserChild = undefined;
    this.browserClashApi = null;
    this.status.browserCoreRunning = false;
    if (child) {
      await terminateChild(child);
      this.appendLog('browser-core', 'info', '浏览器内核已停止');
    }
    this.removeSecretConfig(this.browserConfigPath);
    this.emitStatus();
  }

  // ---------------------------------------------------------------------------
  // TUN core
  // ---------------------------------------------------------------------------

  private async resolveAdoptProxyPorts(
    nodes: ProxyNode[],
    candidates: number[],
    alreadyAdopted: number[],
    adoptEnabled: boolean
  ): Promise<number[]> {
    // Master switch: "接管本机其它代理客户端的回环端口" can be turned off
    // entirely. Nothing is adopted and anything adopted earlier is released by
    // the next config write (the inbounds simply disappear from the config).
    if (!adoptEnabled) {
      if (alreadyAdopted.length > 0) {
        this.appendLog(
          'tun-core',
          'info',
          '已关闭「自动接管本机代理端口」，TUN 不再占用其它代理客户端 (如 Antigravity) 的本地端口'
        );
      }
      return [];
    }

    // Never take a port that another proxy client owns or is about to take.
    //
    // Adoption used to ask a single question -- "is this port listening right
    // now?" -- and grabbed it if not. A client that was merely starting, still
    // reconnecting after a resume, or whose core had died but whose UI was alive
    // therefore lost its own port to us for the rest of the session, and
    // because the system proxy still pointed there, the whole machine went
    // offline while every proxy app looked healthy.
    //
    // Re-checked on every (re)build of the TUN config, so if a rival client
    // appears later, this returns [] and the next reload drops the adopted
    // inbounds again.
    if (process.platform === 'win32') {
      const rival = await detectRivalProxyClient();
      if (rival) {
        const hadAdopted = alreadyAdopted.length > 0;
        if (hadAdopted || candidates.length > 0) {
          this.appendLog(
            'tun-core',
            'warn',
            `检测到 ${rival} 正在运行，本机已有代理客户端在占用回环端口，TUN 不再接管系统代理端口` +
              (hadAdopted ? '（已释放先前接管的端口）' : '')
          );
        }
        return [];
      }
    }

    const safeNodes = Array.isArray(nodes) ? nodes : [];
    const ownPorts = new Set<number>([
      ...safeNodes.map((n) => n.localPort),
      ...computeCountryAutoPorts(safeNodes).values(),
    ]);
    const adopted: number[] = [];
    const seen = new Set<number>();

    for (const raw of alreadyAdopted) {
      const port = Number(raw);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535 && !ownPorts.has(port) && !seen.has(port)) {
        seen.add(port);
        adopted.push(port);
      }
    }

    for (const raw of candidates) {
      if (adopted.length >= 4) break;
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || ownPorts.has(port) || seen.has(port)) {
        continue;
      }
      if (await canBindLoopbackPort(port)) {
        seen.add(port);
        adopted.push(port);
      }
    }

    return adopted;
  }

  async startTun(
    nodes: ProxyNode[],
    rules: AppRouteRule[],
    tunSettings: TunSettings,
    options?: { adoptCandidatePorts?: number[]; force?: boolean }
  ): Promise<CoreStatus> {
    return this.enqueue('tun', () =>
      this.startTunUnlocked(nodes, rules, tunSettings, options)
    );
  }

  async stopTun(): Promise<CoreStatus> {
    return this.enqueue('tun', () => this.stopTunUnlocked());
  }

  /**
   * Applies a new TUN config, coalescing reloads.
   *
   * A single boot used to fire several reloads in a row (health check, restored
   * switch state, subscription refresh, node switch), and the serialized queue
   * turned each one into a full core restart -- ~5s of dead tunnel apiece, and a
   * real log shows six restarts inside five minutes. Requests that arrive while
   * a reload is still queued now update that reload's arguments instead: the
   * newest state is what gets applied, once.
   *
   * The queue only coalesces what has not started. A reload that is already
   * running cannot be interrupted, so a later call still queues one trailing
   * pass -- which `reloadTunUnlocked` skips outright when the fingerprint is
   * unchanged.
   */
  async reloadTun(
    nodes: ProxyNode[],
    rules: AppRouteRule[],
    tunSettings: TunSettings,
    options?: { adoptCandidatePorts?: number[]; force?: boolean }
  ): Promise<CoreStatus> {
    const pending = this.pendingTunReload;
    if (pending) {
      pending.nodes = nodes;
      pending.rules = rules;
      pending.tunSettings = tunSettings;
      pending.options = {
        ...pending.options,
        ...options,
        // A `force` reload must survive coalescing: otherwise a manual
        // "apply now" that lands while another reload is queued is silently
        // downgraded to a fingerprint no-op.
        force: Boolean(pending.options?.force || options?.force),
        adoptCandidatePorts:
          options?.adoptCandidatePorts ?? pending.options?.adoptCandidatePorts,
      };
      return pending.promise;
    }

    const slot = {
      nodes,
      rules,
      tunSettings,
      options,
      promise: Promise.resolve() as unknown as Promise<CoreStatus>,
    };
    slot.promise = this.enqueue('tun', () => {
      // Anything that arrives from here on is a trailing reload, not part of
      // this one.
      if (this.pendingTunReload === slot) this.pendingTunReload = null;
      return this.reloadTunUnlocked(slot.nodes, slot.rules, slot.tunSettings, slot.options);
    }).finally(() => {
      if (this.pendingTunReload === slot) this.pendingTunReload = null;
    });
    this.pendingTunReload = slot;
    return slot.promise;
  }

  private async startTunUnlocked(
    nodes: ProxyNode[],
    rules: AppRouteRule[],
    tunSettings: TunSettings,
    options?: { adoptCandidatePorts?: number[]; force?: boolean }
  ): Promise<CoreStatus> {
    this.ensureSingbox();
    await this.stopTunUnlocked();

    if (process.platform === 'darwin') {
      this.macDirectDnsServer = await this.detectMacUpstreamDns();
    } else {
      this.macDirectDnsServer = undefined;
    }

    const adoptPorts = await this.resolveAdoptProxyPorts(
      nodes,
      options?.adoptCandidatePorts ?? [],
      [],
      tunSettings.adoptProxyPorts !== false
    );
    this.adoptedProxyPorts = adoptPorts;
    this.status.adoptedProxyPorts = [...adoptPorts];

    const clashApi = await this.allocateClashApiEndpoint();
    const cnRuleSetPaths = this.resolveCnRuleSetPaths();
    const config = buildTunConfig(
      nodes,
      rules,
      tunSettings,
      process.platform,
      {
        ...SingboxManager.clashApiOptions(clashApi),
        cacheFilePath: path.join(this.userDataDir, 'tun-cache.db'),
        hostIpv6Available: detectHostGlobalIpv6(),
        ...(cnRuleSetPaths ? { cnRuleSetPaths } : {}),
        ...(this.macDirectDnsServer ? { directDnsServer: this.macDirectDnsServer } : {}),
        ...(adoptPorts.length > 0 ? { adoptProxyPorts: adoptPorts } : {}),
      }
    );
    writeJsonAtomic(this.tunConfigPath, config);
    this.tunConfigFingerprint = JSON.stringify(config);
    try {
      await this.validateConfig(this.tunConfigPath);
    } catch (error) {
      this.tunClashApi = null;
      this.tunConfigFingerprint = null;
      this.adoptedProxyPorts = [];
      this.status.adoptedProxyPorts = [];
      await this.restoreWindowsForwarding();
      this.status.tunRunning = false;
      this.status.tunElevated = false;
      this.removeSecretConfig(this.tunConfigPath);
      this.emitStatus();
      throw error;
    }

    const isAdmin = await this.checkIsAdmin();
    this.status.isProcessAdmin = isAdmin;
    this.status.tunError = undefined;
    this.forwardingLoopWarned = false;

    this.tunClashApi = clashApi;
    try {
      if (isAdmin) {
        await this.startDirectTun();
      } else {
        await this.startElevatedTun();
      }
    } catch (error) {
      this.tunClashApi = null;
      this.tunConfigFingerprint = null;
      this.adoptedProxyPorts = [];
      this.status.adoptedProxyPorts = [];
      await this.restoreWindowsForwarding();
      this.status.tunRunning = false;
      this.status.tunElevated = false;
      this.removeSecretConfig(this.tunConfigPath);
      this.emitStatus();
      throw error;
    }

    for (const port of adoptPorts) {
      this.appendLog(
        'tun-core',
        'info',
        `已自动接管空闲代理端口 127.0.0.1:${port}，走该端口的软件（如 Antigravity）将自动按进程分流转发`
      );
    }
    this.appendLog('tun-core', 'info', 'TUN 内核已启动');
    this.startTunBlindWindowSweep(clashApi);
    this.emitStatus();
    return this.getStatus();
  }

  private async reloadTunUnlocked(
    nodes: ProxyNode[],
    rules: AppRouteRule[],
    tunSettings: TunSettings,
    options?: { adoptCandidatePorts?: number[]; force?: boolean }
  ): Promise<CoreStatus> {
    const clashApi = this.tunClashApi ?? (await this.allocateClashApiEndpoint());
    const adoptPorts =
      this.tunMode === 'none'
        ? []
        : await this.resolveAdoptProxyPorts(
            nodes,
            options?.adoptCandidatePorts ?? [],
            this.adoptedProxyPorts,
            tunSettings.adoptProxyPorts !== false
          );

    const cnRuleSetPaths = this.resolveCnRuleSetPaths();
    const config = buildTunConfig(
      nodes,
      rules,
      tunSettings,
      process.platform,
      {
        ...SingboxManager.clashApiOptions(clashApi),
        cacheFilePath: path.join(this.userDataDir, 'tun-cache.db'),
        hostIpv6Available: detectHostGlobalIpv6(),
        ...(cnRuleSetPaths ? { cnRuleSetPaths } : {}),
        ...(this.macDirectDnsServer ? { directDnsServer: this.macDirectDnsServer } : {}),
        ...(adoptPorts.length > 0 ? { adoptProxyPorts: adoptPorts } : {}),
      }
    );
    const fingerprint = JSON.stringify(config);
    if (!options?.force && this.tunMode !== 'none' && fingerprint === this.tunConfigFingerprint) {
      // Restarting sing-box for a config that did not change is pure downtime:
      // every connection through the TUN dies for ~5s while the old process is
      // killed and the new one binds. Health checks used to trigger exactly
      // this every few minutes.
      this.appendLog('tun-core', 'info', 'TUN 配置未变化，跳过内核重载');
      return this.getStatus();
    }

    writeFileAtomic(this.tunConfigPath, `${JSON.stringify(config, null, 2)}\n`);

    if (this.tunMode === 'none') {
      // Nothing running: only persist the preview-worthy config.
      this.appendLog('app', 'warn', 'TUN 未运行，配置已更新但未生效');
      this.tunConfigFingerprint = fingerprint;
      return this.getStatus();
    }

    this.tunReloadPending = false;
    this.tunReloadActive = true;
    this.status.tunReloading = true;
    this.emitStatus();
    try {
      await this.validateConfig(this.tunConfigPath);

      if (this.tunMode === 'helper') {
        const auth = this.helperAuth;
        if (!auth) throw new Error('TUN 助手连接信息丢失，请重新启动 TUN');
        // Commit the new endpoint/fingerprint/adopted ports only after the helper
        // actually accepted the reload. A failed reload leaves the old core (and
        // its config) running, so recording the new state here would make every
        // later retry look like a no-op and silently skip the restart.
        await this.reloadHelperWithRetry(auth);
        this.tunClashApi = clashApi;
        this.tunConfigFingerprint = fingerprint;
        this.adoptedProxyPorts = adoptPorts;
        this.status.adoptedProxyPorts = [...adoptPorts];
        await this.flushSystemDnsCache();
        this.appendLog('tun-core', 'info', 'TUN 配置已热重载');
        this.startTunBlindWindowSweep(clashApi);
        return this.getStatus();
      }

      // Direct mode: sing-box has no hot reload, restart the child process.
      const savedCandidates = [...adoptPorts];
      await this.stopTunUnlocked();
      return await this.startTunUnlocked(nodes, rules, tunSettings, { adoptCandidatePorts: savedCandidates });
    } finally {
      this.tunReloadActive = false;
      this.status.tunReloading = this.tunReloadPending;
      this.emitStatus();
    }
  }

  private async stopTunUnlocked(): Promise<CoreStatus> {
    this.stopTunBlindWindowSweep();
    const mode = this.tunMode;
    this.tunMode = 'none';
    this.tunClashApi = null;
    // Nothing is running any more, so the next reload must actually apply.
    this.tunConfigFingerprint = null;

    if (mode === 'helper' && this.helperAuth) {
      const auth = this.helperAuth;
      try {
        await this.requestTunHelper(auth, 'POST', '/stop', {}, 6000);
      } catch (error) {
        this.appendLog('tun-core', 'warn', `通知 TUN 助手退出失败: ${errorMessage(error)}`);
      }
      await this.waitForHelperExit(auth, 6000);
      this.appendLog('tun-core', 'info', 'TUN 助手已停止');
    } else if (mode === 'direct' && this.directTunChild) {
      const child = this.directTunChild;
      this.directTunChild = undefined;
      await terminateChild(child);
      await this.restoreWindowsForwarding();
      this.appendLog('tun-core', 'info', 'TUN 内核已停止');
    }

    if (mode !== 'none') {
      await this.flushSystemDnsCache();
    }

    this.helperAuth = undefined;
    this.macDirectDnsServer = undefined;
    this.adoptedProxyPorts = [];
    this.status.adoptedProxyPorts = [];
    this.stopLogTail();
    this.status.tunRunning = false;
    this.status.tunElevated = false;
    this.tunReloadPending = false;
    this.tunReloadActive = false;
    this.status.tunReloading = false;

    for (const stale of [this.statusFile, this.sessionFile, this.tunConfigPath]) {
      try {
        fs.rmSync(stale, { force: true });
      } catch {
        // ignore
      }
    }

    this.emitStatus();
    return this.getStatus();
  }

  // ---------------------------------------------------------------------------
  // Elevation
  // ---------------------------------------------------------------------------

  async checkIsAdmin(): Promise<boolean> {
    if (process.platform !== 'win32') {
      const getuid = (process as unknown as { getuid?: () => number }).getuid;
      const isRoot = typeof getuid === 'function' && getuid.call(process) === 0;
      this.adminCache = isRoot;
      this.status.isProcessAdmin = isRoot;
      return isRoot;
    }

    if (this.adminCache !== undefined) return this.adminCache;

    const script =
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent())' +
      '.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';

    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        15000
      );
      const isAdmin = /true/i.test(stdout.trim());
      this.adminCache = isAdmin;
      this.status.isProcessAdmin = isAdmin;
      return isAdmin;
    } catch (error) {
      this.appendLog('app', 'warn', `检测管理员权限失败: ${errorMessage(error)}`);
      this.adminCache = false;
      this.status.isProcessAdmin = false;
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Internals: TUN launch paths
  // ---------------------------------------------------------------------------

  private async startDirectTun(): Promise<void> {
    await this.suspendWindowsForwarding();
    let child: ChildProcess;
    try {
      child = this.spawnCore(['run', '-c', this.tunConfigPath], 'tun-core');
    } catch (error) {
      // Never leave the host's IP forwarding disabled when TUN fails to start.
      await this.restoreWindowsForwarding();
      throw error;
    }
    this.directTunChild = child;
    this.tunMode = 'direct';
    this.status.tunRunning = true;
    this.status.tunElevated = true;
    this.emitStatus();

    child.once('error', (error) => {
      if (this.directTunChild !== child) return;
      this.tunClashApi = null;
      this.status.tunError = errorMessage(error);
      this.appendLog('tun-core', 'error', `TUN 内核启动失败: ${errorMessage(error)}`);
    });

    child.once('exit', (code, signal) => {
      if (this.directTunChild !== child) return;
      this.directTunChild = undefined;
      this.tunMode = 'none';
      this.tunClashApi = null;
      this.status.tunRunning = false;
      this.status.tunElevated = false;
      if (!this.shuttingDown && code !== 0 && code !== null) {
        this.status.tunError = `TUN 内核退出 (code=${code}${signal ? `, signal=${signal}` : ''})`;
        this.appendLog('tun-core', 'error', this.status.tunError);
      } else {
        this.appendLog('tun-core', 'info', `TUN 内核已退出 (code=${code ?? 'null'})`);
      }
      this.emitStatus();
    });

    await delay(1200);
    if (child.exitCode !== null) {
      this.status.tunRunning = false;
      this.status.tunElevated = false;
      this.tunMode = 'none';
      this.tunClashApi = null;
      const detail = this.status.tunError ?? `TUN 内核退出 (code=${child.exitCode})`;
      this.status.tunError = detail;
      this.emitStatus();
      throw new Error(detail);
    }

    await this.flushSystemDnsCache();
  }

  private async flushSystemDnsCache(): Promise<void> {
    if (process.platform === 'win32') {
      try {
        await execFileAsync('ipconfig.exe', ['/flushdns'], 4000);
      } catch {
        // best-effort only
      }
      return;
    }
    if (process.platform === 'darwin') {
      await execFileAsync('dscacheutil', ['-flushcache'], 4000).catch(() => {});
      await execFileAsync('killall', ['-HUP', 'mDNSResponder'], 4000).catch(() => {});
      return;
    }
    if (process.platform === 'linux') {
      try {
        await execFileAsync('resolvectl', ['flush-caches'], 4000);
      } catch {
        await execFileAsync('systemd-resolve', ['--flush-caches'], 4000).catch(() => {});
      }
    }
  }

  /**
   * Direct-mode counterpart to `tun-helper.cjs`: temporarily suspend Windows IP
   * forwarding on active default-route interfaces (in memory-only `store=active`)
   * so outbound sockets do not loop back into `PrismXTUN`.
   */
  private async suspendWindowsForwarding(): Promise<void> {
    if (process.platform !== 'win32') return;
    const psScript = [
      "$idxs = Get-NetRoute -DestinationPrefix '0.0.0.0/0','::/0' -ErrorAction SilentlyContinue |",
      "  Where-Object { $_.InterfaceAlias -ne 'PrismXTUN' } |",
      '  Select-Object -ExpandProperty InterfaceIndex -Unique;',
      '$hits = @();',
      'foreach ($i in $idxs) {',
      '  Get-NetIPInterface -InterfaceIndex $i -ErrorAction SilentlyContinue |',
      "    Where-Object { $_.Forwarding -eq 'Enabled' } |",
      '    ForEach-Object {',
      '      $hits += [PSCustomObject]@{ index = [int]$_.InterfaceIndex; alias = [string]$_.InterfaceAlias; family = [string]$_.AddressFamily }',
      '    }',
      '};',
      "if ($hits.Count -gt 0) { ConvertTo-Json -InputObject @($hits) -Compress } else { '[]' }",
    ].join(' ');

    let raw = '';
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        5000
      );
      raw = stdout.trim();
    } catch {
      return;
    }

    if (!raw || raw === '[]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { index?: unknown; alias?: unknown; family?: unknown };
      const index = Number(rec.index);
      const alias = typeof rec.alias === 'string' && rec.alias ? rec.alias : `#${index}`;
      const family: 'ipv4' | 'ipv6' | null =
        rec.family === 'IPv6' ? 'ipv6' : rec.family === 'IPv4' ? 'ipv4' : null;
      if (!Number.isInteger(index) || index <= 0 || !family) continue;

      try {
        await execFileAsync(
          'netsh.exe',
          ['interface', family, 'set', 'interface', String(index), 'forwarding=disabled', 'store=active'],
          4000
        );
        if (!this.suspendedForwarding.some((e) => e.index === index && e.family === family)) {
          this.suspendedForwarding.push({ index, alias, family });
        }
        this.appendLog(
          'tun-core',
          'info',
          `已临时暂停 ${alias} (ifIndex=${index}) 的 ${family.toUpperCase()} 转发以避免 Windows TUN 路由环路`
        );
      } catch (err) {
        this.appendLog(
          'tun-core',
          'warn',
          `暂停 ${alias} 的 ${family.toUpperCase()} 转发失败: ${errorMessage(err)}`
        );
      }
    }
  }

  private async restoreWindowsForwarding(): Promise<void> {
    if (process.platform !== 'win32' || this.suspendedForwarding.length === 0) return;
    const entries = this.suspendedForwarding.splice(0, this.suspendedForwarding.length);
    for (const entry of entries) {
      try {
        await execFileAsync(
          'netsh.exe',
          ['interface', entry.family, 'set', 'interface', String(entry.index), 'forwarding=enabled', 'store=active'],
          4000
        );
        this.appendLog(
          'tun-core',
          'info',
          `已恢复 ${entry.alias} (ifIndex=${entry.index}) 的 ${entry.family.toUpperCase()} 转发`
        );
      } catch {
        // best-effort only
      }
    }
  }

  private async detectMacUpstreamDns(): Promise<string | undefined> {
    if (process.platform !== 'darwin') return undefined;
    const scutilBin = fs.existsSync('/usr/sbin/scutil') ? '/usr/sbin/scutil' : 'scutil';
    try {
      const { stdout } = await execFileAsync(scutilBin, ['--dns'], 4000);
      return parseMacScutilDirectDns(stdout);
    } catch {
      return undefined;
    }
  }

  private async startElevatedTun(): Promise<void> {
    const helperPath = path.join(this.scriptsDir, 'tun-helper.cjs');
    if (!fs.existsSync(helperPath)) {
      throw new Error(
        `未找到 TUN 助手脚本 ${helperPath}；请确认 scripts/tun-helper.cjs 已随应用打包`
      );
    }

    const perfProfile = this.currentPerformanceProfile();
    const token = crypto.randomBytes(32).toString('hex');
    const session = {
      token,
      parentPid: process.pid,
      singboxPath: this.singboxPath,
      configPath: this.tunConfigPath,
      logPath: this.tunLogPath,
      statusFile: this.statusFile,
      singboxEnv: buildSingboxMemoryEnv(perfProfile, 'tun'),
      ...(process.platform === 'darwin'
        ? {
            macTunDns: TUN_DNS_ADDRESS,
            macDnsBackupPath: path.join(this.userDataDir, 'mac-dns-backup.json'),
          }
        : {}),
    };

    // Clear leftovers before the helper starts publishing.
    for (const stale of [this.statusFile, this.tunLogPath]) {
      try {
        fs.rmSync(stale, { force: true });
      } catch {
        // ignore
      }
    }
    this.logTailOffset = 0;
    writeJsonAtomic(this.sessionFile, session);

    await this.launchElevatedHelper(helperPath, this.sessionFile);

    let payload: TunStatusFilePayload;
    try {
      payload = await this.waitForTunStatusFile(this.tunStartTimeoutMs);
    } catch (error) {
      try {
        fs.rmSync(this.sessionFile, { force: true });
      } catch {
        // ignore
      }
      const detail = errorMessage(error);
      this.status.tunError = detail;
      this.status.tunRunning = false;
      this.emitStatus();
      throw new Error(`TUN 助手启动失败: ${detail}`);
    }

    const port = payload.port as number;
    const auth: TunHelperAuth = { port, token };

    try {
      await this.requestTunHelper(auth, 'GET', '/status', undefined, 8000);
    } catch (error) {
      const detail = errorMessage(error);
      try {
        await this.requestTunHelper(auth, 'POST', '/stop', {}, 3000);
      } catch {
        // ignore
      }
      try {
        fs.rmSync(this.sessionFile, { force: true });
      } catch {
        // ignore
      }
      this.status.tunError = detail;
      this.status.tunRunning = false;
      this.emitStatus();
      throw new Error(`TUN 助手状态检查失败: ${detail}`);
    }

    this.helperAuth = auth;
    this.tunMode = 'helper';
    this.status.tunRunning = true;
    this.status.tunElevated = true;
    this.status.tunError = undefined;
    this.appendLog('tun-core', 'info', `TUN 助手已接管 (pid=${payload.pid ?? 'unknown'}, port=${port})`);
    this.startLogTail();
    await this.flushSystemDnsCache();
    this.emitStatus();
  }

  private async launchElevatedHelper(helperPath: string, sessionPath: string): Promise<void> {
    const nodeExe = await this.findNodeExe();

    if (process.platform === 'win32') {
      return this.launchElevatedHelperWindows(helperPath, sessionPath, nodeExe);
    }
    if (process.platform === 'darwin') {
      return this.launchElevatedHelperMac(helperPath, sessionPath, nodeExe);
    }
    return this.launchElevatedHelperLinux(helperPath, sessionPath, nodeExe);
  }

  /** Windows: UAC prompt through PowerShell `-Verb RunAs`. */
  private async launchElevatedHelperWindows(
    helperPath: string,
    sessionPath: string,
    nodeExe: string | null
  ): Promise<void> {
    const script = nodeExe
      ? this.buildNodeLauncherScript(nodeExe, helperPath, sessionPath)
      : this.buildCmdLauncherScript(helperPath, sessionPath);

    writeFileAtomic(this.launcherPs1Path, script);
    try {
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.launcherPs1Path],
        120000
      );
    } catch (error) {
      const enriched = error as Error & { stderr?: string };
      const detail = (enriched.stderr && enriched.stderr.trim()) || errorMessage(error);
      throw new Error(`无法启动提权进程（可能取消了 UAC 授权）: ${detail}`);
    }
  }

  /**
   * macOS: `osascript ... with administrator privileges` runs the tiny shell launcher as
   * root. The launcher backgrounds the helper with its stdio redirected to /dev/null so
   * the AppleScript returns immediately and `waitForTunStatusFile` owns the wait.
   */
  private async launchElevatedHelperMac(
    helperPath: string,
    sessionPath: string,
    nodeExe: string | null
  ): Promise<void> {
    writeExecutableScript(
      this.launcherShPath,
      this.buildShellLauncherScript(nodeExe, helperPath, sessionPath)
    );

    const shellCommand = `/bin/sh ${SingboxManager.shQuote(this.launcherShPath)}`;
    const appleScript =
      `do shell script ${SingboxManager.appleScriptQuote(shellCommand)} with administrator privileges`;

    try {
      await execFileAsync('osascript', ['-e', appleScript], 120000);
    } catch (error) {
      const enriched = error as Error & { stderr?: string; stdout?: string };
      const detail =
        (enriched.stderr && enriched.stderr.trim()) ||
        (enriched.stdout && enriched.stdout.trim()) ||
        errorMessage(error);
      if (/user cancell?ed|-128/i.test(detail)) {
        throw new Error(`已取消管理员授权，TUN 无法启动: ${detail}`);
      }
      throw new Error(`无法启动提权进程（可能取消了管理员授权）: ${detail}`);
    }
  }

  /** Linux: `pkexec` (polkit) runs the shell launcher as root, which backgrounds the helper. */
  private async launchElevatedHelperLinux(
    helperPath: string,
    sessionPath: string,
    nodeExe: string | null
  ): Promise<void> {
    const pkexec = await findExecutable('pkexec', [
      '/usr/bin/pkexec',
      '/bin/pkexec',
      '/usr/local/bin/pkexec',
    ]);
    if (!pkexec) {
      throw new Error(
        '未找到 pkexec（polkit），无法以管理员权限启动 TUN 助手；请安装 polkit，或直接以 root 身份运行本应用'
      );
    }

    writeExecutableScript(
      this.launcherShPath,
      this.buildShellLauncherScript(nodeExe, helperPath, sessionPath)
    );

    try {
      await execFileAsync(pkexec, ['/bin/sh', this.launcherShPath], 120000);
    } catch (error) {
      const enriched = error as Error & { stderr?: string; stdout?: string; code?: unknown };
      const detail =
        (enriched.stderr && enriched.stderr.trim()) ||
        (enriched.stdout && enriched.stdout.trim()) ||
        errorMessage(error);
      const exitCode = typeof enriched.code === 'number' ? enriched.code : undefined;
      if (exitCode === 126) {
        throw new Error(`已取消管理员授权（pkexec 被拒绝），TUN 无法启动: ${detail}`);
      }
      if (exitCode === 127) {
        throw new Error(`pkexec 未获授权启动 TUN 助手（请检查 polkit 策略）: ${detail}`);
      }
      throw new Error(`无法启动提权进程（pkexec 提权失败）: ${detail}`);
    }
  }

  private async findNodeExe(): Promise<string | null> {
    const candidates: string[] = [];

    if (process.platform === 'win32') {
      try {
        const { stdout } = await execFileAsync('where.exe', ['node.exe'], 8000);
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && /node\.exe$/i.test(trimmed)) candidates.push(trimmed);
        }
      } catch {
        // where.exe failed; fall back to well-known install locations
      }

      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      candidates.push(path.join(programFiles, 'nodejs', 'node.exe'));
      candidates.push(path.join(programFilesX86, 'nodejs', 'node.exe'));
      if (process.env.LOCALAPPDATA) {
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
      }
    } else {
      try {
        const { stdout } = await execFileAsync('which', ['node'], 8000);
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && path.isAbsolute(trimmed)) candidates.push(trimmed);
        }
      } catch {
        // `which` is missing; the well-known POSIX locations below cover it
      }
      candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
    }

    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
    return null;
  }

  private static psQuote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
  }

  /** POSIX single-quoting: safe for any path, including spaces, quotes and `$`. */
  private static shQuote(value: string): string {
    return shQuote(value);
  }

  /** Wrap a shell command in an AppleScript string literal for `do shell script`. */
  private static appleScriptQuote(value: string): string {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  /** Prefer a real node.exe so no env juggling is needed inside the elevated process. */
  private buildNodeLauncherScript(nodeExe: string, helperPath: string, sessionPath: string): string {
    const quote = SingboxManager.psQuote;
    const maxOldSpace = this.currentPerformanceProfile().tunHelperMaxOldSpaceMb;
    const argList = `${quote(`--max-old-space-size=${maxOldSpace}`)}, ${quote(`"${helperPath}"`)}, ${quote(`"${sessionPath}"`)}`;
    return [
      '$ErrorActionPreference = "Stop"',
      `Start-Process -FilePath ${quote(nodeExe)} -ArgumentList ${argList} -Verb RunAs -WindowStyle Hidden`,
      '',
    ].join('\r\n');
  }

  /**
   * Fallback when node.exe is missing: Start-Process cannot inject env vars, so a tiny
   * .bat wrapper sets ELECTRON_RUN_AS_NODE=1 and re-executes the Electron binary as node.
   */
  private buildCmdLauncherScript(helperPath: string, sessionPath: string): string {
    const quote = SingboxManager.psQuote;
    const maxOldSpace = this.currentPerformanceProfile().tunHelperMaxOldSpaceMb;
    const batLines = [
      '@echo off',
      'set ELECTRON_RUN_AS_NODE=1',
      `set NODE_OPTIONS=--max-old-space-size=${maxOldSpace}`,
      `"${process.execPath}" "${helperPath}" "${sessionPath}"`,
      '',
    ];
    writeFileAtomic(this.launcherBatPath, batLines.join('\r\n'));

    return [
      '$ErrorActionPreference = "Stop"',
      `Start-Process -FilePath $env:ComSpec -ArgumentList '/d', '/c', ${quote(`"${this.launcherBatPath}"`)} -Verb RunAs -WindowStyle Hidden`,
      '',
    ].join('\r\n');
  }

  /**
   * POSIX launcher used by the macOS / Linux elevation paths. Delegates to
   * {@link buildPosixShellLauncherScript} so double-fork/setsid detachment
   * survives `osascript`/`pkexec` session teardown and preserves startup logs.
   */
  private buildShellLauncherScript(
    nodeExe: string | null,
    helperPath: string,
    sessionPath: string
  ): string {
    return buildPosixShellLauncherScript({
      nodeExe,
      execPath: process.execPath,
      helperPath,
      sessionPath,
      logPath: this.tunLogPath,
      statusFile: this.statusFile,
      platform: process.platform,
    });
  }

  private readTunLogTail(maxChars = 350): string {
    try {
      if (!fs.existsSync(this.tunLogPath)) return '';
      // Only read the last 8 KB: a TUN log can grow to hundreds of MB and the
      // start-failure path (which calls this) must stay cheap.
      const stat = fs.statSync(this.tunLogPath);
      const maxBytes = 8 * 1024;
      const start = Math.max(0, stat.size - maxBytes);
      const length = Math.min(stat.size, maxBytes);
      if (length <= 0) return '';
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(this.tunLogPath, 'r');
      try {
        fs.readSync(fd, buffer, 0, length, start);
      } finally {
        fs.closeSync(fd);
      }
      let raw = buffer.toString('utf8');
      if (start > 0) {
        // Drop the partial first line caused by seeking into the middle.
        const firstNewline = raw.indexOf('\n');
        raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
      }
      const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) return '';
      const tail = lines.slice(-6).join(' | ');
      return tail.length > maxChars ? tail.slice(-maxChars) : tail;
    } catch {
      return '';
    }
  }

  private async waitForTunStatusFile(timeoutMs: number): Promise<TunStatusFilePayload> {
    const deadline = Date.now() + timeoutMs;
    let lastDetail = '';

    while (Date.now() < deadline) {
      if (fs.existsSync(this.statusFile)) {
        let raw = '';
        try {
          // Windows can briefly lock the helper's freshly written status file
          // (EBUSY) or remove it between `existsSync` and the read (ENOENT).
          // Treat both as "not published yet" instead of aborting the start.
          raw = fs.readFileSync(this.statusFile, 'utf8').trim();
        } catch {
          raw = '';
        }
        if (raw) {
          let parsed: TunStatusFilePayload;
          try {
            parsed = JSON.parse(raw) as TunStatusFilePayload;
          } catch {
            // The helper may be mid-write; retry on the next tick.
            parsed = {};
          }
          if (typeof parsed.error === 'string' && parsed.error) {
            lastDetail = parsed.error;
            throw new Error(lastDetail);
          }
          if (typeof parsed.port === 'number' && parsed.port > 0) {
            return parsed;
          }
        }
      }
      await delay(200);
    }

    const sessionExists = fs.existsSync(this.sessionFile);
    const logTail = this.readTunLogTail();
    const isMacDmgOrTranslocated =
      process.platform === 'darwin' &&
      (process.execPath.includes('/AppTranslocation/') || process.execPath.includes('/Volumes/'));
    let message =
      lastDetail ||
      `等待 TUN 助手状态文件超时 (${timeoutMs}ms)` +
        (sessionExists ? '，提权进程可能未能启动' : '');
    if (logTail) {
      message += ` | 日志: ${logTail}`;
    }
    if (isMacDmgOrTranslocated) {
      message +=
        '（检测到应用正从 DMG 镜像或临时隔离路径运行，请先将 PrismX.app 拖入「应用程序 /Applications」文件夹，并执行 xattr -cr /Applications/PrismX.app 后重新打开）';
    }
    throw new Error(message);
  }

  private async waitForHelperExit(auth: TunHelperAuth, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.requestTunHelper(auth, 'GET', '/status', undefined, 1000);
      } catch {
        return; // connection refused -> helper is gone
      }
      await delay(200);
    }
  }

  /**
   * `POST /reload` with a bounded retry for the one refusal the helper marks as
   * retryable: the previous core had not exited yet, so the helper refused to
   * start a second one on top of it. That refusal is correct -- two sing-box
   * processes would share PrismXTUN -- but the tunnel stays down until the
   * reload lands, so back off briefly instead of surfacing a dead end.
   *
   * The request timeout is deliberately generous: the helper may legitimately
   * spend ~8s waiting for the old core before it aborts.
   */
  private async reloadHelperWithRetry(auth: TunHelperAuth): Promise<void> {
    const attempts = 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.requestTunHelper<{ ok?: boolean }>(auth, 'POST', '/reload', {}, 25_000);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('"retryable":true') || attempt >= attempts) throw err;
        const backoffMs = 600 * attempt;
        this.appendLog(
          'tun-core',
          'warn',
          `旧内核尚未退出，${backoffMs}ms 后重试热重载（第 ${attempt + 1}/${attempts} 次）`
        );
        await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }

  private requestTunHelper<T = unknown>(
    auth: TunHelperAuth,
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    timeoutMs = 8000
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      let settled = false;

      const finish = (run: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        run();
      };

      const headers: Record<string, string> = {
        'X-Tun-Token': auth.token,
        Accept: 'application/json',
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }

      const request = http.request(
        {
          host: '127.0.0.1',
          port: auth.port,
          path: pathname,
          method,
          timeout: timeoutMs,
          headers,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            const statusCode = response.statusCode ?? 0;
            if (statusCode >= 400) {
              finish(() =>
                reject(new Error(`TUN 助手 ${pathname} 返回 HTTP ${statusCode}: ${text.slice(0, 200)}`))
              );
              return;
            }
            if (!text) {
              finish(() => resolve(undefined as T));
              return;
            }
            try {
              finish(() => resolve(JSON.parse(text) as T));
            } catch {
              finish(() => resolve(text as unknown as T));
            }
          });
          response.on('error', (error) => finish(() => reject(error)));
        }
      );

      request.on('error', (error) => finish(() => reject(error)));
      request.on('timeout', () => request.destroy(new Error(`TUN 助手请求超时 (${pathname})`)));

      const timer = setTimeout(() => {
        request.destroy(new Error(`TUN 助手请求超时 (${pathname})`));
      }, timeoutMs + 500);
      timer.unref?.();

      if (payload) request.write(payload);
      request.end();
    });
  }

  // ---------------------------------------------------------------------------
  // Internals: processes, configs, logs
  // ---------------------------------------------------------------------------

  private ensureSingbox(): void {
    if (!fs.existsSync(this.singboxPath)) {
      this.status.singboxAvailable = false;
      this.emitStatus();
      throw new Error(`sing-box 不存在: ${this.singboxPath}（请执行 npm run download:singbox）`);
    }
    this.status.singboxAvailable = true;
  }

  private async validateConfig(configPath: string): Promise<void> {
    try {
      const { stdout, stderr } = await execFileAsync(
        this.singboxPath,
        ['check', '-c', configPath],
        CONFIG_CHECK_TIMEOUT_MS
      );
      const output = `${stdout}\n${stderr}`.trim();
      if (output) this.appendLog('app', 'info', `sing-box check: ${output.split(/\r?\n/)[0]}`);
      this.appendLog('app', 'info', `配置校验通过: ${path.basename(configPath)}`);
    } catch (error) {
      const enriched = error as Error & { stdout?: string; stderr?: string };
      const detail = [enriched.stderr, enriched.stdout, errorMessage(error)]
        .filter((part): part is string => Boolean(part && String(part).trim()))
        .map((part) => String(part).trim())
        .join(' | ');
      this.appendLog('app', 'error', `配置校验失败: ${detail}`);
      throw new Error(`sing-box 配置校验失败: ${detail}`);
    }
  }

  private currentPerformanceProfile(): RuntimePerformanceProfile {
    if (this.getPerformanceProfileCallback) {
      return this.getPerformanceProfileCallback();
    }
    return resolveRuntimePerformanceProfile(undefined, {
      totalMemBytes: os.totalmem(),
      cpuCount: Math.max(1, os.cpus()?.length || 1),
    });
  }

  /**
   * Notifies the core manager whether any UI window is currently visible.
   * When hidden to the tray, the TUN log tail slows to 10s so idle wakeups
   * and disk stats drop to near-zero; showing a window drains immediately.
   */
  setUiVisible(visible: boolean): void {
    const next = Boolean(visible);
    if (this.uiVisible === next) return;
    this.uiVisible = next;
    if (this.logTailTimer) {
      this.startLogTail();
    }
  }

  private spawnCore(args: string[], source: LogEntry['source']): ChildProcess {
    this.appendLog(source, 'info', `启动: ${path.basename(this.singboxPath)} ${args.join(' ')}`);
    const role = source === 'tun-core' ? 'tun' : 'browser';
    const goMemEnv = buildSingboxMemoryEnv(this.currentPerformanceProfile(), role);
    const child = spawn(this.singboxPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...goMemEnv },
    });

    attachLineReader(child.stdout, (line) => {
      this.appendLog(source, classifyLogLine(line), line);
    });
    attachLineReader(child.stderr, (line) => {
      this.appendLog(source, classifyLogLine(line), line);
    });

    return child;
  }

  private async waitForPorts(ports: number[], timeoutMs: number, child?: ChildProcess): Promise<void> {
    const unique = [...new Set(ports.filter((port) => Number.isInteger(port) && port > 0 && port < 65536))];
    if (unique.length === 0) {
      await delay(300);
      return;
    }

    // For large subscriptions (e.g. 120+ nodes), probing every port sequentially can
    // exceed the timeout. Check representative ports (first, middle, last) in parallel.
    const sample = unique.length <= 8
      ? unique
      : [...new Set([unique[0], unique[1], unique[Math.floor(unique.length / 2)], unique[unique.length - 1]])];

    const deadline = Date.now() + timeoutMs;
    const pending = new Set(sample);

    while (pending.size > 0) {
      if (child && (this.browserChild !== child || child.exitCode !== null)) {
        throw new Error('浏览器内核启动过程中意外退出');
      }
      const checking = [...pending];
      const results = await Promise.all(checking.map((port) => isPortOpen(port)));
      checking.forEach((port, idx) => {
        if (results[idx]) pending.delete(port);
      });
      if (pending.size === 0) return;
      if (Date.now() >= deadline) {
        throw new Error(`本地代理端口未监听: ${[...pending].join(', ')}`);
      }
      await delay(120);
    }
  }

  private startLogTail(): void {
    this.stopLogTail();
    void this.drainTunLog();
    const intervalMs = this.uiVisible ? 2000 : 10_000;
    const timer = setInterval(() => {
      void this.drainTunLog();
    }, intervalMs);
    timer.unref?.();
    this.logTailTimer = timer;
  }

  private stopLogTail(): void {
    if (this.logTailTimer) {
      clearInterval(this.logTailTimer);
      this.logTailTimer = undefined;
    }
  }

  /** The elevated helper owns the log file; mirror new lines asynchronously into the ring buffer. */
  private async drainTunLog(): Promise<void> {
    if (this.logTailInFlight) return;
    this.logTailInFlight = true;
    try {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(this.tunLogPath);
      } catch {
        return;
      }
      if (stat.size < this.logTailOffset) this.logTailOffset = 0;
      if (stat.size <= this.logTailOffset) return;

      const maxReadBytes = 64 * 1024;
      const startedSkipping = stat.size - this.logTailOffset > maxReadBytes;
      // If the backlog is larger than the per-tick budget, skip old data
      // instead of reading megabytes into memory; the newest 64 KB is what matters.
      const start = startedSkipping
        ? stat.size - maxReadBytes
        : this.logTailOffset;
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      const handle = await fs.promises.open(this.tunLogPath, 'r');
      let bytesRead = 0;
      try {
        const res = await handle.read(buffer, 0, length, start);
        bytesRead = res.bytesRead;
      } finally {
        await handle.close();
      }
      if (bytesRead <= 0) return;
      const slice = bytesRead < length ? buffer.subarray(0, bytesRead) : buffer;

      let contentStart = 0;
      if (startedSkipping) {
        const firstNewline = slice.indexOf(0x0a);
        if (firstNewline < 0) {
          this.logTailOffset = start;
          return;
        }
        contentStart = firstNewline + 1;
      }
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < contentStart) {
        if (startedSkipping) this.logTailOffset = start + contentStart;
        return;
      }

      const chunk = slice.subarray(contentStart, lastNewline).toString('utf8');
      this.logTailOffset = start + lastNewline + 1;

      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) this.appendLog('tun-core', classifyLogLine(trimmed), trimmed);
      }
    } catch {
      // log tailing is best effort
    } finally {
      this.logTailInFlight = false;
    }
  }

  private appendLog(source: LogEntry['source'], level: LogEntry['level'], message: string): void {
    const entry: LogEntry = {
      id: this.nextLogId,
      timestamp: new Date().toISOString(),
      source,
      level,
      message,
    };
    this.nextLogId += 1;

    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }

    try {
      this.onLogCallback?.(entry);
    } catch {
      // a broken listener must never break core management
    }

    if (source === 'tun-core' && /forwarding is enabled on/i.test(message)) {
      this.handleForwardingLoopWarning();
    }
  }

  /**
   * Repairs the Windows "forwarding enabled -> TUN loop" state when sing-box
   * reports it.
   *
   * With IP forwarding enabled on the egress adapter, Windows ignores the
   * outbound's interface binding: sing-box's own dials are routed back into
   * PrismXTUN and the machine loses the network a few seconds after the tunnel
   * looked healthy. The guard runs before every start, but a cold boot can bring
   * the Wi-Fi adapter up (with forwarding enabled) *after* that, and then this
   * warning is the only signal. Re-apply the guard instead of only telling the
   * user to restart the tunnel.
   */
  private handleForwardingLoopWarning(): void {
    if (process.platform !== 'win32') return;
    // sing-box repeats the warning per adapter and per family.
    const now = Date.now();
    if (now - this.forwardingGuardAt < 45_000) return;
    this.forwardingGuardAt = now;
    const auth = this.helperAuth;
    void (async () => {
      try {
        if (this.tunMode === 'helper' && auth) {
          await this.requestTunHelper<{ disabled?: number }>(auth, 'POST', '/forwarding', {}, 12_000);
        } else if (this.tunMode === 'direct') {
          await this.suspendWindowsForwarding();
        } else {
          return;
        }
        this.appendLog(
          'tun-core',
          'info',
          '检测到 Windows 网卡转发导致 TUN 回环，已自动关闭相关网卡的 IP 转发',
        );
      } catch (err) {
        this.appendLog('tun-core', 'warn', `自动关闭网卡转发失败: ${errorMessage(err)}`);
      }
    })();
  }

  private stopTunBlindWindowSweep(): void {
    this.tunGeneration += 1;
    if (this.blindWindowTimer) {
      clearTimeout(this.blindWindowTimer);
      this.blindWindowTimer = undefined;
    }
  }

  /**
   * Works around sing-box's Windows startup `isLocalSource` interface-cache
   * race: for the first ~1-15s after `PrismXTUN` is created, `InterfaceFinder`
   * may not yet contain `172.19.0.1`, causing `sing-box` to skip process lookup
   * (`processPath == ""`) and pin early long-lived sockets (WeChat, Edge,
   * Chrome) onto `route.final`.
   *
   * Polls `/connections` briefly after start/reload; once process lookup comes
   * online (a non-loopback TUN connection carries `processPath`), closes ONLY
   * those blind-window empty-process connections so apps reconnect cleanly onto
   * their configured per-app outbounds.
   */
  private startTunBlindWindowSweep(endpoint: ClashApiEndpoint): void {
    this.stopTunBlindWindowSweep();
    if (process.platform !== 'win32') return;

    const generation = this.tunGeneration;
    const startedAtMs = Date.now();
    const pollIntervalMs = 1500;
    const maxDurationMs = 35_000;
    let followupScheduled = false;

    const scheduleNext = (delayMs: number): void => {
      if (this.tunGeneration !== generation || this.shuttingDown) return;
      const timer = setTimeout(() => {
        if (this.blindWindowTimer === timer) {
          this.blindWindowTimer = undefined;
        }
        void runTick();
      }, delayMs);
      timer.unref?.();
      this.blindWindowTimer = timer;
    };

    const runTick = async (): Promise<void> => {
      if (
        this.tunGeneration !== generation ||
        this.shuttingDown ||
        !this.status.tunRunning ||
        !this.tunClashApi ||
        this.tunClashApi.port !== endpoint.port
      ) {
        return;
      }

      const elapsed = Date.now() - startedAtMs;
      const rawConnections = await this.clashApiClient.fetchRawConnections(endpoint).catch(() => null);
      if (this.tunGeneration !== generation || this.shuttingDown) return;

      if (rawConnections) {
        const inspection = inspectTunBlindWindowConnections(rawConnections, {
          startedAtMs,
          maxWindowMs: maxDurationMs,
        });
        if (inspection.processLookupReady) {
          if (inspection.emptyProcessConnectionIds.length > 0) {
            await Promise.all(
              inspection.emptyProcessConnectionIds.map((id) =>
                this.clashApiClient.closeConnection(endpoint, id).catch(() => {})
              )
            );
            this.appendLog(
              'tun-core',
              'info',
              `TUN 进程识别就绪，已自动重置 ${inspection.emptyProcessConnectionIds.length} 条启动盲窗期未识别进程连接`
            );
          }
          if (!followupScheduled) {
            followupScheduled = true;
            scheduleNext(2500);
          }
          return;
        }
      }

      if (elapsed + pollIntervalMs <= maxDurationMs) {
        scheduleNext(pollIntervalMs);
      }
    };

    scheduleNext(2500);
  }

  private emitStatus(): void {
    try {
      this.onStatusChangeCallback?.(this.getStatus());
    } catch {
      // a broken listener must never break core management
    }
  }
}

export default SingboxManager;
