import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiAgentSettings,
  AiSkill,
  AiTaskRecord,
  AiUsageStats,
  AppRouteRule,
  AssetAuditAction,
  AssetAuditEntry,
  BookmarkItem,
  BrowserProfile,
  BrowserSettings,
  HistoryItem,
  InstalledExtension,
  ProfileFingerprintOverrides,
  ProxyAsset,
  ProxyAssetHealth,
  ProxyAssetProtocol,
  ProxyAssetStatus,
  ProxyNode,
  SessionSnapshot,
  SessionTabRecord,
  StealthOsProfile,
  Subscription,
  TunSettings,
} from '../../shared/types';
import { isValidSearchEngineId } from '../../shared/searchEngines';
import { defaultTunStackFor, resolveTunStack } from '../../shared/tunStack';

export interface PersistedState {
  nodes: ProxyNode[];
  subscriptions: Subscription[];
  appRules: AppRouteRule[];
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  extensions: InstalledExtension[];
  tunSettings: TunSettings;
  browserSettings: BrowserSettings;
  aiSettings: AiAgentSettings;
  aiSkills: AiSkill[];
  aiTasks: AiTaskRecord[];
  aiStats: AiUsageStats;
  profiles: BrowserProfile[];
  proxyAssets: ProxyAsset[];
  assetAudit: AssetAuditEntry[];
  session: SessionSnapshot | null;
}

export interface StateSecretCodec {
  encrypt: (plaintext: string) => string;
  decrypt: (ciphertext: string) => string;
}

export interface StateStoreOptions {
  /** File name inside `userDataDir`. Defaults to `state.json`. */
  fileName?: string;
  /** Sink for non-fatal warnings (missing/corrupt state file). Defaults to `console.warn`. */
  onWarn?: (message: string) => void;
  /** Optional OS-backed secret cipher (`safeStorage` on Electron). */
  secretCodec?: StateSecretCodec;
}

/**
 * How a mutating method flushes to disk:
 *  - `true`: synchronous atomic write before returning (durable across exit);
 *  - `'debounced'`: coalesced async write via {@link StateStore.schedulePersist};
 *  - `false`: leave the write to the caller.
 */
export type StatePersistMode = boolean | 'debounced';

const DEFAULT_FILE_NAME = 'state.json';
const ENCRYPTED_PREFIX = 'enc:v1:';

/** Fresh default TUN settings (never share a single object between call sites). */
export function createDefaultTunSettings(platform: NodeJS.Platform = process.platform): TunSettings {
  return {
    enabled: false,
    defaultOutbound: 'direct',
    strictRoute: false,
    stack: defaultTunStackFor(platform),
    dnsMode: 'fakeip',
    // 9000 is sing-box's textbook value, but on Windows + gVisor it cost ~5x
    // throughput in the field (every >1500B packet got retransmitted); 1500
    // matches the real path MTU everywhere a laptop actually runs.
    mtu: platform === 'win32' ? 1500 : 9000,
    stackMigrated: true,
    stackUserChosen: false,
    autoHealthCheckMinutes: 5,
    ipv4OnlyDns: true,
    blockQuicOnProxy: true,
    bypassCn: false,
    localDnsForCn: true,
    restoreOnLaunch: true,
    adoptProxyPorts: true,
  };
}

/** Fresh default AI Agent control & CDP settings. */
export function createDefaultAiSettings(): AiAgentSettings {
  return {
    apiEnabled: true,
    apiPort: 19222,
    requireAuth: true,
    authToken: crypto.randomBytes(16).toString('hex'),
    cdpEnabled: true,
    cdpPort: 9222,
    highlightActions: true,
  };
}

export function createDefaultAiSkills(): AiSkill[] {
  const now = Date.now();
  return [
    {
      id: 'skill_multi_ip_check',
      name: '多地区出口 IP 巡检',
      description: '在多个国家/节点同时打开 IP 检测接口并抓取各出口真实地理位置与 ASN 信息。',
      builtIn: true,
      defaultTargets: ['direct'],
      steps: [
        { type: 'navigate', url: 'https://api.ip.sb/geoip' },
        { type: 'snapshot' },
      ],
      createdAt: now,
      runCount: 0,
    },
    {
      id: 'skill_multi_region_search',
      name: '多地区搜索结果对比',
      description: '使用不同国家节点并发访问搜索引擎并提取结构化 Markdown 快照，对比地区差异。',
      builtIn: true,
      defaultTargets: ['direct'],
      variables: [{ key: 'query', label: '搜索关键词', defaultValue: 'AI browser' }],
      steps: [
        { type: 'navigate', url: 'https://www.bing.com/search?q={{query}}' },
        { type: 'snapshot' },
      ],
      createdAt: now,
      runCount: 0,
    },
    {
      id: 'skill_clean_page_audit',
      name: '独立身份网页 AI 体检',
      description: '以指定 IP 身份打开任意网页，提取交互元素引用 (@e1..@eN) 与正文摘要。',
      builtIn: true,
      defaultTargets: ['direct'],
      variables: [{ key: 'url', label: '目标网址', defaultValue: 'https://httpbin.org/ip' }],
      steps: [
        { type: 'navigate', url: '{{url}}' },
        { type: 'snapshot' },
      ],
      createdAt: now,
      runCount: 0,
    },
  ];
}

export function createDefaultAiStats(): AiUsageStats {
  return {
    totalTasks: 0,
    totalActions: 0,
    tokensSaved: 0,
    tokensUsed: 0,
    secondsSaved: 0,
  };
}

export function createDefaultBrowserSettings(): BrowserSettings {
  return {
    searchEngine: 'bing',
    customSearchUrl: '',
    alignLocaleWithExit: false,
    subscriptionAutoRefreshMinutes: 0,
    fingerprintProtectionByDefault: false,
    ultimateStealthMode: false,
    stealthOsProfile: 'auto',
    uiLanguage: 'zh-CN',
    autoLaunch: false,
    autoLaunchMinimized: false,
    autoCheckUpdates: true,
    autoDownloadUpdates: false,
    keepRunningInBackground: true,
    startupBehavior: 'restore',
    siteZoom: {},
    webrtcMode: 'proxy-only',
    performanceMode: 'auto',
    releaseWindowInTray: true,
  };
}

/** Fresh default persisted state. */
export function createDefaultState(): PersistedState {
  return {
    nodes: [],
    subscriptions: [],
    appRules: [],
    bookmarks: [],
    history: [],
    extensions: [],
    tunSettings: createDefaultTunSettings(),
    browserSettings: createDefaultBrowserSettings(),
    aiSettings: createDefaultAiSettings(),
    aiSkills: createDefaultAiSkills(),
    aiTasks: [],
    aiStats: createDefaultAiStats(),
    profiles: [],
    proxyAssets: [],
    assetAudit: [],
    session: null,
  };
}

function clone<T>(value: T): T {
  // Native structuredClone is ~3x faster and allocates far less GC churn than
  // JSON.parse(JSON.stringify(...)) on large 400+ KB state snapshots.
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function hasId(value: unknown): boolean {
  return isRecord(value) && typeof value['id'] === 'string' && value['id'].length > 0;
}

/** Keep only well-formed entries, warning about anything that was dropped. */
function sanitizeArray<T>(
  value: unknown,
  label: string,
  warn: (message: string) => void,
): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    warn(`Ignoring malformed "${label}" (expected an array, got ${typeof value}).`);
    return [];
  }
  const kept = value.filter(hasId) as T[];
  const dropped = value.length - kept.length;
  if (dropped > 0) {
    warn(`Dropped ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} from "${label}".`);
  }
  return kept;
}

