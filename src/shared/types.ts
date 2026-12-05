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
  exitIp?: string;
  exitLocation?: string;
  lastTestedAt?: number;
  testError?: string;
  createdAt: number;
}

export interface Subscription {
  id: string;
  name: string;
  url: string;
  updatedAt?: number;
  nodeCount: number;
  lastError?: string;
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
}

export interface FindResultPayload {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface TunSettings {
  enabled: boolean;
  defaultOutbound: string; // 'direct' | nodeId
  strictRoute: boolean;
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

export interface AppStateSnapshot {
  nodes: ProxyNode[];
  subscriptions: Subscription[];
  appRules: AppRouteRule[];
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  tunSettings: TunSettings;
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
  lookupNodeExitIp: (nodeId: string) => Promise<ProxyNode | null>;
  testAllNodes: () => Promise<ProxyNode[]>;
  cancelTestAll: () => Promise<void>;
  addSubscription: (name: string, url: string) => Promise<{ subscription: Subscription; added: number; errors: string[] }>;
  refreshSubscription: (subId: string) => Promise<{ subscription: Subscription; added: number; errors: string[] }>;
  deleteSubscription: (subId: string, deleteNodes?: boolean) => Promise<void>;

  // Browser Tabs & Edge Tools
  getTabs: () => Promise<{ tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }>;
  createTab: (options?: { url?: string; nodeId?: string; incognito?: boolean }) => Promise<BrowserTabState>;
  closeTab: (tabId: string) => Promise<void>;
  activateTab: (tabId: string) => Promise<void>;
  navigateTab: (tabId: string, urlOrQuery: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  reloadTab: (tabId: string) => Promise<void>;
  stopTab: (tabId: string) => Promise<void>;
  setTabNode: (tabId: string, nodeId: string, reloadAfter?: boolean) => Promise<void>;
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

  // Bookmarks, History, Downloads & Clear Data
  addBookmark: (title: string, url: string) => Promise<BookmarkItem>;
  removeBookmark: (idOrUrl: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  getDownloads: () => Promise<DownloadItem[]>;
  openDownload: (id: string) => Promise<void>;
  showDownloadInFolder: (id: string) => Promise<void>;
  clearDownloads: () => Promise<void>;
  clearBrowserData: (opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) => Promise<void>;

  // App Routing & TUN
  listRunningProcesses: () => Promise<RunningProcessInfo[]>;
  scanInstalledApps: (forceRefresh?: boolean) => Promise<InstalledAppInfo[]>;
  pickExecutableFile: () => Promise<{ name: string; path: string } | null>;
  addAppRule: (rule: Omit<AppRouteRule, 'id'>) => Promise<AppRouteRule>;
  updateAppRule: (rule: AppRouteRule) => Promise<void>;
  deleteAppRule: (ruleId: string) => Promise<void>;
  updateTunSettings: (settings: Partial<TunSettings>) => Promise<TunSettings>;
  startTun: () => Promise<CoreStatus>;
  stopTun: () => Promise<CoreStatus>;
  reloadTun: () => Promise<CoreStatus>;

  // Window controls (frameless Edge/Chrome title bar)
  windowMinimize: () => Promise<void>;
  windowToggleMaximize: () => Promise<boolean>;
  windowToggleFullscreen: () => Promise<boolean>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;

  // Subscriptions to Main push events
  onTabsUpdated: (cb: (payload: { tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }) => void) => () => void;
  onStateUpdated: (cb: (state: AppStateSnapshot) => void) => () => void;
  onLogAppended: (cb: (entry: LogEntry) => void) => () => void;
  onTestProgress: (cb: (progress: BatchTestProgress) => void) => () => void;
  onWindowMaximized: (cb: (maximized: boolean) => void) => () => void;
  onDownloadsUpdated: (cb: (items: DownloadItem[]) => void) => () => void;
  onFindResult: (cb: (result: FindResultPayload) => void) => () => void;
}
