import type { ShortcutAction } from './shortcuts';
export type { ShortcutAction } from './shortcuts';

export type ProxyProtocol =
  | 'vmess'
  | 'vless'
  | 'trojan'
  | 'shadowsocks'
  | 'socks'
  | 'http'
  | 'hysteria2'
  | 'wireguard';

export interface SingboxOutbound {
  type: string;
  tag?: string;
  server?: string;
  server_port?: number;
  [key: string]: unknown;
}

export interface ProxyNode {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  server: string;
  port: number;
  subscriptionId?: string;
  rawUri?: string;
  singboxOutbound: SingboxOutbound;
  localPort: number;
  latencyMs?: number | null;
  ewmaLatencyMs?: number | null;
  probeSuccessCount?: number;
  probeTotalCount?: number;
  consecutiveFailures?: number;
  speedMbps?: number | null;
  exitIp?: string;
  exitLocation?: string;
  exitTimezone?: string;
  exitLat?: number;
  exitLon?: number;
  lastTestedAt?: number;
  testError?: string;
  createdAt: number;
}

export interface SubscriptionRefreshDiff {
  added: number;
  removed: number;
  unchanged: number;
  at: number;
}

/**
 * Traffic quota and expiration metadata following the Clash `Subscription-Userinfo`
 * standard (`upload`, `download`, `total`, `expire`), with optional fallback fields
 * extracted from provider info-node remarks when the HTTP header is absent.
 */
export interface SubscriptionUserInfo {
  /** Uploaded bytes (`upload=`). */
  upload?: number;
  /** Downloaded bytes (`download=`). */
  download?: number;
  /** Total quota bytes (`total=`). `0` or omitted indicates unlimited/unspecified. */
  total?: number;
  /** Expiration Unix timestamp in seconds (`expire=`). `0` means never expires. */
  expire?: number;
  /** Explicit remaining bytes parsed from info-node remarks when header quota is absent. */
  remainingBytes?: number;
  /** Days until next traffic reset, when reported by provider info-node remarks. */
  resetDays?: number;
  /** Metadata provenance: authoritative Clash HTTP header vs node remark fallback. */
  source?: 'header' | 'remark';
}

export interface Subscription {
  id: string;
  name: string;
  url: string;
  updatedAt?: number;
  nodeCount: number;
  lastError?: string;
  lastDiff?: SubscriptionRefreshDiff;
  userInfo?: SubscriptionUserInfo;
  /** Provider portal URL from Clash `profile-web-page-url` header (http/https only). */
  webPageUrl?: string;
  /** Provider suggested refresh interval in hours (`profile-update-interval`). */
  updateIntervalHours?: number;
}

export interface AppRouteRule {
  id: string;
  enabled: boolean;
  label: string;
  matchType: 'process_name' | 'process_path';
  matchValue: string;
  targetNodeId: string; // nodeId | 'direct' | 'block'
  /**
   * Optional per-rule Mainland China bypass for proxy targets.
   * Default (`false` / omitted): ALL traffic of this app (including CN domains
   * and CN IPs) strictly uses `targetNodeId` even when global `bypassCn` is on.
   * When `true`: CN domains/IPs for this app go `direct`, while overseas
   * traffic uses `targetNodeId`.
   */
  bypassCn?: boolean;
}

export interface BrowserTabState {
  id: string;
  title: string;
  url: string;
  favicon?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  nodeId: string; // nodeId | 'country:<CODE>' | 'direct'
  partition: string;
  incognito?: boolean;
  zoomFactor?: number;
  fingerprintProtection?: boolean;
  /** Set when the requested proxy target was unavailable and the tab fell back to direct. */
  proxyFallback?: boolean;
  /** Muted by the user (audio output suppressed). */
  muted?: boolean;
  /** Page is currently producing audio. */
  audible?: boolean;
  /** Tab renderer is discarded/sleeping to save RAM; clicking wakes & reloads seamlessly. */
  sleeping?: boolean;
  /** Environment (profile) this tab was opened from, when applicable. */
  profileId?: string;
  createdAt: number;
}

export interface BookmarkItem {
  id: string;
  title: string;
  url: string;
  createdAt: number;
}

export interface HistoryItem {
  id: string;
  title: string;
  url: string;
  nodeId: string;
  visitedAt: number;
  partition?: string;
  fingerprintProtection?: boolean;
  zoomFactor?: number;
}

/** One tab as persisted for session restore / crash recovery. */
export interface SessionTabRecord {
  url: string;
  title: string;
  nodeId: string;
  partition?: string;
  fingerprintProtection?: boolean;
  zoomFactor?: number;
  incognito?: boolean;
  profileId?: string;
}