function sanitizeTunSettings(
  value: unknown,
  platform: NodeJS.Platform = process.platform
): TunSettings {
  const defaults = createDefaultTunSettings(platform);
  if (!isRecord(value)) return defaults;

  const defaultOutbound =
    typeof value['defaultOutbound'] === 'string' && value['defaultOutbound'].length > 0
      ? value['defaultOutbound']
      : defaults.defaultOutbound;

  const stackUserChosen = value['stackUserChosen'] === true;
  // Legacy states forced gVisor everywhere for the Win11 fix; re-default per platform and
  // never override a stack the user picked explicitly (see `resolveTunStack`).
  const stack = resolveTunStack({
    savedStack: value['stack'],
    migrated: value['stackMigrated'] === true,
    userChosen: stackUserChosen,
    platform,
  });

  const rawInterval = value['autoHealthCheckMinutes'];
  const parsedInterval = typeof rawInterval === 'number' ? rawInterval : Number(rawInterval);
  const autoHealthCheckMinutes =
    rawInterval !== undefined && Number.isFinite(parsedInterval) && parsedInterval === 0
      ? 0
      : Number.isFinite(parsedInterval) && parsedInterval > 0
        ? Math.min(120, Math.max(1, Math.round(parsedInterval)))
        : defaults.autoHealthCheckMinutes;

  return {
    enabled: typeof value['enabled'] === 'boolean' ? value['enabled'] : defaults.enabled,
    defaultOutbound,
    strictRoute:
      typeof value['strictRoute'] === 'boolean' ? value['strictRoute'] : defaults.strictRoute,
    dnsMode: value['dnsMode'] === 'real-ip' ? 'real-ip' : defaults.dnsMode,
    stack,
    stackMigrated: true,
    stackUserChosen,
    autoHealthCheckMinutes,
    ipv4OnlyDns:
      typeof value['ipv4OnlyDns'] === 'boolean' ? value['ipv4OnlyDns'] : defaults.ipv4OnlyDns,
    blockQuicOnProxy:
      typeof value['blockQuicOnProxy'] === 'boolean'
        ? value['blockQuicOnProxy']
        : defaults.blockQuicOnProxy,
    bypassCn: typeof value['bypassCn'] === 'boolean' ? value['bypassCn'] : defaults.bypassCn,
    localDnsForCn:
      typeof value['localDnsForCn'] === 'boolean'
        ? value['localDnsForCn']
        : defaults.localDnsForCn,
    mtu: (() => {
      const raw = value['mtu'];
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) && n >= 1280 && n <= 9000 ? Math.round(n) : defaults.mtu;
    })(),
    restoreOnLaunch:
      typeof value['restoreOnLaunch'] === 'boolean'
        ? value['restoreOnLaunch']
        : defaults.restoreOnLaunch,
    adoptProxyPorts:
      typeof value['adoptProxyPorts'] === 'boolean'
        ? value['adoptProxyPorts']
        : defaults.adoptProxyPorts,
  };
}

function sanitizePort(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return fallback;
  return n;
}

function sanitizeAiSettings(value: unknown): AiAgentSettings {
  const defaults = createDefaultAiSettings();
  if (!isRecord(value)) return defaults;

  const requireAuth =
    typeof value['requireAuth'] === 'boolean' ? value['requireAuth'] : defaults.requireAuth;
  const rawToken = typeof value['authToken'] === 'string' ? value['authToken'].trim() : '';
  const authToken = rawToken || (requireAuth ? crypto.randomBytes(16).toString('hex') : '');

  return {
    apiEnabled: typeof value['apiEnabled'] === 'boolean' ? value['apiEnabled'] : defaults.apiEnabled,
    apiPort: sanitizePort(value['apiPort'], defaults.apiPort),
    requireAuth,
    authToken,
    cdpEnabled: typeof value['cdpEnabled'] === 'boolean' ? value['cdpEnabled'] : defaults.cdpEnabled,
    cdpPort: sanitizePort(value['cdpPort'], defaults.cdpPort),
    highlightActions:
      typeof value['highlightActions'] === 'boolean'
        ? value['highlightActions']
        : defaults.highlightActions,
  };
}

function sanitizeBrowserSettings(value: unknown): BrowserSettings {
  const defaults = createDefaultBrowserSettings();
  if (!isRecord(value)) return defaults;
  const searchEngine = isValidSearchEngineId(value['searchEngine'])
    ? value['searchEngine']
    : defaults.searchEngine;
  const customSearchUrl =
    typeof value['customSearchUrl'] === 'string'
      ? value['customSearchUrl'].trim()
      : defaults.customSearchUrl;
  const alignLocaleWithExit =
    typeof value['alignLocaleWithExit'] === 'boolean'
      ? value['alignLocaleWithExit']
      : defaults.alignLocaleWithExit;
  const rawSubInterval = value['subscriptionAutoRefreshMinutes'];
  const parsedSubInterval =
    typeof rawSubInterval === 'number' ? rawSubInterval : Number(rawSubInterval);
  const subscriptionAutoRefreshMinutes =
    rawSubInterval !== undefined && Number.isFinite(parsedSubInterval)
      ? parsedSubInterval <= 0
        ? 0
        : Math.min(7 * 24 * 60, Math.max(15, Math.round(parsedSubInterval)))
      : defaults.subscriptionAutoRefreshMinutes;
  const fingerprintProtectionByDefault =
    typeof value['fingerprintProtectionByDefault'] === 'boolean'
      ? value['fingerprintProtectionByDefault']
      : defaults.fingerprintProtectionByDefault;
  const ultimateStealthMode =
    typeof value['ultimateStealthMode'] === 'boolean'
      ? value['ultimateStealthMode']
      : defaults.ultimateStealthMode;
  const rawStealthOs = value['stealthOsProfile'];
  const stealthOsProfile: StealthOsProfile =
    rawStealthOs === 'auto' ||
    rawStealthOs === 'host' ||
    rawStealthOs === 'linux' ||
    rawStealthOs === 'win' ||
    rawStealthOs === 'mac'
      ? rawStealthOs
      : (defaults.stealthOsProfile ?? 'auto');
  const uiLanguage =
    value['uiLanguage'] === 'en-US' || value['uiLanguage'] === 'zh-CN'
      ? value['uiLanguage']
      : defaults.uiLanguage;
  const autoLaunch =
    typeof value['autoLaunch'] === 'boolean' ? value['autoLaunch'] : defaults.autoLaunch;
  const autoLaunchMinimized =
    typeof value['autoLaunchMinimized'] === 'boolean'
      ? value['autoLaunchMinimized']
      : defaults.autoLaunchMinimized;
  const autoCheckUpdates =
    typeof value['autoCheckUpdates'] === 'boolean'
      ? value['autoCheckUpdates']
      : defaults.autoCheckUpdates;
  const autoDownloadUpdates =
    typeof value['autoDownloadUpdates'] === 'boolean'
      ? value['autoDownloadUpdates']
      : defaults.autoDownloadUpdates;
  const keepRunningInBackground =
    typeof value['keepRunningInBackground'] === 'boolean'
      ? value['keepRunningInBackground']
      : defaults.keepRunningInBackground;
  const startupBehavior: BrowserSettings['startupBehavior'] =
    value['startupBehavior'] === 'new-tab' || value['startupBehavior'] === 'restore'
      ? value['startupBehavior']
      : (defaults.startupBehavior ?? 'restore');
  const webrtcMode: BrowserSettings['webrtcMode'] =
    value['webrtcMode'] === 'real' || value['webrtcMode'] === 'proxy-only'
      ? value['webrtcMode']
      : (defaults.webrtcMode ?? 'proxy-only');
  const rawPerfMode = value['performanceMode'];
  const performanceMode: BrowserSettings['performanceMode'] =
    rawPerfMode === 'auto' || rawPerfMode === 'balanced' || rawPerfMode === 'lite'
      ? rawPerfMode
      : (defaults.performanceMode ?? 'auto');
  const hardwareAcceleration =
    typeof value['hardwareAcceleration'] === 'boolean' ? value['hardwareAcceleration'] : undefined;
  const rawTabSleep = value['tabSleepMinutes'];
  const parsedTabSleep =
    typeof rawTabSleep === 'number' ? rawTabSleep : typeof rawTabSleep === 'string' && rawTabSleep.trim() !== '' ? Number(rawTabSleep) : NaN;
  const tabSleepMinutes =
    Number.isFinite(parsedTabSleep)
      ? parsedTabSleep <= 0
        ? 0
        : Math.min(240, Math.max(1, Math.round(parsedTabSleep)))
      : undefined;
  const releaseWindowInTray =
    typeof value['releaseWindowInTray'] === 'boolean'
      ? value['releaseWindowInTray']
      : (defaults.releaseWindowInTray ?? true);
  const siteZoom: Record<string, number> = {};
  if (isRecord(value['siteZoom'])) {
    let count = 0;
    for (const [origin, raw] of Object.entries(value['siteZoom'])) {
      if (count >= 300) break;
      if (!origin || origin.length > 200 || !/^https?:\/\//i.test(origin)) continue;
      const zoom = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(zoom)) continue;
      siteZoom[origin] = Math.min(2, Math.max(0.5, Math.round(zoom * 100) / 100));
      count += 1;
    }
  }
  return {
    searchEngine,
    customSearchUrl,
    alignLocaleWithExit,
    subscriptionAutoRefreshMinutes,
    fingerprintProtectionByDefault,
    ultimateStealthMode,
    stealthOsProfile,
    uiLanguage,
    autoLaunch,
    autoLaunchMinimized,
    autoCheckUpdates,
    autoDownloadUpdates,
    keepRunningInBackground,
    startupBehavior,
    siteZoom,
    webrtcMode,
    performanceMode,
    releaseWindowInTray,
    ...(typeof hardwareAcceleration === 'boolean' ? { hardwareAcceleration } : {}),
    ...(typeof tabSleepMinutes === 'number' ? { tabSleepMinutes } : {}),
  };
}

