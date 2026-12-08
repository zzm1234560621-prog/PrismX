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

export interface Subscription {
  id: string;
  name: string;
  url: string;
  updatedAt?: number;
  nodeCount: number;
  lastError?: string;
  lastDiff?: SubscriptionRefreshDiff;
}

export interface AppRouteRule {
  id: string;
  enabled: boolean;
  label: string;
  matchType: 'process_name' | 'process_path';
  matchValue: string;
  targetNodeId: string; // nodeId | 'direct' | 'block'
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
}

export interface FindResultPayload {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export type TunStack = 'gvisor' | 'mixed' | 'system';

export interface TunSettings {
  enabled: boolean;
  defaultOutbound: string; // 'direct' | nodeId
  strictRoute: boolean;
  stack?: TunStack;
  stackMigrated?: boolean;
  autoHealthCheckMinutes?: number;
  ipv4OnlyDns?: boolean;
  blockQuicOnProxy?: boolean;
  bypassCn?: boolean;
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
  tunError?: string;
  isProcessAdmin: boolean;
  adoptedProxyPorts?: number[];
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
  disableSystemProxy: () => Promise<SystemProxyStatus>;
  restoreSystemProxy: () => Promise<SystemProxyStatus>;
  clearProxyEnvVars: () => Promise<SystemProxyStatus>;
  getTrafficSnapshot: () => Promise<TrafficSnapshot>;
  closeTrafficConnection: (source: 'browser' | 'tun', connId?: string) => Promise<void>;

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
  onAgentLogAppended: (cb: (entry: AgentActionLogEntry) => void) => () => void;
  onTabDropHighlight: (cb: (highlighted: boolean) => void) => () => void;
  onSubscriptionRefreshed: (cb: (notice: SubscriptionRefreshNotice) => void) => () => void;
  onShortcutAction: (cb: (action: ShortcutAction) => void) => () => void;
  onUpdateStatus: (cb: (status: AppUpdateStatus) => void) => () => void;
}