export interface SessionSnapshot {
  tabs: SessionTabRecord[];
  activeIndex: number;
  savedAt: number;
}

export type ProfileWebrtcMode = 'proxy-only' | 'real';

/** Manual fingerprint overrides for an environment (profile). */
export interface ProfileFingerprintOverrides {
  canvasNoise?: boolean;
  webglVendor?: string;
  webglRenderer?: string;
  timezone?: string;
  acceptLanguage?: string;
  webrtc?: ProfileWebrtcMode;
  hardwareConcurrency?: number;
  deviceMemory?: number;
}

/** A named, reusable anti-detect environment backed by its own Chromium partition. */
export interface BrowserProfile {
  id: string;
  name: string;
  group?: string;
  note?: string;
  color?: string;
  nodeId: string;
  partition: string;
  fingerprintProtection: boolean;
  zoomFactor?: number;
  fingerprint?: ProfileFingerprintOverrides;
  createdAt: number;
  lastUsedAt?: number;
  runCount?: number;
}

export type ProxyAssetProtocol =
  | 'socks'
  | 'http'
  | 'shadowsocks'
  | 'vmess'
  | 'vless'
  | 'trojan'
  | 'hysteria2';

export type ProxyAssetStatus = 'active' | 'paused' | 'dead' | 'expired';

export interface ProxyAssetHealth {
  latencyMs?: number | null;
  exitIp?: string;
  exitLocation?: string;
  lastCheckedAt?: number;
  successRate?: number;
  consecutiveFailures?: number;
  lastError?: string;
}

/**
 * A user-owned proxy *asset* (residential pool, static IP, own server).
 *
 * Unlike {@link ProxyNode} — which is a transient transport produced by a
 * subscription and replaced on every refresh — an asset has a stable identity,
 * its own lifecycle (expiry, rotation, health) and is what environments and tabs
 * bind to.
 */
export interface ProxyAsset {
  id: string;
  name: string;
  protocol: ProxyAssetProtocol;
  server: string;
  port: number;
  username?: string;
  password?: string;
  /** Original non-socks/http URI (ss/vmess/vless/trojan/hysteria2) when imported as a URI. */
  rawUri?: string;
  /** Credentials template, `{sid}` is replaced with the rotating session id. */
  sessionTemplate?: string;
  /** Current rotating session id used by `sessionTemplate`. */
  sessionId?: string;
  sessionSeq?: number;
  /** Country code used for exit validation / grouping (e.g. "US"). */
  region?: string;
  /** Vendor API endpoint that yields fresh proxy lines (rotation / refresh). */
  extractUrl?: string;
  /** Seconds a sticky session should live before the vendor rotates it. */
  stickyMinutes?: number;
  /** Automatically rotate when `stickyMinutes` elapses (default: true when a template/URL exists). */
  autoRotate?: boolean;
  /** Automatically rotate after repeated probe failures (default: true). */
  rotateOnFailure?: boolean;
  /** Last time this asset rotated (manual, scheduled or failure-driven). */
  lastRotatedAt?: number;
  /** Maximum simultaneous tabs allowed to use this asset (soft limit). */
  maxConcurrency?: number;
  expiresAt?: number;
  costLabel?: string;
  note?: string;
  status: ProxyAssetStatus;
  /** Loopback port of the materialized sing-box inbound (managed automatically). */
  localPort?: number;
  health?: ProxyAssetHealth;
  createdAt: number;
  updatedAt?: number;
}

export interface ProxyAssetImportResult {
  added: number;
  skipped: number;
  errors: string[];
}

export interface ProxyAssetTestProgress {
  running: boolean;
  completed: number;
  total: number;
}

export type AssetAuditAction =
  | 'rotate'
  | 'auto-rotate'
  | 'failure-rotate'
  | 'rotate-failed'
  | 'test'
  | 'bind'
  | 'create'
  | 'delete'
  | 'pause'
  | 'resume'
  | 'expire';

/** Append-only audit trail for proxy asset lifecycle events. */
export interface AssetAuditEntry {
  id: number;
  at: number;
  assetId: string;
  assetName: string;
  action: AssetAuditAction;
  ok: boolean;
  /** Environment (profile) the action was triggered for, when applicable. */
  profileId?: string;
  profileName?: string;
  tabId?: string;
  detail?: string;
}

/** Cookie record exchanged through environment import / export. */
export interface ProfileCookieRecord {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
  expirationDate?: number;
}

export interface ProfileCookieTransferResult {
  count: number;
  canceled?: boolean;
  savedPath?: string;
}