function sanitizeAiStats(value: unknown): AiUsageStats {
  const defaults = createDefaultAiStats();
  if (!isRecord(value)) return defaults;
  const nonNeg = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  return {
    totalTasks: nonNeg(value['totalTasks']),
    totalActions: nonNeg(value['totalActions']),
    tokensSaved: nonNeg(value['tokensSaved']),
    tokensUsed: nonNeg(value['tokensUsed']),
    secondsSaved: nonNeg(value['secondsSaved']),
  };
}

const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PARTITION_RE = /^persist:tab-[A-Za-z0-9_-]{1,80}$/;
const SESSION_DENY_URL_RE = /^(javascript|data|file|chrome):/i;

const ASSET_PROTOCOLS = new Set<ProxyAssetProtocol>([
  'socks',
  'http',
  'shadowsocks',
  'vmess',
  'vless',
  'trojan',
  'hysteria2',
]);
const ASSET_STATUSES = new Set<ProxyAssetStatus>(['active', 'paused', 'dead', 'expired']);

function sanitizeAssetHealth(value: unknown): ProxyAssetHealth | undefined {
  if (!isRecord(value)) return undefined;
  const health: ProxyAssetHealth = {};
  const latency = typeof value['latencyMs'] === 'number' ? value['latencyMs'] : NaN;
  if (Number.isFinite(latency) && latency >= 0 && latency <= 600000) {
    health.latencyMs = Math.round(latency);
  }
  const exitIp = typeof value['exitIp'] === 'string' ? value['exitIp'].trim() : '';
  if (exitIp) health.exitIp = exitIp.slice(0, 64);
  const exitLocation = typeof value['exitLocation'] === 'string' ? value['exitLocation'].trim() : '';
  if (exitLocation) health.exitLocation = exitLocation.slice(0, 120);
  if (typeof value['lastCheckedAt'] === 'number' && value['lastCheckedAt'] > 0) {
    health.lastCheckedAt = value['lastCheckedAt'];
  }
  const successRate = typeof value['successRate'] === 'number' ? value['successRate'] : NaN;
  if (Number.isFinite(successRate)) {
    health.successRate = Math.min(100, Math.max(0, Math.round(successRate * 100) / 100));
  }
  const failures = typeof value['consecutiveFailures'] === 'number' ? value['consecutiveFailures'] : NaN;
  if (Number.isFinite(failures) && failures >= 0) health.consecutiveFailures = Math.round(failures);
  const lastError = typeof value['lastError'] === 'string' ? value['lastError'].trim() : '';
  if (lastError) health.lastError = lastError.slice(0, 300);
  return Object.keys(health).length > 0 ? health : undefined;
}

function sanitizeProxyAssets(value: unknown, warn: (message: string) => void): ProxyAsset[] {
  const entries = sanitizeArray<ProxyAsset>(value, 'proxyAssets', warn);
  const seen = new Set<string>();
  const result: ProxyAsset[] = [];
  let dropped = 0;

  for (const entry of entries) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const server = typeof entry.server === 'string' ? entry.server.trim().toLowerCase() : '';
    const port = Number(entry.port);
    const protocol = ASSET_PROTOCOLS.has(entry.protocol) ? entry.protocol : null;
    if (
      !PROFILE_ID_RE.test(id) ||
      seen.has(id) ||
      !protocol ||
      !server ||
      server.length > 255 ||
      !Number.isInteger(port) ||
      port <= 0 ||
      port > 65535
    ) {
      dropped += 1;
      continue;
    }
    seen.add(id);
    const rawUri = typeof entry.rawUri === 'string' && entry.rawUri.length > 0
      ? entry.rawUri.slice(0, 8192)
      : undefined;
    const status: ProxyAssetStatus = ASSET_STATUSES.has(entry.status) ? entry.status : 'active';
    const localPort = Number(entry.localPort);
    const sessionSeq = typeof entry.sessionSeq === 'number' && entry.sessionSeq >= 0
      ? Math.round(entry.sessionSeq)
      : 0;
    const maxConcurrency = typeof entry.maxConcurrency === 'number' && entry.maxConcurrency > 0
      ? Math.min(64, Math.round(entry.maxConcurrency))
      : undefined;
    const stickyMinutes = typeof entry.stickyMinutes === 'number' && entry.stickyMinutes > 0
      ? Math.min(24 * 60, Math.round(entry.stickyMinutes))
      : undefined;
    const health = sanitizeAssetHealth(entry.health);
    result.push({
      id,
      name: (typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id).slice(0, 120),
      protocol,
      server,
      port,
      ...(typeof entry.username === 'string' && entry.username
        ? { username: entry.username.slice(0, 512) }
        : {}),
      ...(typeof entry.password === 'string' && entry.password
        ? { password: entry.password.slice(0, 512) }
        : {}),
      ...(rawUri ? { rawUri } : {}),
      ...(typeof entry.sessionTemplate === 'string' && entry.sessionTemplate.trim()
        ? { sessionTemplate: entry.sessionTemplate.trim().slice(0, 512) }
        : {}),
      ...(typeof entry.sessionId === 'string' && entry.sessionId.trim()
        ? { sessionId: entry.sessionId.trim().slice(0, 128) }
        : {}),
      sessionSeq,
      ...(typeof entry.region === 'string' && /^[A-Za-z]{2}$/.test(entry.region.trim())
        ? { region: entry.region.trim().toUpperCase() }
        : {}),
      ...(typeof entry.extractUrl === 'string' && /^https?:\/\//i.test(entry.extractUrl.trim())
        ? { extractUrl: entry.extractUrl.trim().slice(0, 2048) }
        : {}),
      ...(stickyMinutes ? { stickyMinutes } : {}),
      ...(typeof entry.autoRotate === 'boolean' ? { autoRotate: entry.autoRotate } : {}),
      ...(typeof entry.rotateOnFailure === 'boolean'
        ? { rotateOnFailure: entry.rotateOnFailure }
        : {}),
      ...(typeof entry.lastRotatedAt === 'number' && entry.lastRotatedAt > 0
        ? { lastRotatedAt: entry.lastRotatedAt }
        : {}),
      ...(maxConcurrency ? { maxConcurrency } : {}),
      ...(typeof entry.expiresAt === 'number' && entry.expiresAt > 0
        ? { expiresAt: entry.expiresAt }
        : {}),
      ...(typeof entry.costLabel === 'string' && entry.costLabel.trim()
        ? { costLabel: entry.costLabel.trim().slice(0, 80) }
        : {}),
      ...(typeof entry.note === 'string' && entry.note.trim()
        ? { note: entry.note.trim().slice(0, 400) }
        : {}),
      status,
      ...(Number.isInteger(localPort) && localPort >= 1024 && localPort <= 65535
        ? { localPort }
        : {}),
      ...(health ? { health } : {}),
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
      ...(typeof entry.updatedAt === 'number' ? { updatedAt: entry.updatedAt } : {}),
    });
    if (result.length >= 2000) break;
  }

  if (dropped > 0) {
    warn(`Dropped ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} from "proxyAssets".`);
  }
  return result;
}

