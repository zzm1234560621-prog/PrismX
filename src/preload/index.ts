import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AgentActionLogEntry,
  AiAgentSettings,
  AiSkill,
  AppRouteRule,
  AppStateSnapshot,
  AppUpdateStatus,
  BatchTestProgress,
  BrowserProfile,
  BrowserSettings,
  BrowserTabState,
  DownloadItem,
  ElectronAPI,
  FindResultPayload,
  LogEntry,
  PermissionRequestPayload,
  ProxyAsset,
  ShortcutAction,
  SubscriptionRefreshNotice,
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
  platform: process.platform,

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
  testNodeSpeed: (nodeId: string) => ipcRenderer.invoke('nodes:testSpeed', nodeId),
  lookupNodeExitIp: (nodeId: string) => ipcRenderer.invoke('nodes:lookupExitIp', nodeId),
  testAllNodes: () => ipcRenderer.invoke('nodes:testAll'),
  cancelTestAll: () => ipcRenderer.invoke('nodes:cancelTestAll'),
  addSubscription: (name: string, url: string) => ipcRenderer.invoke('subs:add', name, url),
  refreshSubscription: (subId: string) => ipcRenderer.invoke('subs:refresh', subId),
  refreshAllSubscriptions: () => ipcRenderer.invoke('subs:refreshAll'),
  deleteSubscription: (subId: string, deleteNodes?: boolean) =>
    ipcRenderer.invoke('subs:delete', subId, deleteNodes),

  // Browser Tabs & Edge Tools
  getTabs: () => ipcRenderer.invoke('tabs:getAll'),
  createTab: (options?: {
    url?: string;
    nodeId?: string;
    incognito?: boolean;
    partition?: string;
    background?: boolean;
    fingerprintProtection?: boolean;
    zoomFactor?: number;
    inheritFromTabId?: string;
    insertAfterTabId?: string;
  }) => ipcRenderer.invoke('tabs:create', options),
  closeTab: (tabId: string) => ipcRenderer.invoke('tabs:close', tabId),
  reopenClosedTab: () => ipcRenderer.invoke('tabs:reopenClosed'),
  activateTab: (tabId: string) => ipcRenderer.invoke('tabs:activate', tabId),
  setTabMuted: (tabId: string, muted: boolean) => ipcRenderer.invoke('tabs:setMuted', tabId, muted),
  removeHistoryEntry: (idOrUrl: string) => ipcRenderer.invoke('history:remove', idOrUrl),
  importBookmarks: () => ipcRenderer.invoke('bookmarks:import'),
  exportBookmarks: () => ipcRenderer.invoke('bookmarks:export'),
  respondPermission: (id: string, allow: boolean, remember?: boolean) =>
    ipcRenderer.invoke('permissions:respond', id, allow, remember),
  fingerprintReport: (tabId: string) => ipcRenderer.invoke('tabs:fingerprintReport', tabId),

  // Environments (profiles)
  createProfile: (input: {
    name: string;
    nodeId?: string;
    group?: string;
    note?: string;
    fingerprintProtection?: boolean;
  }) => ipcRenderer.invoke('profiles:create', input),
  updateProfile: (profile: BrowserProfile) => ipcRenderer.invoke('profiles:update', profile),
  deleteProfile: (profileId: string) => ipcRenderer.invoke('profiles:delete', profileId),
  launchProfile: (profileId: string, options?: { url?: string }) =>
    ipcRenderer.invoke('profiles:launch', profileId, options),
  exportProfileCookies: (profileId: string) => ipcRenderer.invoke('profiles:exportCookies', profileId),
  importProfileCookies: (profileId: string) => ipcRenderer.invoke('profiles:importCookies', profileId),
  exportProfiles: () => ipcRenderer.invoke('profiles:export'),
  importProfiles: (mode?: 'merge' | 'replace') => ipcRenderer.invoke('profiles:import', mode),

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
  }) => ipcRenderer.invoke('assets:import', input),
  updateAsset: (asset: ProxyAsset) => ipcRenderer.invoke('assets:update', asset),
  deleteAsset: (assetId: string) => ipcRenderer.invoke('assets:delete', assetId),
  testAsset: (assetId: string) => ipcRenderer.invoke('assets:test', assetId),
  testAllAssets: () => ipcRenderer.invoke('assets:testAll'),
  rotateAsset: (assetId: string) => ipcRenderer.invoke('assets:rotate', assetId),
  exportAssets: () => ipcRenderer.invoke('assets:export'),
  clearAssetAudit: () => ipcRenderer.invoke('assetAudit:clear'),
  launchProfilesBatch: (profileIds: string[]) =>
    ipcRenderer.invoke('profiles:launchBatch', profileIds),
  createProfilesBatch: (input: {
    count: number;
    namePrefix: string;
    nodeId?: string;
    fingerprintProtection?: boolean;
    group?: string;
  }) => ipcRenderer.invoke('profiles:createBatch', input),
  navigateTab: (tabId: string, urlOrQuery: string) => ipcRenderer.invoke('tabs:navigate', tabId, urlOrQuery),
  goBack: (tabId: string) => ipcRenderer.invoke('tabs:goBack', tabId),
  goForward: (tabId: string) => ipcRenderer.invoke('tabs:goForward', tabId),
  reloadTab: (tabId: string, ignoreCache?: boolean) =>
    ipcRenderer.invoke('tabs:reload', tabId, ignoreCache),
  stopTab: (tabId: string) => ipcRenderer.invoke('tabs:stop', tabId),
  setTabNode: (tabId: string, nodeId: string, reloadAfter?: boolean) =>
    ipcRenderer.invoke('tabs:setNode', tabId, nodeId, reloadAfter),
  setTabFingerprint: (tabId: string, enabled: boolean, reloadAfter?: boolean) =>
    ipcRenderer.invoke('tabs:setFingerprint', tabId, enabled, reloadAfter),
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
  detachTabToNewWindow: (tabId: string, screenX?: number, screenY?: number) =>
    ipcRenderer.invoke('tabs:detachToWindow', tabId, screenX, screenY),
  notifyTabDragMove: (dragging: boolean) => ipcRenderer.invoke('tabs:dragMove', dragging),
  reorderTabs: (fromIndex: number, toIndex: number) =>
    ipcRenderer.invoke('tabs:reorder', fromIndex, toIndex),
  showTabContextMenu: (tabId: string) => ipcRenderer.invoke('tabs:showContextMenu', tabId),
  sleepInactiveTabs: () => ipcRenderer.invoke('tabs:sleepInactive'),

  // Chrome / Zip Extensions
  installExtensionZip: (zipPath?: string) => ipcRenderer.invoke('extensions:installZip', zipPath),
  installExtensionFolder: () => ipcRenderer.invoke('extensions:installFolder'),
  toggleExtension: (extId: string, enabled: boolean) =>
    ipcRenderer.invoke('extensions:toggle', extId, enabled),
  reloadExtension: (extId: string) => ipcRenderer.invoke('extensions:reload', extId),
  removeExtension: (extId: string) => ipcRenderer.invoke('extensions:remove', extId),
  openExtensionPage: (extId: string, page: 'popup' | 'options') =>
    ipcRenderer.invoke('extensions:openPage', extId, page),
  openExtensionPopupWindow: (extId: string) => ipcRenderer.invoke('extensions:openPopupWindow', extId),
  openExtensionFolder: (extId: string) => ipcRenderer.invoke('extensions:openFolder', extId),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },

  // AI Agent Control & MCP
  updateAiSettings: (patch: Partial<AiAgentSettings>) => ipcRenderer.invoke('ai:updateSettings', patch),
  getAgentLogs: () => ipcRenderer.invoke('ai:getLogs'),
  clearAgentLogs: () => ipcRenderer.invoke('ai:clearLogs'),
  setAgentPaused: (paused: boolean) => ipcRenderer.invoke('ai:setPaused', paused),
  previewTabSnapshot: (tabId: string) => ipcRenderer.invoke('ai:previewSnapshot', tabId),
  getMcpServerInfo: () => ipcRenderer.invoke('ai:getMcpInfo'),
  saveAiSkill: (skill: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }) =>
    ipcRenderer.invoke('ai:saveSkill', skill),
  deleteAiSkill: (skillId: string) => ipcRenderer.invoke('ai:deleteSkill', skillId),
  runAiSkill: (skillId: string, targets: string[], vars?: Record<string, string>) =>
    ipcRenderer.invoke('ai:runSkill', skillId, targets, vars),
  makeSkillFromTask: (taskId: string, name?: string) =>
    ipcRenderer.invoke('ai:makeSkillFromTask', taskId, name),
  clearAiTasks: () => ipcRenderer.invoke('ai:clearTasks'),

  // Bookmarks, History, Downloads & Clear Data
  addBookmark: (title: string, url: string) => ipcRenderer.invoke('bookmarks:add', title, url),
  removeBookmark: (idOrUrl: string) => ipcRenderer.invoke('bookmarks:remove', idOrUrl),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  getDownloads: () => ipcRenderer.invoke('downloads:get'),
  openDownload: (id: string) => ipcRenderer.invoke('downloads:open', id),
  showDownloadInFolder: (id: string) => ipcRenderer.invoke('downloads:show', id),
  pauseDownload: (id: string) => ipcRenderer.invoke('downloads:pause', id),
  resumeDownload: (id: string) => ipcRenderer.invoke('downloads:resume', id),
  cancelDownload: (id: string) => ipcRenderer.invoke('downloads:cancel', id),
  clearDownloads: () => ipcRenderer.invoke('downloads:clear'),
  clearBrowserData: (opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) =>
    ipcRenderer.invoke('data:clearAll', opts),

  // App Auto-Updater
  getUpdateStatus: () => ipcRenderer.invoke('updater:getStatus'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('updater:cancel'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  openUpdateReleasePage: () => ipcRenderer.invoke('updater:openReleasePage'),
  showDownloadedUpdate: () => ipcRenderer.invoke('updater:showDownloaded'),

  // App Routing & TUN
  listRunningProcesses: () => ipcRenderer.invoke('apps:listProcesses'),
  scanInstalledApps: (forceRefresh?: boolean) => ipcRenderer.invoke('apps:scanInstalled', forceRefresh),
  pickExecutableFile: () => ipcRenderer.invoke('apps:pickExe'),
  addAppRule: (rule: Omit<AppRouteRule, 'id'>) => ipcRenderer.invoke('apps:addRule', rule),
  updateAppRule: (rule: AppRouteRule) => ipcRenderer.invoke('apps:updateRule', rule),
  deleteAppRule: (ruleId: string) => ipcRenderer.invoke('apps:deleteRule', ruleId),
  exportAppRules: () => ipcRenderer.invoke('apps:exportRules'),
  importAppRules: (mode?: 'merge' | 'replace') => ipcRenderer.invoke('apps:importRules', mode),
  getTrafficSnapshot: () => ipcRenderer.invoke('traffic:getSnapshot'),
  closeTrafficConnection: (source: 'browser' | 'tun', connId?: string) =>
    ipcRenderer.invoke('traffic:closeConnection', source, connId),
  getTunDiagnostics: () => ipcRenderer.invoke('tun:getDiagnostics'),
  selectTunGroupNode: (
    groupTag: string,
    targetTag: string,
    options?: { dropStaleConnections?: boolean }
  ) => ipcRenderer.invoke('tun:selectGroupNode', groupTag, targetTag, options),
  retestTunGroupAndDropStale: (groupTag: string) =>
    ipcRenderer.invoke('tun:retestGroupAndDropStale', groupTag),
  updateTunSettings: (settings: Partial<TunSettings>) => ipcRenderer.invoke('tun:updateSettings', settings),
  updateBrowserSettings: (settings: Partial<BrowserSettings>) => ipcRenderer.invoke('browser:updateSettings', settings),
  startTun: () => ipcRenderer.invoke('tun:start'),
  stopTun: () => ipcRenderer.invoke('tun:stop'),
  reloadTun: () => ipcRenderer.invoke('tun:reload'),
  getSystemProxyStatus: () => ipcRenderer.invoke('systemProxy:status'),
  disableSystemProxy: (options?: { permanent?: boolean }) => ipcRenderer.invoke('systemProxy:disable', options),
  restoreSystemProxy: () => ipcRenderer.invoke('systemProxy:restore'),
  clearProxyEnvVars: () => ipcRenderer.invoke('systemProxy:clearEnv'),

  // Window controls
  createNewWindow: (options?: { url?: string; nodeId?: string; incognito?: boolean }) =>
    ipcRenderer.invoke('window:createNew', options),
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  windowToggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  windowIsMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  windowIsFullscreen: () => ipcRenderer.invoke('window:isFullscreen'),
  setWindowTheme: (theme: 'light' | 'dark') => ipcRenderer.invoke('window:setTheme', theme),
  setWindowActiveView: (view: 'browser' | 'ai' | 'routing' | 'settings') =>
    ipcRenderer.invoke('window:setActiveView', view),
  quitApp: () => ipcRenderer.invoke('app:quit'),

  // Push events
  onTabsUpdated: (
    cb: (payload: { tabs: BrowserTabState[]; activeTabId: string | null; splitTabId: string | null }) => void
  ) => subscribe('events:tabsUpdated', cb),
  onStateUpdated: (cb: (state: AppStateSnapshot) => void) => subscribe('events:stateUpdated', cb),
  onLogAppended: (cb: (entry: LogEntry) => void) => subscribe('events:logAppended', cb),
  onTestProgress: (cb: (progress: BatchTestProgress) => void) => subscribe('events:testProgress', cb),
  onWindowMaximized: (cb: (maximized: boolean) => void) => subscribe('events:windowMaximized', cb),
  onWindowFullscreen: (cb: (fullscreen: boolean) => void) => subscribe('events:windowFullscreen', cb),
  onDownloadsUpdated: (cb: (items: DownloadItem[]) => void) => subscribe('events:downloadsUpdated', cb),
  onFindResult: (cb: (result: FindResultPayload) => void) => subscribe('events:findResult', cb),
  onPermissionRequest: (cb: (payload: PermissionRequestPayload) => void) =>
    subscribe('events:permissionRequest', cb),
  onAgentLogAppended: (cb: (entry: AgentActionLogEntry) => void) =>
    subscribe('events:agentLogAppended', cb),
  onTabDropHighlight: (cb: (highlighted: boolean) => void) =>
    subscribe('events:tabDropHighlight', cb),
  onSubscriptionRefreshed: (cb: (notice: SubscriptionRefreshNotice) => void) =>
    subscribe('events:subscriptionRefreshed', cb),
  onShortcutAction: (cb: (action: ShortcutAction) => void) =>
    subscribe('events:shortcutAction', cb),
  onUpdateStatus: (cb: (status: AppUpdateStatus) => void) =>
    subscribe('events:updateStatus', cb),
};

contextBridge.exposeInMainWorld('api', api);