export type BrowserPermissionName =
  | 'media'
  | 'geolocation'
  | 'notifications'
  | 'clipboard-read'
  | 'midi'
  | 'midiSysex'
  | 'display-capture'
  | 'openExternal'
  | 'other';

export interface PermissionRequestPayload {
  id: string;
  tabId?: string;
  origin: string;
  permission: BrowserPermissionName;
  rawPermission: string;
  details?: string;
}

export interface DownloadItem {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  startedAt: number;
  paused?: boolean;
  canResume?: boolean;
  speedBps?: number;
}

export type AppUpdateStage =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface AppUpdateStatus {
  stage: AppUpdateStage;
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string;
  assetName?: string;
  assetSize?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBps?: number;
  downloadedPath?: string;
  checkedAt?: number;
  error?: string;
  canAutoInstall: boolean;
  viaProxy?: string;
}

export interface InstalledExtension {
  id: string;
  chromeId?: string;
  name: string;
  version: string;
  description?: string;
  manifestVersion?: number;
  permissions?: string[];
  dirPath: string;
  enabled: boolean;
  popupPath?: string;
  optionsPath?: string;
  iconDataUrl?: string;
  installedAt: number;
  lastError?: string;
}

export interface AiAgentSettings {
  apiEnabled: boolean;
  apiPort: number;
  requireAuth: boolean;
  authToken: string;
  cdpEnabled: boolean;
  cdpPort: number;
  highlightActions: boolean;
}

export interface AgentServerStatus {
  running: boolean;
  url: string;
  port: number;
  requireAuth: boolean;
  paused: boolean;
  cdpEnabled: boolean;
  cdpPort: number;
  cdpUrl: string;
  cdpActive: boolean;
  lastError?: string;
  activeAgentTabId?: string | null;
  activeAgentAt?: number;
}