const ASSET_AUDIT_ACTIONS = new Set<AssetAuditAction>([
  'rotate',
  'auto-rotate',
  'failure-rotate',
  'rotate-failed',
  'test',
  'bind',
  'create',
  'delete',
  'pause',
  'resume',
  'expire',
]);

/** Keeps the newest 500 audit entries, dropping anything malformed. */
function sanitizeAssetAudit(value: unknown): AssetAuditEntry[] {
  if (!Array.isArray(value)) return [];
  const out: AssetAuditEntry[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const assetId = typeof raw['assetId'] === 'string' ? raw['assetId'].trim() : '';
    const action = ASSET_AUDIT_ACTIONS.has(raw['action'] as AssetAuditAction)
      ? (raw['action'] as AssetAuditAction)
      : null;
    if (!assetId || !action) continue;
    out.push({
      id: typeof raw['id'] === 'number' && raw['id'] > 0 ? Math.round(raw['id']) : out.length + 1,
      at: typeof raw['at'] === 'number' && raw['at'] > 0 ? raw['at'] : Date.now(),
      assetId: assetId.slice(0, 64),
      assetName:
        typeof raw['assetName'] === 'string' && raw['assetName'].trim()
          ? raw['assetName'].trim().slice(0, 120)
          : assetId,
      action,
      ok: raw['ok'] !== false,
      ...(typeof raw['profileId'] === 'string' ? { profileId: raw['profileId'].slice(0, 64) } : {}),
      ...(typeof raw['profileName'] === 'string'
        ? { profileName: raw['profileName'].slice(0, 120) }
        : {}),
      ...(typeof raw['tabId'] === 'string' ? { tabId: raw['tabId'].slice(0, 64) } : {}),
      ...(typeof raw['detail'] === 'string' ? { detail: raw['detail'].slice(0, 300) } : {}),
    });
    if (out.length >= 500) break;
  }
  return out;
}

function sanitizeProfileFingerprint(value: unknown): ProfileFingerprintOverrides | undefined {
  if (!isRecord(value)) return undefined;
  const overrides: ProfileFingerprintOverrides = {};
  if (typeof value['canvasNoise'] === 'boolean') overrides.canvasNoise = value['canvasNoise'];
  const webglVendor = typeof value['webglVendor'] === 'string' ? value['webglVendor'].trim() : '';
  if (webglVendor) overrides.webglVendor = webglVendor.slice(0, 160);
  const webglRenderer = typeof value['webglRenderer'] === 'string' ? value['webglRenderer'].trim() : '';
  if (webglRenderer) overrides.webglRenderer = webglRenderer.slice(0, 200);
  const timezone = typeof value['timezone'] === 'string' ? value['timezone'].trim() : '';
  if (timezone) overrides.timezone = timezone.slice(0, 64);
  const acceptLanguage = typeof value['acceptLanguage'] === 'string'
    ? value['acceptLanguage'].trim()
    : '';
  if (acceptLanguage) overrides.acceptLanguage = acceptLanguage.slice(0, 120);
  if (value['webrtc'] === 'proxy-only' || value['webrtc'] === 'real') {
    overrides.webrtc = value['webrtc'];
  }
  const hw = typeof value['hardwareConcurrency'] === 'number' ? value['hardwareConcurrency'] : NaN;
  if (Number.isInteger(hw) && hw >= 2 && hw <= 32) overrides.hardwareConcurrency = hw;
  const dm = typeof value['deviceMemory'] === 'number' ? value['deviceMemory'] : NaN;
  if ([2, 4, 8, 16].includes(dm)) overrides.deviceMemory = dm;
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function sanitizeProfiles(value: unknown, warn: (message: string) => void): BrowserProfile[] {
  const entries = sanitizeArray<BrowserProfile>(value, 'profiles', warn);
  const seenIds = new Set<string>();
  const result: BrowserProfile[] = [];
  let dropped = 0;
  for (const entry of entries) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!PROFILE_ID_RE.test(id) || seenIds.has(id)) {
      dropped += 1;
      continue;
    }
    seenIds.add(id);
    const partitionRaw = typeof entry.partition === 'string' ? entry.partition.trim() : '';
    const partition = PARTITION_RE.test(partitionRaw)
      ? partitionRaw
      : `persist:tab-${id.replace(/^prof_/, '')}`;
    const nodeId = typeof entry.nodeId === 'string' && entry.nodeId.trim()
      ? entry.nodeId.trim().slice(0, 120)
      : 'direct';
    const zoom = typeof entry.zoomFactor === 'number' && Number.isFinite(entry.zoomFactor)
      ? Math.min(2, Math.max(0.5, Math.round(entry.zoomFactor * 100) / 100))
      : undefined;
    const color = typeof entry.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(entry.color.trim())
      ? entry.color.trim()
      : undefined;
    const fingerprint = sanitizeProfileFingerprint(entry.fingerprint);
    result.push({
      id,
      name: (typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id).slice(0, 80),
      ...(typeof entry.group === 'string' && entry.group.trim()
        ? { group: entry.group.trim().slice(0, 48) }
        : {}),
      ...(typeof entry.note === 'string' && entry.note.trim()
        ? { note: entry.note.trim().slice(0, 400) }
        : {}),
      ...(color ? { color } : {}),
      nodeId,
      partition,
      fingerprintProtection: Boolean(entry.fingerprintProtection),
      ...(zoom !== undefined ? { zoomFactor: zoom } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
      ...(typeof entry.lastUsedAt === 'number' ? { lastUsedAt: entry.lastUsedAt } : {}),
      ...(typeof entry.runCount === 'number' && entry.runCount >= 0
        ? { runCount: Math.round(entry.runCount) }
        : {}),
    });
    if (result.length >= 500) break;
  }
  if (dropped > 0) warn(`Dropped ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} from "profiles".`);
  return result;
}

