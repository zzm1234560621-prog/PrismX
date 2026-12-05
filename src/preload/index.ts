import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppRouteRule,
  AppStateSnapshot,
  BatchTestProgress,
  BrowserTabState,
  DownloadItem,
  ElectronAPI,
  FindResultPayload,
  LogEntry,
  TunSettings,
  ViewportBounds,
} from '../shared/types';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: ElectronAPI = {
  // State & Core
  getState: () => ipcRenderer.invoke('app:getState'),
  getLogs: () => ipcRenderer.invoke('app:getLogs'),
  clearLogs: () => ipcRenderer.invoke('app:clearLogs'),
  getTunConfigPreview: () => ipcRenderer.invoke('tun:getConfigPreview'),
  restartBrowserCore: () => ipcRenderer.invoke('core:restartBrowser'),

  // Nodes & Subscriptions
  importNodes: (input: string, defaultBareProtocol?: 'socks' | 'http') =>
    ipcRenderer.invoke('nodes:import', input, defaultBareProtocol),
  deleteNode: (nodeId: string) => ipcRenderer.invoke('nodes:delete', nodeId),
  clearAllNodes: () => ipcRenderer.invoke('nodes:clearAll'),
  testNode: (nodeId: string) => ipcRenderer.invoke('nodes:testOne', nodeId),
  lookupNodeExitIp: (nodeId: string) => ipcRenderer.invoke('nodes:lookupExitIp', nodeId),
  testAllNodes: () => ipcRenderer.invoke('nodes:testAll'),
  cancelTestAll: () => ipcRenderer.invoke('nodes:cancelTestAll'),
  addSubscription: (name: string, url: string) => ipcRenderer.invoke('subs:add', name, url),
  refreshSubscription: (subId: string) => ipcRenderer.invoke('subs:refresh', subId),
  deleteSubscription: (subId: string, deleteNodes?: boolean) =>
    ipcRenderer.invoke('subs:delete', subId, deleteNodes),

  // Browser Tabs & Edge Tools
  getTabs: () => ipcRenderer.invoke('tabs:getAll'),
  createTab: (options?: { url?: string; nodeId?: string; incognito?: boolean }) =>
    ipcRenderer.invoke('tabs:create', options),
  closeTab: (tabId: string) => ipcRenderer.invoke('tabs:close', tabId),
  activateTab: (tabId: string) => ipcRenderer.invoke('tabs:activate', tabId),
  navigateTab: (tabId: string, urlOrQuery: string) => ipcRenderer.invoke('tabs:navigate', tabId, urlOrQuery),
  goBack: (tabId: string) => ipcRenderer.invoke('tabs:goBack', tabId),
  goForward: (tabId: string) => ipcRenderer.invoke('tabs:goForward', tabId),
  reloadTab: (tabId: string) => ipcRenderer.invoke('tabs:reload', tabId),
  stopTab: (tabId: string) => ipcRenderer.invoke('tabs:stop', tabId),
  setTabNode: (tabId: string, nodeId: string, reloadAfter?: boolean) =>
    ipcRenderer.invoke('tabs:setNode', tabId, nodeId, reloadAfter),
  clearTabData: (tabId: string) => ipcRenderer.invoke('tabs:clearData', tabId),
  openTabDevTools: (tabId: string) => ipcRenderer.invoke('tabs:openDevTools', tabId),
  setTabZoom: (tabId: string, zoomFactor: number) => ipcRenderer.invoke('tabs:setZoom', tabId, zoomFactor),
  findInPage: (tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }) =>
    ipcRenderer.invoke('tabs:findInPage', tabId, text, options),
  stopFindInPage: (tabId: string) => ipcRenderer.invoke('tabs:stopFindInPage', tabId),
  printTab: (tabId: string) => ipcRenderer.invoke('tabs:print', tabId),
  captureTabScreenshot: (tabId: string) => ipcRenderer.invoke('tabs:screenshot', tabId),
  setSplitTab: (tabId: string | null) => ipcRenderer.invoke('tabs:setSplit', tabId),
  setSplitBounds: (left: ViewportBounds, right: ViewportBounds) =>
    ipcRenderer.invoke('tabs:setSplitBounds', left, right),
  setBrowserBounds: (bounds: ViewportBounds) => ipcRenderer.invoke('tabs:setBounds', bounds),
  setBrowserVisible: (visible: boolean) => ipcRenderer.invoke('tabs:setVisible', visible),

  // Bookmarks, History, Downloads & Clear Data
  addBookmark: (title: string, url: string) => ipcRenderer.invoke('bookmarks:add', title, url),
  removeBookmark: (idOrUrl: string) => ipcRenderer.invoke('bookmarks:remove', idOrUrl),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  getDownloads: () => ipcRenderer.invoke('downloads:get'),
  openDownload: (id: string) => ipcRenderer.invoke('downloads:open', id),
  showDownloadInFolder: (id: string) => ipcRenderer.invoke('downloads:show', id),
  clearDownloads: () => ipcRenderer.invoke('downloads:clear'),
  clearBrowserData: (opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) =>
    ipcRenderer.invoke('data:clearAll', opts),

  // App Routing & TUN
  listRunningProcesses: () => ipcRenderer.invoke('apps:listProcesses'),
  scanInstalledApps: (forceRefresh?: boolean) => ipcRenderer.invoke('apps:scanInstalled', forceRefresh),
  pickExecutableFile: () => ipcRenderer.invoke('apps:pickExe'),
  addAppRule: (rule: Omit<AppRouteRule, 'id'>) => ipcRenderer.invoke('apps:addRule', rule),
  updateAppRule: (rule: AppRouteRule) => ipcRenderer.invoke('apps:updateRule', rule),
  deleteAppRule: (ruleId: string) => ipcRenderer.invoke('apps:deleteRule', ruleId),
  updateTunSettings: (settings: Partial<TunSettings>) => ipcRenderer.invoke('tun:updateSettings', settings),
  startTun: () => ipcRenderer.invoke('tun:start'),
  stopTun: () => ipcRenderer.invoke('tun:stop'),
  reloadTun: () => ipcRenderer.invoke('tun:reload'),

  // Window controls
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  windowToggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  windowIsMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // Push events
  onTabsUpdated: (
    cb: (payload: { tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }) => void
  ) => subscribe('events:tabsUpdated', cb),
  onStateUpdated: (cb: (state: AppStateSnapshot) => void) => subscribe('events:stateUpdated', cb),
  onLogAppended: (cb: (entry: LogEntry) => void) => subscribe('events:logAppended', cb),
  onTestProgress: (cb: (progress: BatchTestProgress) => void) => subscribe('events:testProgress', cb),
  onWindowMaximized: (cb: (maximized: boolean) => void) => subscribe('events:windowMaximized', cb),
  onDownloadsUpdated: (cb: (items: DownloadItem[]) => void) => subscribe('events:downloadsUpdated', cb),
  onFindResult: (cb: (result: FindResultPayload) => void) => subscribe('events:findResult', cb),
};

contextBridge.exposeInMainWorld('api', api);