export interface AgentActionLogEntry {
  id: number;
  timestamp: string;
  method: string;
  path: string;
  action: string;
  tabId?: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface AgentElementInfo {
  ref: string;
  tag: string;
  role: string;
  text: string;
  ariaLabel?: string;
  name?: string;
  type?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  inViewport: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

export interface AgentPageSnapshot {
  tabId: string;
  url: string;
  title: string;
  lang?: string;
  viewport: {
    width: number;
    height: number;
    scrollX: number;
    scrollY: number;
    scrollHeight: number;
  };
  headings: Array<{ level: number; text: string }>;
  elements: AgentElementInfo[];
  readableText: string;
  markdown: string;
  rawHtmlChars?: number;
  capturedAt: number;
}

export interface AiSkillVariable {
  key: string;
  label: string;
  defaultValue: string;
}

export interface AiSkillStep {
  type:
    | 'route'
    | 'navigate'
    | 'click'
    | 'type'
    | 'press'
    | 'select'
    | 'scroll'
    | 'wait'
    | 'snapshot'
    | 'sleep';
  nodeId?: string;
  url?: string;
  ref?: string;
  selector?: string;
  text?: string;
  key?: string;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  amount?: number;
  value?: string;
  label?: string;
  ms?: number;
}

export interface AiSkill {
  id: string;
  name: string;
  description: string;
  builtIn?: boolean;
  defaultTargets?: string[];
  variables?: AiSkillVariable[];
  steps: AiSkillStep[];
  createdAt: number;
  lastRunAt?: number;
  runCount: number;
}

export interface AiTaskRecord {
  id: string;
  title: string;
  clientName: string;
  tabId?: string;
  url?: string;
  nodeId?: string;
  exitIp?: string;
  targets?: string[];
  status: 'done' | 'error';
  startedAt: number;
  durationMs: number;
  tokensSaved: number;
  tokensUsed: number;
  steps: AiSkillStep[];
  summary?: string;
  error?: string;
}

export interface AiUsageStats {
  totalTasks: number;
  totalActions: number;
  tokensSaved: number;
  tokensUsed: number;
  secondsSaved: number;
}

export interface ConnectedAgentInfo {
  id: string;
  name: string;
  protocol: 'mcp' | 'http' | 'cdp';
  lastSeenAt: number;
  requestCount: number;
}

export interface SkillRunTargetResult {
  targetNodeId: string;
  resolvedNodeName: string;
  exitIp?: string;
  tabId: string;
  url: string;
  ok: boolean;
  summary: string;
  error?: string;
  tokensSaved: number;
  tokensUsed: number;
}

export interface SkillRunResult {
  skillId: string;
  skillName: string;
  startedAt: number;
  durationMs: number;
  results: SkillRunTargetResult[];
  taskRecord: AiTaskRecord;
}

export interface TabConsoleEntry {
  level: number;
  message: string;
  line: number;
  sourceId: string;
  timestamp: number;
}

export interface McpServerInfo {
  serverScriptPath: string;
  nodePath: string;
  apiUrl: string;
  requireAuth: boolean;
  authToken: string;
  cdpUrl: string;
  /** Extra environment variables the MCP client must pass to the runtime. */
  env?: Record<string, string>;
}

export interface FindResultPayload {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export type TunStack = 'gvisor' | 'mixed' | 'system';

/** TUN DNS resolution strategy: `fakeip` (default) or `real-ip` (FakeIP fully disabled). */
export type TunDnsMode = 'fakeip' | 'real-ip';

export interface TunSettings {
  enabled: boolean;
  defaultOutbound: string; // 'direct' | nodeId
  strictRoute: boolean;
  stack?: TunStack;
  /**
   * `'fakeip'` 默认；`'real-ip'` 完全禁用 FakeIP，所有直连软件 100% 拿到真实 IP。
   * `'fakeip'` (default) uses synthetic answers; `'real-ip'` disables FakeIP entirely.
   */
  dnsMode?: TunDnsMode;
  /**
   * TUN device MTU. Windows defaults to 1500: with the gVisor stack a 9000 MTU
   * made every packet larger than the path MTU a retransmission candidate and
   * cut measured throughput ~5x on a real machine. Kept configurable because a
   * few setups (jumbo-frame LANs, some VPS NATs) do better with other values.
   */
  mtu?: number;
  stackMigrated?: boolean;
  /** True once the user explicitly picked a stack; platform re-defaulting never overrides it. */
  stackUserChosen?: boolean;
  autoHealthCheckMinutes?: number;
  ipv4OnlyDns?: boolean;
  blockQuicOnProxy?: boolean;
  bypassCn?: boolean;
  /**
   * Resolve common Mainland China / WeChat / QQ domains via `local-dns` (real IP,
   * never FakeIP) before the catch-all FakeIP rule even if `bypassCn` is off or
   * `defaultOutbound` is a proxy target. Fixes WeChat Moments/Channels/chat image
   * CDNs whose Windows `svchost.exe` DNS lookups would otherwise receive
   * `198.18.0.0/15` FakeIPs. Defaults to true.
   */
  localDnsForCn?: boolean;
  /**
   * Remember the last switch state and re-apply it on the next launch.
   * Defaults to true: a TUN session that was on when the app quit is expected
   * to come back on, instead of every deploy starting from "off".
   */
  restoreOnLaunch?: boolean;
  /**
   * Master switch for adopting another proxy client's loopback ports into TUN
   * (so already-running apps such as Antigravity keep working through it).
   * `false` means PrismX never adopts a foreign port; defaults to true.
   */
  adoptProxyPorts?: boolean;
}

export interface EnvProxyEntry {
  name: string;
  value: string;
  scope: 'process' | 'user' | 'machine';
}

export interface SystemProxyStatus {
  enabled: boolean;
  server: string;
  disabledByApp: boolean;
  envProxies?: EnvProxyEntry[];
}

export interface CoreStatus {
  singboxAvailable: boolean;
  singboxVersion?: string;
  browserCoreRunning: boolean;
  browserCoreError?: string;
  tunRunning: boolean;
  tunElevated: boolean;
  tunReloading?: boolean;
  tunError?: string;
  isProcessAdmin: boolean;
  adoptedProxyPorts?: number[];
}

export interface VirtualAdapterInfo {
  name: string;
  kind: 'tailscale' | 'zerotier' | 'wintun' | 'wireguard' | 'other';
  ipv4?: string;
}

export interface TunCountryGroupMemberStatus {
  tag: string;
  nodeId: string;
  name: string;
  protocol: string;
  delayMs: number | null;
  probeFailed?: boolean;
  testedLatencyMs: number | null;
  selected: boolean;
}

export interface TunCountryGroupStatus {
  code: string;
  groupTag: string;
  urltestTag: string;
  mode: 'auto' | 'manual';
  selectedTag: string | null;
  activeNodeTag: string | null;
  activeNodeId: string | null;
  activeNodeName: string | null;
  activeDelayMs: number | null;
  activeProbeFailed?: boolean;
  members: TunCountryGroupMemberStatus[];
}

export interface TunDiagnostics {
  checkedAt: number;
  rivalProxyClients: string[];
  virtualAdapters: VirtualAdapterInfo[];
  countryGroups: TunCountryGroupStatus[];
  totalNodesCount: number;
  untestedNodesCount: number;
  untestedRatio: number;
  tunReloading: boolean;
}

export interface ClashApiEndpoint {
  port: number;
  secret: string;
}

export interface CoreTrafficSummary {
  available: boolean;
  uploadTotal: number;
  downloadTotal: number;
  upSpeedBps: number;
  downSpeedBps: number;
  activeCount: number;
}

export interface OutboundTrafficStats {
  upSpeedBps: number;
  downSpeedBps: number;
  uploadTotal: number;
  downloadTotal: number;
  activeCount: number;
}

export interface RuleTrafficStats extends OutboundTrafficStats {
  actualOutbounds: string[];
}

export interface LiveConnectionItem {
  id: string;
  source: 'browser' | 'tun';
  host: string;
  destination: string;
  network: string;
  processName: string;
  processPath: string;
  inbound: string;
  outbound: string;
  outboundLabel: string;
  chains?: string[];
  unknownProcessFakeip?: boolean;
  rule: string;
  upload: number;
  download: number;
  upSpeedBps: number;
  downSpeedBps: number;
  start: string;
  matchedRuleId?: string;
}

export interface TrafficSnapshot {
  updatedAt: number;
  browser: CoreTrafficSummary;
  tun: CoreTrafficSummary;
  byOutbound: Record<string, OutboundTrafficStats>;
  byRuleId: Record<string, RuleTrafficStats>;
  connections: LiveConnectionItem[];
}

export interface SubscriptionRefreshNotice {
  subId: string;
  subName: string;
  total: number;
  added: number;
  removed: number;
  unchanged: number;
  error?: string;
  auto: boolean;
  timestamp: number;
}

export interface AppRulesImportResult {
  added: number;
  updated: number;
  skipped: number;
  warnings: string[];
  canceled?: boolean;
}

export interface AppRulesExportResult {
  savedPath?: string;
  count: number;
  canceled?: boolean;
}

export interface RunningProcessInfo {
  name: string;
  path: string;
  windowTitle?: string;
  pid: number;
}

export interface InstalledAppInfo {
  label: string;
  name: string;
  path: string;
  running: boolean;
  windowTitle?: string;
  isSystem: boolean;
  /**
   * Microsoft Store / MSIX package. Their install dir is versioned and
   * hash-suffixed (`...\WindowsApps\Claude_6.28899.6.0_x64__pzs8sxrjxfjjc\`),
   * which changes on every update, so these must be routed by process name
   * instead of by full path.
   */
  storeApp?: boolean;
}

export interface BatchTestProgress {
  running: boolean;
  completed: number;
  total: number;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  source: 'browser-core' | 'tun-core' | 'app';
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type SearchEngineId = 'bing' | 'google' | 'duckduckgo' | 'baidu' | 'custom';

export type UiLanguage = 'zh-CN' | 'en-US';

export type StealthOsProfile = 'auto' | 'host' | 'linux' | 'win' | 'mac';

export type PerformanceMode = 'auto' | 'balanced' | 'lite';

export interface PerformanceRuntimeInfo {
  effectiveMode: 'balanced' | 'lite';
  autoDetectedLite: boolean;
  totalMemoryGb: number;
  cpuCount: number;
  hardwareAccelerationActive: boolean;
}

export interface BrowserSettings {
  searchEngine: SearchEngineId;
  customSearchUrl?: string;
  alignLocaleWithExit?: boolean;
  subscriptionAutoRefreshMinutes?: number;
  fingerprintProtectionByDefault?: boolean;
  ultimateStealthMode?: boolean;
  stealthOsProfile?: StealthOsProfile;
  uiLanguage?: UiLanguage;
  autoLaunch?: boolean;
  autoLaunchMinimized?: boolean;
  autoCheckUpdates?: boolean;
  autoDownloadUpdates?: boolean;
  keepRunningInBackground?: boolean;
  /** 'restore' reopens the previous session (crash recovery); 'new-tab' starts blank. */
  startupBehavior?: 'new-tab' | 'restore';
  /** Per-origin zoom factors, applied automatically when a page loads. */
  siteZoom?: Record<string, number>;
  /** WebRTC policy applied to every tab session. */
  webrtcMode?: 'proxy-only' | 'real';
  /** Performance / low-resource mode ('auto' auto-enables lite mode on <=8GB RAM or <=4 CPUs). */
  performanceMode?: PerformanceMode;
  /** GPU hardware acceleration (applies on next launch; undefined = auto by performanceMode). */
  hardwareAcceleration?: boolean;
  /** Minutes before idle background tabs sleep to free RAM (0 = disabled; undefined = auto). */
  tabSleepMinutes?: number;
  /** Destroy the main BrowserWindow after a grace period in tray (frees UI + GPU RAM; protects audio/downloads/AI). */
  releaseWindowInTray?: boolean;
}

/** How node/subscription credentials are encrypted at rest on this host. */
export interface SecretStorageInfo {
  /** OS-backed secret encryption is available at all. */
  available: boolean;
  /** Backend reported by Electron: `dpapi`, `keychain`, `gnome_libsecret`, `kwallet`, `basic_text`, `none`, `unknown`. */
  backend: string;
  /** True when only the hard-coded `basic_text` key is available (Linux without a keyring). */
  insecure: boolean;
}

export interface AppStateSnapshot {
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
  connectedAgents: ConnectedAgentInfo[];
  agentStatus: AgentServerStatus;
  coreStatus: CoreStatus;
  profiles: BrowserProfile[];
  proxyAssets: ProxyAsset[];
  assetAudit: AssetAuditEntry[];
  session: SessionSnapshot | null;
  /** Runtime-only: which keyring protects stored secrets on this machine. */
  secretStorage?: SecretStorageInfo;
  /** Runtime-only: detected host specs & active performance mode. */
  performanceInfo?: PerformanceRuntimeInfo;
}

export interface ImportResult {
  added: ProxyNode[];
  errors: string[];
}

export interface ViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElectronAPI {
  // Host platform (e.g. 'win32' | 'darwin' | 'linux')
  readonly platform?: NodeJS.Platform;

  // State & Core
  getState: () => Promise<AppStateSnapshot>;
  getLogs: () => Promise<LogEntry[]>;
  clearLogs: () => Promise<void>;
  getTunConfigPreview: () => Promise<string>;
  restartBrowserCore: () => Promise<CoreStatus>;

  // Nodes & Subscriptions
  importNodes: (input: string, defaultBareProtocol?: 'socks' | 'http') => Promise<ImportResult>;
  deleteNode: (nodeId: string) => Promise<void>;
  clearAllNodes: () => Promise<void>;
  testNode: (nodeId: string) => Promise<ProxyNode | null>;
  testNodeSpeed: (nodeId: string) => Promise<ProxyNode | null>;
  lookupNodeExitIp: (nodeId: string) => Promise<ProxyNode | null>;
  testAllNodes: () => Promise<ProxyNode[]>;
  cancelTestAll: () => Promise<void>;
  addSubscription: (name: string, url: string) => Promise<{ subscription: Subscription; added: number; errors: string[] }>;
  refreshSubscription: (subId: string) => Promise<{ subscription: Subscription; added: number; errors: string[] }>;
  refreshAllSubscriptions: () => Promise<SubscriptionRefreshNotice[]>;
  deleteSubscription: (subId: string, deleteNodes?: boolean) => Promise<void>;

  // Browser Tabs & Edge Tools
  getTabs: () => Promise<{ tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }>;
  createTab: (options?: { url?: string; nodeId?: string; incognito?: boolean }) => Promise<BrowserTabState>;
  closeTab: (tabId: string) => Promise<void>;
  reopenClosedTab: () => Promise<BrowserTabState | null>;
  activateTab: (tabId: string) => Promise<void>;
  setTabMuted: (tabId: string, muted: boolean) => Promise<void>;
  removeHistoryEntry: (idOrUrl: string) => Promise<void>;
  importBookmarks: () => Promise<{ added: number; canceled?: boolean }>;
  exportBookmarks: () => Promise<{ count: number; savedPath?: string; canceled?: boolean }>;
  respondPermission: (id: string, allow: boolean, remember?: boolean) => Promise<void>;
  fingerprintReport: (tabId: string) => Promise<{
    url: string;
    checks: Array<{ label: string; actual: string; expected?: string; ok: boolean }>;
    score: number;
  }>;
  // Environments (profiles)
  createProfile: (input: {
    name: string;
    nodeId?: string;
    group?: string;
    note?: string;
    fingerprintProtection?: boolean;
  }) => Promise<BrowserProfile>;
  updateProfile: (profile: BrowserProfile) => Promise<BrowserProfile>;
  deleteProfile: (profileId: string) => Promise<void>;
  launchProfile: (profileId: string, options?: { url?: string }) => Promise<BrowserTabState>;
  exportProfileCookies: (profileId: string) => Promise<ProfileCookieTransferResult>;
  importProfileCookies: (profileId: string) => Promise<ProfileCookieTransferResult>;
  exportProfiles: () => Promise<{ count: number; savedPath?: string; canceled?: boolean }>;
  importProfiles: (mode?: 'merge' | 'replace') => Promise<{ added: number; updated: number; canceled?: boolean }>;
  // Proxy assets
  importAssets: (input: {
    text: string;
    defaultProtocol?: 'socks' | 'http';
    namePrefix?: string;
    region?: string;
    stickyMinutes?: number;
    sessionTemplate?: string;
    maxConcurrency?: number;
    extractUrl?: string;
  }) => Promise<{ added: number; skipped: number; errors: string[] }>;
  updateAsset: (asset: ProxyAsset) => Promise<ProxyAsset>;
  deleteAsset: (assetId: string) => Promise<void>;
  testAsset: (assetId: string) => Promise<ProxyAsset>;
  testAllAssets: () => Promise<{ tested: number; failed: number }>;
  rotateAsset: (assetId: string) => Promise<ProxyAsset>;
  exportAssets: () => Promise<{ count: number; savedPath?: string; canceled?: boolean }>;
  clearAssetAudit: () => Promise<void>;
  launchProfilesBatch: (profileIds: string[]) => Promise<{ opened: number; errors: string[] }>;
  createProfilesBatch: (input: {
    count: number;
    namePrefix: string;
    nodeId?: string;
    fingerprintProtection?: boolean;
    group?: string;
  }) => Promise<{ created: number; profiles: BrowserProfile[] }>;
  navigateTab: (tabId: string, urlOrQuery: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  reloadTab: (tabId: string, ignoreCache?: boolean) => Promise<void>;
  stopTab: (tabId: string) => Promise<void>;
  setTabNode: (tabId: string, nodeId: string, reloadAfter?: boolean) => Promise<void>;
  setTabFingerprint: (tabId: string, enabled: boolean, reloadAfter?: boolean) => Promise<void>;
  clearTabData: (tabId: string) => Promise<void>;
  openTabDevTools: (tabId: string) => Promise<void>;
  setTabZoom: (tabId: string, zoomFactor: number) => Promise<number>;
  findInPage: (tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }) => Promise<void>;
  stopFindInPage: (tabId: string) => Promise<void>;
  printTab: (tabId: string) => Promise<void>;
  captureTabScreenshot: (tabId: string) => Promise<{ savedPath?: string; copied: boolean }>;
  setSplitTab: (tabId: string | null) => Promise<void>;
  setSplitBounds: (left: ViewportBounds, right: ViewportBounds) => Promise<void>;
  setBrowserBounds: (bounds: ViewportBounds) => Promise<void>;
  setBrowserVisible: (visible: boolean) => Promise<void>;
  detachTabToNewWindow: (tabId: string, screenX?: number, screenY?: number) => Promise<void>;
  notifyTabDragMove: (dragging: boolean) => Promise<void>;
  reorderTabs: (fromIndex: number, toIndex: number) => Promise<void>;
  showTabContextMenu: (tabId: string) => Promise<void>;
  sleepInactiveTabs?: () => Promise<{ slept: number }>;

  // Chrome / Zip Extensions
  installExtensionZip: (zipPath?: string) => Promise<InstalledExtension | null>;
  installExtensionFolder: () => Promise<InstalledExtension | null>;
  toggleExtension: (extId: string, enabled: boolean) => Promise<InstalledExtension | null>;
  reloadExtension: (extId: string) => Promise<InstalledExtension | null>;
  removeExtension: (extId: string) => Promise<void>;
  openExtensionPage: (extId: string, page: 'popup' | 'options') => Promise<void>;
  openExtensionPopupWindow: (extId: string) => Promise<void>;
  openExtensionFolder: (extId: string) => Promise<void>;
  getPathForFile: (file: File) => string;

  // AI Agent Control & MCP
  updateAiSettings: (patch: Partial<AiAgentSettings>) => Promise<AiAgentSettings>;
  getAgentLogs: () => Promise<AgentActionLogEntry[]>;
  clearAgentLogs: () => Promise<void>;
  setAgentPaused: (paused: boolean) => Promise<AgentServerStatus>;
  previewTabSnapshot: (tabId: string) => Promise<AgentPageSnapshot>;
  getMcpServerInfo: () => Promise<McpServerInfo>;
  saveAiSkill: (
    skill: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }
  ) => Promise<AiSkill>;
  deleteAiSkill: (skillId: string) => Promise<void>;
  runAiSkill: (
    skillId: string,
    targets: string[],
    vars?: Record<string, string>
  ) => Promise<SkillRunResult>;
  makeSkillFromTask: (taskId: string, name?: string) => Promise<AiSkill>;
  clearAiTasks: () => Promise<void>;

  // Bookmarks, History, Downloads & Clear Data
  addBookmark: (title: string, url: string) => Promise<BookmarkItem>;
  removeBookmark: (idOrUrl: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  getDownloads: () => Promise<DownloadItem[]>;
  openDownload: (id: string) => Promise<void>;
  showDownloadInFolder: (id: string) => Promise<void>;
  pauseDownload: (id: string) => Promise<void>;
  resumeDownload: (id: string) => Promise<void>;
  cancelDownload: (id: string) => Promise<void>;
  clearDownloads: () => Promise<void>;
  clearBrowserData: (opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) => Promise<void>;

  // App Auto-Updater
  getUpdateStatus: () => Promise<AppUpdateStatus>;
  checkForUpdates: () => Promise<AppUpdateStatus>;
  downloadUpdate: () => Promise<AppUpdateStatus>;
  cancelUpdateDownload: () => Promise<AppUpdateStatus>;
  installUpdate: () => Promise<{ launchedInstaller: boolean; revealedInFolder?: boolean }>;
  openUpdateReleasePage: () => Promise<void>;
  showDownloadedUpdate: () => Promise<void>;

  // App Routing & TUN
  listRunningProcesses: () => Promise<RunningProcessInfo[]>;
  scanInstalledApps: (forceRefresh?: boolean) => Promise<InstalledAppInfo[]>;
  pickExecutableFile: () => Promise<{ name: string; path: string } | null>;
  addAppRule: (rule: Omit<AppRouteRule, 'id'>) => Promise<AppRouteRule>;
  updateAppRule: (rule: AppRouteRule) => Promise<void>;
  deleteAppRule: (ruleId: string) => Promise<void>;
  exportAppRules: () => Promise<AppRulesExportResult>;
  importAppRules: (mode?: 'merge' | 'replace') => Promise<AppRulesImportResult>;
  updateTunSettings: (settings: Partial<TunSettings>) => Promise<TunSettings>;
  updateBrowserSettings: (settings: Partial<BrowserSettings>) => Promise<BrowserSettings>;
  startTun: () => Promise<CoreStatus>;
  stopTun: () => Promise<CoreStatus>;
  reloadTun: () => Promise<CoreStatus>;
  getSystemProxyStatus: () => Promise<SystemProxyStatus>;
  disableSystemProxy: (options?: { permanent?: boolean }) => Promise<SystemProxyStatus>;
  restoreSystemProxy: () => Promise<SystemProxyStatus>;
  clearProxyEnvVars: () => Promise<SystemProxyStatus>;
  getTrafficSnapshot: () => Promise<TrafficSnapshot>;
  closeTrafficConnection: (source: 'browser' | 'tun', connId?: string) => Promise<void>;
  getTunDiagnostics: () => Promise<TunDiagnostics>;
  selectTunGroupNode: (
    groupTag: string,
    targetTag: string,
    options?: { dropStaleConnections?: boolean }
  ) => Promise<{ ok: boolean; closedConnections: number; activeNodeTag: string | null }>;
  retestTunGroupAndDropStale: (
    groupTag: string
  ) => Promise<{ ok: boolean; closedConnections: number; activeNodeTag: string | null; activeDelayMs: number | null }>;

  // Window controls (frameless Edge/Chrome title bar)
  createNewWindow: (options?: { url?: string; nodeId?: string; incognito?: boolean }) => Promise<void>;
  windowMinimize: () => Promise<void>;
  windowToggleMaximize: () => Promise<boolean>;
  windowToggleFullscreen: () => Promise<boolean>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;
  windowIsFullscreen?: () => Promise<boolean>;
  setWindowTheme?: (theme: 'light' | 'dark') => Promise<void>;
  setWindowActiveView?: (view: 'browser' | 'ai' | 'routing' | 'settings') => Promise<void>;
  quitApp?: () => Promise<void>;

  // Subscriptions to Main push events
  onTabsUpdated: (cb: (payload: { tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }) => void) => () => void;
  onStateUpdated: (cb: (state: AppStateSnapshot) => void) => () => void;
  onLogAppended: (cb: (entry: LogEntry) => void) => () => void;
  onTestProgress: (cb: (progress: BatchTestProgress) => void) => () => void;
  onWindowMaximized: (cb: (maximized: boolean) => void) => () => void;
  onWindowFullscreen?: (cb: (fullscreen: boolean) => void) => () => void;
  onDownloadsUpdated: (cb: (items: DownloadItem[]) => void) => () => void;
  onFindResult: (cb: (result: FindResultPayload) => void) => () => void;
  onPermissionRequest: (cb: (payload: PermissionRequestPayload) => void) => () => void;
  onAgentLogAppended: (cb: (entry: AgentActionLogEntry) => void) => () => void;
  onTabDropHighlight: (cb: (highlighted: boolean) => void) => () => void;
  onSubscriptionRefreshed: (cb: (notice: SubscriptionRefreshNotice) => void) => () => void;
  onShortcutAction: (cb: (action: ShortcutAction) => void) => () => void;
  onUpdateStatus: (cb: (status: AppUpdateStatus) => void) => () => void;
}