function sanitizeSession(value: unknown): SessionSnapshot | null {
  if (!isRecord(value)) return null;
  const rawTabs = Array.isArray(value['tabs']) ? value['tabs'] : [];
  const tabs: SessionTabRecord[] = [];
  for (const raw of rawTabs) {
    if (!isRecord(raw)) continue;
    const url = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
    if (!url || url.length > 4096) continue;
    if (SESSION_DENY_URL_RE.test(url)) continue;
    if (!/^(https?:\/\/|about:home$)/i.test(url)) continue;
    const partitionRaw = typeof raw['partition'] === 'string' ? raw['partition'].trim() : '';
    tabs.push({
      url,
      title: typeof raw['title'] === 'string' ? raw['title'].slice(0, 300) : url,
      nodeId: typeof raw['nodeId'] === 'string' && raw['nodeId'].trim()
        ? raw['nodeId'].trim().slice(0, 120)
        : 'direct',
      ...(PARTITION_RE.test(partitionRaw) ? { partition: partitionRaw } : {}),
      ...(typeof raw['fingerprintProtection'] === 'boolean'
        ? { fingerprintProtection: raw['fingerprintProtection'] }
        : {}),
      ...(typeof raw['zoomFactor'] === 'number' && Number.isFinite(raw['zoomFactor'])
        ? { zoomFactor: Math.min(2, Math.max(0.5, Math.round(raw['zoomFactor'] * 100) / 100)) }
        : {}),
      ...(typeof raw['profileId'] === 'string' && PROFILE_ID_RE.test(raw['profileId'])
        ? { profileId: raw['profileId'] }
        : {}),
    });
    if (tabs.length >= 25) break;
  }
  if (tabs.length === 0) return null;
  const rawIndex = typeof value['activeIndex'] === 'number' ? value['activeIndex'] : 0;
  return {
    tabs,
    activeIndex: Math.min(Math.max(0, Math.round(rawIndex)), tabs.length - 1),
    savedAt: typeof value['savedAt'] === 'number' ? value['savedAt'] : Date.now(),
  };
}

/**
 * Small JSON-file backed store for all user-visible application state.
 *
 * Writes are atomic: the payload is written to a sibling `.tmp` file first and
 * then renamed over `state.json`, so a crash mid-write never leaves a truncated
 * state file behind.
 *
 * Getters expose the live in-memory collections so callers can mutate a list and
 * then call {@link save} once; use {@link getSnapshot} when a detached copy is
 * needed (e.g. to send over IPC).
 */
function encryptSecretValue(
  value: unknown,
  codec: StateSecretCodec,
  cache?: Map<string, string>,
): unknown {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith(ENCRYPTED_PREFIX)) {
    return value;
  }
  const cached = cache?.get(value);
  if (cached) {
    return cached;
  }
  try {
    const encrypted = `${ENCRYPTED_PREFIX}${codec.encrypt(value)}`;
    if (cache) {
      if (cache.size > 10000) cache.clear();
      cache.set(value, encrypted);
    }
    return encrypted;
  } catch {
    return value;
  }
}

function decryptSecretValue(
  value: unknown,
  codec: StateSecretCodec,
  warn: (message: string) => void,
  cache?: Map<string, string>,
): unknown {
  if (typeof value !== 'string' || !value.startsWith(ENCRYPTED_PREFIX)) {
    return value;
  }
  try {
    const plaintext = codec.decrypt(value.slice(ENCRYPTED_PREFIX.length));
    if (cache && plaintext.length > 0) {
      if (cache.size > 10000) cache.clear();
      cache.set(plaintext, value);
    }
    return plaintext;
  } catch (error) {
    // Never destroy data: keep the ciphertext so the next persist writes it back
    // unchanged. Overwriting with '' would silently erase the user's credentials.
    warn(
      `Failed to decrypt persisted secret (${errorMessage(error)}); keeping the encrypted ` +
        'value intact. Re-enter the affected credentials (node / subscription) if they stop working.'
    );
    return value;
  }
}

function transformNodeSecrets(
  node: ProxyNode,
  fn: (value: unknown) => unknown,
): ProxyNode {
  // A node has secrets both at the top level (`rawUri`) and inside its sing-box
  // outbound (`password` / `uuid` / `private_key`, plus nested obfs/REALITY keys).
  // Clone only those paths instead of serializing the whole node.
  const copy: ProxyNode = { ...node };
  if (typeof node.rawUri === 'string') {
    copy.rawUri = String(fn(node.rawUri) ?? '');
  }
  const outbound = node.singboxOutbound;
  if (outbound && typeof outbound === 'object') {
    const nextOutbound = { ...outbound };
    if (typeof outbound['password'] === 'string') {
      nextOutbound['password'] = fn(outbound['password']);
    }
    if (typeof outbound['uuid'] === 'string') {
      nextOutbound['uuid'] = fn(outbound['uuid']);
    }
    if (typeof outbound['private_key'] === 'string') {
      nextOutbound['private_key'] = fn(outbound['private_key']);
    }
    const obfs = outbound['obfs'];
    if (isRecord(obfs) && typeof obfs['password'] === 'string') {
      nextOutbound['obfs'] = { ...obfs, password: fn(obfs['password']) };
    }
    const tls = outbound['tls'];
    if (
      isRecord(tls) &&
      isRecord(tls['reality']) &&
      typeof tls['reality']['public_key'] === 'string'
    ) {
      nextOutbound['tls'] = {
        ...tls,
        reality: { ...tls['reality'], public_key: fn(tls['reality']['public_key']) },
      };
    }
    copy.singboxOutbound = nextOutbound;
  }
  return copy;
}

function transformStateSecrets(
  state: PersistedState,
  mode: 'encrypt' | 'decrypt',
  codec: StateSecretCodec,
  warn: (message: string) => void,
  cache?: Map<string, string>,
): PersistedState {
  const fn = (val: unknown): unknown =>
    mode === 'encrypt'
      ? encryptSecretValue(val, codec, cache)
      : decryptSecretValue(val, codec, warn, cache);

  // Shallow-copy the top level and rebuild only the branches that carry secrets.
  // A full `JSON.parse(JSON.stringify(state))` deep-cloned every history entry,
  // bookmark and audit record on every single write.
  const copy: PersistedState = { ...state };

  if (state.aiSettings && typeof state.aiSettings.authToken === 'string') {
    copy.aiSettings = {
      ...state.aiSettings,
      authToken: String(fn(state.aiSettings.authToken) ?? ''),
    };
  }
  if (Array.isArray(state.subscriptions)) {
    copy.subscriptions = state.subscriptions.map((sub) => {
      if (!sub || typeof sub.url !== 'string') return sub;
      return { ...sub, url: String(fn(sub.url) ?? '') };
    });
  }
  if (Array.isArray(state.nodes)) {
    copy.nodes = state.nodes.map((node) => (node ? transformNodeSecrets(node, fn) : node));
  }
  // Proxy assets hold the same kind of credentials as nodes (residential gateways
  // embed user:pass in the URL), so they must be encrypted at rest as well.
  if (Array.isArray(state.proxyAssets)) {
    copy.proxyAssets = state.proxyAssets.map((asset) => {
      if (!asset) return asset;
      let next = asset;
      if (typeof asset.password === 'string') {
        next = { ...next, password: String(fn(asset.password) ?? '') };
      }
      if (typeof asset.rawUri === 'string') {
        next = { ...next, rawUri: String(fn(asset.rawUri) ?? '') };
      }
      return next;
    });
  }
  return copy;
}

export class StateStore {
  private readonly userDataDir: string;
  private readonly statePath: string;
  private readonly warn: (message: string) => void;
  private readonly secretCodec?: StateSecretCodec;

  private state: PersistedState = createDefaultState();
  private loaded = false;
  private persistTimer: NodeJS.Timeout | null = null;
  /** In-flight single-flight async write; concurrent requests coalesce onto it. */
  private asyncWrite: Promise<void> | null = null;
  /** Set when a persist request arrived while an async write was in flight. */
  private asyncQueued = false;
  /** Bumped by every write so a superseded async pass drops its stale payload. */
  private writeGeneration = 0;
  private readonly encryptedSecretCache = new Map<string, string>();

  constructor(userDataDir: string, options: StateStoreOptions = {}) {
    const fileName = options.fileName ?? DEFAULT_FILE_NAME;
    this.userDataDir = userDataDir;
    this.statePath = path.join(userDataDir, fileName);
    this.warn = options.onWarn ?? ((message: string) => console.warn(`[storage] ${message}`));
    this.secretCodec = options.secretCodec;
  }

  /** Absolute path of `state.json`. */
  getStatePath(): string {
    return this.statePath;
  }

  /** Absolute path of the user data directory passed to the constructor. */
  getUserDataDir(): string {
    return this.userDataDir;
  }

  /** True once {@link load} has run to completion (successfully or not). */
  isLoaded(): boolean {
    return this.loaded;
  }

  /** True when a state file currently exists on disk. */
  exists(): boolean {
    try {
      return fs.existsSync(this.statePath);
    } catch {
      return false;
    }
  }

  /**
   * Read `state.json` from disk into memory.
   *
   * A missing file, an empty file, unreadable content or invalid JSON are all
   * non-fatal: a warning is logged and the store falls back to defaults. The
   * bad file is left untouched on disk so it can be inspected/salvaged.
   */
  load(): PersistedState {
    this.loaded = true;

    if (!this.exists()) {
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (error) {
      this.warn(
        `Could not read ${this.statePath} (${errorMessage(error)}); starting from defaults.`,
      );
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    // Strip a leading UTF-8 BOM (e.g. from Windows PowerShell's `-Encoding UTF8`)
    // so hand-edited state files load cleanly instead of falling back to defaults.
    raw = raw.replace(/^\uFEFF/, '');

    if (raw.trim().length === 0) {
      this.quarantineUnreadableState(`${this.statePath} 为空`);
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      this.quarantineUnreadableState(
        `${this.statePath} 不是合法 JSON（${errorMessage(error)}）`,
      );
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    if (!isRecord(parsed)) {
      this.quarantineUnreadableState(`${this.statePath} 不是 JSON 对象`);
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    const loadedSkills = sanitizeArray<AiSkill>(parsed['aiSkills'], 'aiSkills', this.warn);
    const defaultSkills = createDefaultAiSkills();
    const existingIds = new Set(loadedSkills.map((s) => s.id));
    for (const def of defaultSkills) {
      if (!existingIds.has(def.id)) {
        loadedSkills.push(def);
      }
    }

    const loadedTunSettings = sanitizeTunSettings(parsed['tunSettings']);
    const savedStack = (parsed['tunSettings'] as { stack?: unknown } | undefined)?.stack;
    if (typeof savedStack === 'string' && savedStack !== loadedTunSettings.stack) {
      // Be explicit about the one-time platform re-default so a changed TUN behaviour is
      // never a silent surprise (macOS/Linux move from the forced gVisor to the system stack).
      this.warn(
        `TUN 协议栈已按当前平台调整为 ${loadedTunSettings.stack}（原 ${savedStack}）：` +
          'macOS/Linux 上内核栈通常更快，Windows 继续使用 gVisor 规避 Win11 卡顿。可在「软件分流」里手动改回。',
      );
    }

    this.state = {
      nodes: sanitizeArray<ProxyNode>(parsed['nodes'], 'nodes', this.warn),
      subscriptions: sanitizeArray<Subscription>(
        parsed['subscriptions'],
        'subscriptions',
        this.warn,
      ),
      appRules: sanitizeArray<AppRouteRule>(parsed['appRules'], 'appRules', this.warn),
      bookmarks: sanitizeArray<BookmarkItem>(parsed['bookmarks'], 'bookmarks', this.warn),
      history: sanitizeArray<HistoryItem>(parsed['history'], 'history', this.warn),
      extensions: sanitizeArray<InstalledExtension>(parsed['extensions'], 'extensions', this.warn),
      tunSettings: loadedTunSettings,
      browserSettings: sanitizeBrowserSettings(parsed['browserSettings']),
      aiSettings: sanitizeAiSettings(parsed['aiSettings']),
      aiSkills: loadedSkills,
      aiTasks: sanitizeArray<AiTaskRecord>(parsed['aiTasks'], 'aiTasks', this.warn).slice(0, 100),
      aiStats: sanitizeAiStats(parsed['aiStats']),
      profiles: sanitizeProfiles(parsed['profiles'], this.warn),
      proxyAssets: sanitizeProxyAssets(parsed['proxyAssets'], this.warn),
      assetAudit: sanitizeAssetAudit(parsed['assetAudit']),
      session: sanitizeSession(parsed['session']),
    };

    if (this.secretCodec) {
      this.state = transformStateSecrets(
        this.state,
        'decrypt',
        this.secretCodec,
        this.warn,
        this.encryptedSecretCache,
      );
    }

    return this.getSnapshot();
  }

  /**
   * Merge an optional partial state into memory and persist it atomically.
   *
   * @returns A detached snapshot of the state as written to disk.
   */
  save(partial?: Partial<PersistedState>): PersistedState {
    if (partial) {
      if (partial.nodes !== undefined) this.state.nodes = partial.nodes;
      if (partial.subscriptions !== undefined) this.state.subscriptions = partial.subscriptions;
      if (partial.appRules !== undefined) this.state.appRules = partial.appRules;
      if (partial.bookmarks !== undefined) this.state.bookmarks = partial.bookmarks;
      if (partial.history !== undefined) this.state.history = partial.history;
      if (partial.extensions !== undefined) this.state.extensions = partial.extensions;
      if (partial.tunSettings !== undefined) {
        this.state.tunSettings = sanitizeTunSettings({
          ...this.state.tunSettings,
          ...partial.tunSettings,
        });
      }
      if (partial.browserSettings !== undefined) {
        this.state.browserSettings = sanitizeBrowserSettings({
          ...this.state.browserSettings,
          ...partial.browserSettings,
        });
      }
      if (partial.aiSettings !== undefined) {
        this.state.aiSettings = sanitizeAiSettings({
          ...this.state.aiSettings,
          ...partial.aiSettings,
        });
      }
      if (partial.aiSkills !== undefined) this.state.aiSkills = partial.aiSkills;
      if (partial.aiTasks !== undefined) this.state.aiTasks = partial.aiTasks;
      if (partial.aiStats !== undefined) this.state.aiStats = sanitizeAiStats(partial.aiStats);
      if (partial.profiles !== undefined) {
        this.state.profiles = sanitizeProfiles(partial.profiles, this.warn);
      }
      if (partial.proxyAssets !== undefined) {
        this.state.proxyAssets = sanitizeProxyAssets(partial.proxyAssets, this.warn);
      }
      if (partial.assetAudit !== undefined) {
        this.state.assetAudit = sanitizeAssetAudit(partial.assetAudit);
      }
      if (partial.session !== undefined) {
        this.state.session = partial.session === null ? null : sanitizeSession(partial.session);
      }
    }

    this.persist();
    this.loaded = true;
    return this.getSnapshot();
  }

  /** Detached deep copy of the persisted state. */
  getSnapshot(): PersistedState {
    return clone(this.state);
  }

  getNodes(): ProxyNode[] {
    return this.state.nodes;
  }

  setNodes(nodes: ProxyNode[], persist = true): ProxyNode[] {
    this.state.nodes = nodes;
    if (persist) this.persist();
    return this.state.nodes;
  }

  getSubscriptions(): Subscription[] {
    return this.state.subscriptions;
  }

  setSubscriptions(subscriptions: Subscription[], persist = true): Subscription[] {
    this.state.subscriptions = subscriptions;
    if (persist) this.persist();
    return this.state.subscriptions;
  }

  getAppRules(): AppRouteRule[] {
    return this.state.appRules;
  }

  setAppRules(appRules: AppRouteRule[], persist = true): AppRouteRule[] {
    this.state.appRules = appRules;
    if (persist) this.persist();
    return this.state.appRules;
  }

  getTunSettings(): TunSettings {
    return this.state.tunSettings;
  }

  /** Merge a patch into the current TUN settings (optionally persisting it). */
  setTunSettings(patch: Partial<TunSettings>, persist = true): TunSettings {
    const merged = { ...this.state.tunSettings, ...patch };
    // Picking a stack is an explicit choice: platform re-defaulting must never undo it.
    if (patch.stack !== undefined) merged.stackUserChosen = true;
    this.state.tunSettings = sanitizeTunSettings(merged);
    if (persist) this.persist();
    return this.state.tunSettings;
  }

  getBrowserSettings(): BrowserSettings {
    return this.state.browserSettings;
  }

  /**
   * Merge a browser-settings patch.
   *
   * Settings are rare but must survive an immediate reload (and an app quit), so
   * the default stays synchronous; high-frequency callers can pass `'debounced'`
   * to use the coalescing async queue instead.
   */
  setBrowserSettings(
    patch: Partial<BrowserSettings>,
    persist: StatePersistMode = true,
  ): BrowserSettings {
    this.state.browserSettings = sanitizeBrowserSettings({ ...this.state.browserSettings, ...patch });
    this.persistOrSchedule(persist);
    return this.state.browserSettings;
  }

  getBookmarks(): BookmarkItem[] {
    return this.state.bookmarks;
  }

  setBookmarks(bookmarks: BookmarkItem[], persist = true): BookmarkItem[] {
    this.state.bookmarks = bookmarks;
    if (persist) this.persist();
    return this.state.bookmarks;
  }

  getHistory(): HistoryItem[] {
    return this.state.history;
  }

  addHistoryEntry(entry: HistoryItem, persist: StatePersistMode = 'debounced'): HistoryItem[] {
    const filtered = this.state.history.filter(
      (h) =>
        !(
          h.url === entry.url &&
          (h.partition ?? '') === (entry.partition ?? '') &&
          Math.abs(entry.visitedAt - h.visitedAt) < 15000
        ),
    );
    this.state.history = [entry, ...filtered].slice(0, 500);
    this.persistOrSchedule(persist);
    return this.state.history;
  }

  updateHistoryTitle(url: string, partition: string | undefined, title: string): boolean {
    const nextTitle = title.trim();
    if (!nextTitle) return false;
    const targetPartition = partition ?? '';
    const limit = Math.min(20, this.state.history.length);
    const now = Date.now();
    for (let i = 0; i < limit; i += 1) {
      const h = this.state.history[i];
      if (h.url !== url || (h.partition ?? '') !== targetPartition) continue;
      if (h.title === nextTitle) return false;
      if (!h.title || h.title === h.url || Math.abs(now - h.visitedAt) < 30000) {
        this.state.history[i] = { ...h, title: nextTitle };
        return true;
      }
      return false;
    }
    return false;
  }

  clearHistory(persist = true): void {
    this.state.history = [];
    if (persist) this.persist();
  }

  /** Remove one history entry (or every entry pointing at the same URL). */
  removeHistoryEntry(idOrUrl: string, persist = true): boolean {
    const before = this.state.history.length;
    this.state.history = this.state.history.filter(
      (h) => h.id !== idOrUrl && h.url !== idOrUrl,
    );
    const changed = this.state.history.length !== before;
    if (changed && persist) this.persist();
    return changed;
  }

  getProfiles(): BrowserProfile[] {
    return this.state.profiles;
  }

  getProxyAssets(): ProxyAsset[] {
    return this.state.proxyAssets;
  }

  setProxyAssets(assets: ProxyAsset[], persist = true): ProxyAsset[] {
    this.state.proxyAssets = assets;
    if (persist) this.persist();
    return this.state.proxyAssets;
  }

  getAssetAudit(): AssetAuditEntry[] {
    return this.state.assetAudit;
  }

  /** Appends an audit entry (newest first, capped at 500) and debounces the write. */
  appendAssetAudit(entry: Omit<AssetAuditEntry, 'id'>): AssetAuditEntry {
    const nextId = this.state.assetAudit.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const record: AssetAuditEntry = { ...entry, id: nextId };
    this.state.assetAudit = [record, ...this.state.assetAudit].slice(0, 500);
    this.schedulePersist(1200);
    return record;
  }

  clearAssetAudit(persist = true): void {
    this.state.assetAudit = [];
    if (persist) this.persist();
  }

  setProfiles(profiles: BrowserProfile[], persist = true): BrowserProfile[] {
    this.state.profiles = profiles;
    if (persist) this.persist();
    return this.state.profiles;
  }

  getSession(): SessionSnapshot | null {
    return this.state.session;
  }

  /** Persist the tab session used for restore-on-start / crash recovery. */
  setSession(
    session: SessionSnapshot | null,
    persist: 'debounced' | 'immediate' | 'none' = 'debounced',
  ): SessionSnapshot | null {
    this.state.session = session === null ? null : sanitizeSession(session);
    if (persist === 'immediate') this.persist();
    else if (persist === 'debounced') this.schedulePersist(1200);
    return this.state.session;
  }

  getExtensions(): InstalledExtension[] {
    return this.state.extensions;
  }

  setExtensions(extensions: InstalledExtension[], persist = true): InstalledExtension[] {
    this.state.extensions = extensions;
    if (persist) this.persist();
    return this.state.extensions;
  }

  getAiSettings(): AiAgentSettings {
    return this.state.aiSettings;
  }

  setAiSettings(patch: Partial<AiAgentSettings>, persist = true): AiAgentSettings {
    this.state.aiSettings = sanitizeAiSettings({ ...this.state.aiSettings, ...patch });
    if (persist) this.persist();
    return this.state.aiSettings;
  }

  getAiSkills(): AiSkill[] {
    return this.state.aiSkills;
  }

  setAiSkills(skills: AiSkill[], persist = true): AiSkill[] {
    this.state.aiSkills = skills;
    if (persist) this.persist();
    return this.state.aiSkills;
  }

  getAiTasks(): AiTaskRecord[] {
    return this.state.aiTasks;
  }

  addAiTask(task: AiTaskRecord, persist = true): AiTaskRecord[] {
    this.state.aiTasks = [task, ...this.state.aiTasks].slice(0, 100);
    if (persist) this.persist();
    return this.state.aiTasks;
  }

  upsertAiTaskSession(
    task: Omit<AiTaskRecord, 'id'>,
    sessionWindowMs = 60_000,
    persist: 'immediate' | 'debounced' | 'none' = 'debounced'
  ): { task: AiTaskRecord; merged: boolean } {
    const matchIdx =
      task.tabId && task.status === 'done'
        ? this.state.aiTasks.findIndex((existing) => {
            if (existing.status !== 'done') return false;
            if (existing.clientName !== task.clientName || existing.tabId !== task.tabId) return false;
            const lastActivityAt = existing.startedAt + existing.durationMs;
            return task.startedAt - lastActivityAt <= sessionWindowMs && task.startedAt >= existing.startedAt;
          })
        : -1;

    let resultTask: AiTaskRecord;
    let merged = false;

    if (matchIdx >= 0) {
      const existing = this.state.aiTasks[matchIdx];
      const nextSteps = [...existing.steps, ...task.steps].slice(0, 100);
      const endAt = Math.max(existing.startedAt + existing.durationMs, task.startedAt + task.durationMs);
      resultTask = {
        ...existing,
        title: `${nextSteps.length} 步操作 (${existing.clientName})`,
        url: task.url ?? existing.url,
        nodeId: task.nodeId ?? existing.nodeId,
        exitIp: task.exitIp ?? existing.exitIp,
        targets: task.targets ?? existing.targets,
        durationMs: Math.max(0, endAt - existing.startedAt),
        tokensSaved: existing.tokensSaved + task.tokensSaved,
        tokensUsed: existing.tokensUsed + task.tokensUsed,
        steps: nextSteps,
        summary: task.summary || existing.summary,
      };
      const rest = this.state.aiTasks.filter((_t, i) => i !== matchIdx);
      this.state.aiTasks = [resultTask, ...rest].slice(0, 100);
      merged = true;
    } else {
      resultTask = {
        ...task,
        id: `task_${crypto.randomBytes(5).toString('hex')}`,
      };
      this.state.aiTasks = [resultTask, ...this.state.aiTasks].slice(0, 100);
    }

    if (persist === 'immediate') this.persist();
    else if (persist === 'debounced') this.schedulePersist();
    return { task: resultTask, merged };
  }

  clearAiTasks(persist = true): void {
    this.state.aiTasks = [];
    if (persist) this.persist();
  }

  getAiStats(): AiUsageStats {
    return this.state.aiStats;
  }

  addAiUsage(
    delta: Partial<AiUsageStats>,
    persist: StatePersistMode = 'debounced'
  ): AiUsageStats {
    this.state.aiStats = {
      totalTasks: this.state.aiStats.totalTasks + Math.max(0, Math.round(delta.totalTasks ?? 0)),
      totalActions: this.state.aiStats.totalActions + Math.max(0, Math.round(delta.totalActions ?? 0)),
      tokensSaved: this.state.aiStats.tokensSaved + Math.max(0, Math.round(delta.tokensSaved ?? 0)),
      tokensUsed: this.state.aiStats.tokensUsed + Math.max(0, Math.round(delta.tokensUsed ?? 0)),
      secondsSaved: this.state.aiStats.secondsSaved + Math.max(0, Math.round(delta.secondsSaved ?? 0)),
    };
    this.persistOrSchedule(persist);
    return this.state.aiStats;
  }

  /** Flush according to a caller-visible persist mode (see {@link StatePersistMode}). */
  private persistOrSchedule(persist: StatePersistMode, delayMs = 500): void {
    if (persist === false) return;
    if (persist === 'debounced') {
      this.schedulePersist(delayMs);
      return;
    }
    this.persist();
  }

  schedulePersist(delayMs = 500): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistAsync().catch((err) => this.warn(errorMessage(err)));
    }, Math.max(50, delayMs));
  }

  /**
   * Coalescing asynchronous flush.
   *
   * Concurrent callers share one in-flight write, and a request that arrives
   * while a write is in flight is satisfied by exactly one trailing rewrite that
   * snapshots the latest in-memory state (no lost updates).
   */
  persistAsync(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.asyncWrite) {
      this.asyncQueued = true;
      return this.asyncWrite;
    }
    const run = this.runPersistAsyncQueue();
    this.asyncWrite = run;
    return run;
  }

  /**
   * Synchronously flush any pending debounced/async write.
   *
   * Kept synchronous on purpose: it is called on app exit (`before-quit`) and by
   * unit tests that read `state.json` immediately after a mutation.
   */
  flushSync(): void {
    const pending =
      this.persistTimer !== null || this.asyncWrite !== null || this.asyncQueued;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (pending) this.persist();
  }

  /** Backwards-compatible alias for {@link flushSync}. */
  flush(): void {
    this.flushSync();
  }

  /**
   * Keeps a copy of a state file that could not be parsed.
   *
   * Falling back to defaults is fine, but the *next* persist then overwrites the
   * only copy of the user's nodes/subscriptions -- which is exactly how a
   * hand-edited or truncated `state.json` turns into permanent data loss. Copy it
   * aside first, then continue with defaults.
   */
  private quarantineUnreadableState(reason: string): void {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = `${this.statePath}.corrupt-${stamp}`;
      fs.copyFileSync(this.statePath, target);
      this.warn(`${reason}；已将原文件保留为 ${target}，并按默认值继续运行。`);
    } catch (error) {
      this.warn(`${reason}；保留原文件失败（${errorMessage(error)}），按默认值继续运行。`);
    }
  }

  /** Atomically write the current in-memory state to `state.json` (blocking). */
  private persist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    // This synchronous write satisfies every queued async request; bumping the
    // generation tells any in-flight async pass to discard its now-stale payload.
    this.asyncQueued = false;
    this.writeGeneration += 1;
    const tmpPath = `${this.statePath}.tmp`;
    const backupPath = `${this.statePath}.bak`;
    const payload = this.serializeState();

    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      // One generation of rollback: the previous state survives the next write,
      // so a bad file (or a bad day) can be recovered by hand.
      try {
        if (fs.existsSync(this.statePath)) fs.copyFileSync(this.statePath, backupPath);
      } catch {
        // A missing/locked backup must never block the real write.
      }
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.statePath);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(this.statePath, 0o600);
        } catch {
          // ignore on filesystems without POSIX mode bits
        }
      }
    } catch (error) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup only; the original failure is what matters.
      }
      throw new Error(
        `Failed to persist state to ${this.statePath}: ${errorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
  }

  /** Encrypt secrets (when a codec is configured) and serialize the live state. */
  private serializeState(): string {
    const serialized = this.secretCodec
      ? transformStateSecrets(
          this.state,
          'encrypt',
          this.secretCodec,
          this.warn,
          this.encryptedSecretCache,
        )
      : this.state;
    return JSON.stringify(serialized, null, 2);
  }

  /**
   * Single-flight async writer loop.
   *
   * While a pass is writing, further requests only set `asyncQueued`; once the
   * pass finishes, one extra pass snapshots the newest state (the "tail rewrite").
   */
  private async runPersistAsyncQueue(): Promise<void> {
    try {
      do {
        this.asyncQueued = false;
        await this.writeStateAsync();
      } while (this.asyncQueued);
    } finally {
      this.asyncQueued = false;
      this.asyncWrite = null;
    }
  }

  /**
   * Async twin of {@link persist}: copies the previous generation to `.bak`,
   * writes a sibling temp file and renames it over `state.json`.
   *
   * Every pass carries a generation stamp so a synchronous `persist()` that lands
   * mid-flight always wins instead of being overwritten by a stale async payload.
   */
  private async writeStateAsync(): Promise<void> {
    const tmpPath = `${this.statePath}.tmp.async`;
    const backupPath = `${this.statePath}.bak`;
    const generation = (this.writeGeneration += 1);
    const payload = this.serializeState();

    try {
      await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
      if (generation !== this.writeGeneration) return;
      // One generation of rollback: the previous state survives the next write.
      try {
        await fs.promises.copyFile(this.statePath, backupPath);
      } catch {
        // A missing/locked backup must never block the real write.
      }
      if (generation !== this.writeGeneration) return;
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      if (generation !== this.writeGeneration) {
        try {
          await fs.promises.unlink(tmpPath);
        } catch {
          // Best-effort cleanup only.
        }
        return;
      }
      await fs.promises.rename(tmpPath, this.statePath);
      if (generation !== this.writeGeneration) {
        // A synchronous write landed while our rename was in flight; re-apply the
        // current state rather than leaving the stale payload on disk.
        this.persist();
        return;
      }
      if (process.platform !== 'win32') {
        try {
          await fs.promises.chmod(this.statePath, 0o600);
        } catch {
          // ignore on filesystems without POSIX mode bits
        }
      }
    } catch (error) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Best-effort cleanup only; the original failure is what matters.
      }
      throw new Error(
        `Failed to persist state to ${this.statePath}: ${errorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
  }
}

export default StateStore;
