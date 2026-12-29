import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';

import {
  extractCountryCode,
  getCountryInfoByCode,
  groupNodesByCountry,
  resolveTargetNode,
} from '../shared/countryGroups';
import { resolveDroppedTabTarget } from '../shared/linkDrop';
import { getSearchEngineDisplay } from '../shared/searchEngines';
import type {
  AppStateSnapshot,
  AppUpdateStatus,
  BookmarkItem,
  BrowserTabState,
  DownloadItem,
  FindResultPayload,
  HistoryItem,
  PermissionRequestPayload,
} from '../shared/types';
import AppRoutingView from './components/AppRoutingView';
import AiHubView from './components/AiHubView';
import type { AiHubViewProps } from './components/AiHubView';
import BrowserWorkspace from './components/BrowserWorkspace';
import type { BrowserWorkspaceProps, RightPanelMode } from './components/BrowserWorkspace';
import { Modal } from './components/Modal';
import SettingsView from './components/SettingsView';
import type { SettingsTab, SettingsViewProps } from './components/SettingsView';
import { api, DIRECT_NODE_ID, HOME_TITLE, HOME_URL, hasApi } from './lib/api';
import { errorMessage, formatBytes, formatLatency, nodeAccent, truncate } from './lib/format';
import { useI18n } from './lib/i18n';
import { agentLogStore, logStore, useAgentLogEntries, useLogEntries } from './lib/logStore';
import {
  AlertIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CloseIcon,
  CodeIcon,
  DownloadIcon,
  GlobeIcon,
  HomeIcon,
  LockIcon,
  MoreHorizontalIcon,
  PlusIcon,
  PuzzleIcon,
  ReloadIcon,
  RouteIcon,
  SearchIcon,
  ShieldIcon,
  StarIcon,
  StopIcon,
  UnlockIcon,
} from './lib/Icons';
import { UiContext } from './lib/ui';
import type { ToastTone, UiApi } from './lib/ui';

export type ViewId = 'browser' | 'ai' | 'routing' | 'settings';
type ThemeMode = 'light' | 'dark';

interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ShortcutHandlers {
  openFindBar: () => void;
  toggleBookmark: () => void;
  togglePanel: (mode: Exclude<RightPanelMode, null>) => void;
  handleCaptureScreenshot: () => void;
  handlePrint: () => void;
}

const THEME_KEY = 'multiroute.theme';

function readInitialTheme(): ThemeMode {
  try {
    return window.localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/**
 * Thin connectors keep the existing component prop contracts (`logs` /
 * `agentLogs` arrays) while moving the high-frequency store subscription out
 * of `App`. Only the mounted view that actually displays logs subscribes.
 */
function SettingsViewConnector(props: Omit<SettingsViewProps, 'logs'>) {
  // Logs are rendered by the "General & Core" settings tab.
  const logs = useLogEntries(props.activeTab === 'core');
  return <SettingsView {...props} logs={logs} />;
}

function AiHubViewConnector(props: Omit<AiHubViewProps, 'agentLogs'>) {
  const agentLogs = useAgentLogEntries(true);
  return <AiHubView {...props} agentLogs={agentLogs} />;
}

function BrowserWorkspaceConnector(props: Omit<BrowserWorkspaceProps, 'agentLogs'>) {
  // The AI drawer is the only workspace surface that renders agent logs, so
  // ordinary browsing does not subscribe to them.
  const agentLogs = useAgentLogEntries(props.rightPanel === 'ai');
  return <BrowserWorkspace {...props} agentLogs={agentLogs} />;
}

function TabFavicon({ tab }: { tab: BrowserTabState }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [tab.favicon]);

  if (tab.isLoading) return <span className="spinner spinner-xs" aria-hidden="true" />;
  if (tab.incognito && tab.url === HOME_URL) {
    return <ShieldIcon size={14} />;
  }
  if (tab.url === HOME_URL || !tab.favicon || failed) {
    return <GlobeIcon size={14} />;
  }
  return (
    <img
      style={{ width: 14, height: 14, borderRadius: 3, flex: '0 0 auto' }}
      src={tab.favicon}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

export default function App() {
  const { lang, setLang, t, countryName } = useI18n();
  // Latest translation function for long-lived IPC subscriptions: without this
  // a listener registered while the UI was Chinese kept toasting in Chinese
  // after switching to English.
  const tRef = useRef(t);
  const [snapshot, setSnapshot] = useState<AppStateSnapshot | null>(null);
  const [tabs, setTabs] = useState<BrowserTabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const prevUpdateStageRef = useRef<string>('idle');
  const [dropHighlight, setDropHighlight] = useState(false);
  const [view, setView] = useState<ViewId>('browser');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('nodes');
  const [rightPanel, setRightPanel] = useState<RightPanelMode>(null);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [overlays, setOverlays] = useState<string[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftUrl, setDraftUrl] = useState('');
  const [togglingStealth, setTogglingStealth] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findResult, setFindResult] = useState<FindResultPayload | null>(null);

  const [clearDataOpen, setClearDataOpen] = useState(false);
  const [clearOpts, setClearOpts] = useState({
    cache: true,
    cookies: true,
    history: true,
    downloads: false,
  });
  const [clearingData, setClearingData] = useState(false);

  const [tabSearchOpen, setTabSearchOpen] = useState(false);
  const [tabSearchQuery, setTabSearchQuery] = useState('');
  const [tabSearchSelectedIndex, setTabSearchSelectedIndex] = useState(0);
  const [permissionPrompt, setPermissionPrompt] = useState<PermissionRequestPayload | null>(null);
  const [permissionRemember, setPermissionRemember] = useState(false);

  const toastSeq = useRef(0);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const requestedIpSet = useRef(new Set<string>());
  const prevDownloadStateRef = useRef(new Map<string, DownloadItem['state']>());
  const dragRef = useRef<{
    tabId: string;
    index: number;
    startX: number;
    startY: number;
    pointerId: number;
    el: HTMLDivElement;
    active: boolean;
    detaching: boolean;
    title: string;
    badgeLabel: string;
  } | null>(null);
  const dragMovedRef = useRef(false);
  const lastDragHighlightRef = useRef(false);
  const [linkDropOverTabStrip, setLinkDropOverTabStrip] = useState(false);
  const [linkDraggingInWindow, setLinkDraggingInWindow] = useState(false);
  const linkDragResetTimerRef = useRef<number | null>(null);
  const [dragUi, setDragUi] = useState<{
    tabId: string;
    detaching: boolean;
    x: number;
    y: number;
    title: string;
    badgeLabel: string;
  } | null>(null);

  useEffect(() => {
    const hasLinkPayload = (dt: DataTransfer | null): boolean => {
      if (!dt || !dt.types) return false;
      const types = Array.from(dt.types);
      return (
        types.includes('text/uri-list') ||
        types.includes('text/plain') ||
        types.includes('text/html')
      );
    };
    const clearDragTimers = () => {
      if (linkDragResetTimerRef.current !== null) {
        window.clearTimeout(linkDragResetTimerRef.current);
        linkDragResetTimerRef.current = null;
      }
    };
    const bumpDragActive = (e: DragEvent) => {
      if (!hasLinkPayload(e.dataTransfer)) return;
      setLinkDraggingInWindow(true);
      clearDragTimers();
      linkDragResetTimerRef.current = window.setTimeout(() => {
        setLinkDraggingInWindow(false);
        setLinkDropOverTabStrip(false);
        linkDragResetTimerRef.current = null;
      }, 800);
    };
    const endDrag = () => {
      clearDragTimers();
      setLinkDraggingInWindow(false);
      setLinkDropOverTabStrip(false);
    };
    window.addEventListener('dragenter', bumpDragActive, true);
    window.addEventListener('dragover', bumpDragActive, true);
    window.addEventListener('drop', endDrag, true);
    window.addEventListener('dragend', endDrag, true);
    return () => {
      clearDragTimers();
      window.removeEventListener('dragenter', bumpDragActive, true);
      window.removeEventListener('dragover', bumpDragActive, true);
      window.removeEventListener('drop', endDrag, true);
      window.removeEventListener('dragend', endDrag, true);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    // 原生窗口主题同步：让 Windows 标题栏 / 边框 / 背景跟随应用主题
    if (hasApi()) {
      void api.setWindowTheme?.(theme).catch(() => {});
    }
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    const isLite = snapshot?.performanceInfo?.effectiveMode === 'lite';
    document.documentElement.dataset.liteMode = isLite ? 'true' : 'false';
  }, [snapshot?.performanceInfo?.effectiveMode]);

  const notify = useCallback((message: string, tone: ToastTone = 'info') => {
    toastSeq.current += 1;
    const id = toastSeq.current;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  const openOverlay = useCallback((id: string) => {
    setOverlays((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);

  const closeOverlay = useCallback((id: string) => {
    setOverlays((prev) => prev.filter((x) => x !== id));
  }, []);

  const uiApi = useMemo<UiApi>(
    () => ({ openOverlay, closeOverlay, notify }),
    [openOverlay, closeOverlay, notify],
  );

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const loadAll = useCallback(async () => {
    if (!hasApi()) {
      setLoadError(tRef.current('未检测到 Electron window.api，请使用 npm.cmd start 启动。', 'Electron window.api was not detected. Please launch via npm.cmd start.'));
      return;
    }
    try {
      const [state, tabsPayload, initialLogs, initialAgentLogs, initialDownloads, initialUpdate, maxState, fsState] = await Promise.all([
        api.getState(),
        api.getTabs(),
        api.getLogs(),
        api.getAgentLogs().catch(() => []),
        api.getDownloads().catch(() => []),
        api.getUpdateStatus?.().catch(() => null) ?? Promise.resolve(null),
        api.windowIsMaximized().catch(() => false),
        api.windowIsFullscreen?.().catch(() => false) ?? Promise.resolve(false),
      ]);
      setSnapshot(state);
      if (state.browserSettings?.uiLanguage) {
        setLang(state.browserSettings.uiLanguage);
      }
      setTabs(tabsPayload.tabs);
      setActiveTabId(tabsPayload.activeTabId);
      setSplitTabId(tabsPayload.splitTabId);
      logStore.replaceAll(initialLogs);
      agentLogStore.replaceAll(initialAgentLogs);
      setDownloads(initialDownloads);
      if (initialUpdate) {
        prevUpdateStageRef.current = initialUpdate.stage;
        setUpdateStatus(initialUpdate);
      }
      setIsMaximized(maxState);
      setIsFullscreen(Boolean(fsState));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  const refreshState = useCallback(async () => {
    if (!hasApi()) return;
    setSnapshot(await api.getState());
  }, []);

  const refreshTabs = useCallback(async () => {
    if (!hasApi()) return;
    const payload = await api.getTabs();
    setTabs(payload.tabs);
    setActiveTabId(payload.activeTabId);
    setSplitTabId(payload.splitTabId);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!hasApi()) return;
    const offTabs = api.onTabsUpdated((payload) => {
      setTabs(payload.tabs);
      setActiveTabId(payload.activeTabId);
      setSplitTabId(payload.splitTabId);
    });
    const offState = api.onStateUpdated((next) => {
      setSnapshot(next);
      if (next.browserSettings?.uiLanguage) {
        setLang(next.browserSettings.uiLanguage);
      }
    });
    const offLogs = api.onLogAppended((entry) => {
      // Written straight into the external ring buffer; App does not re-render
      // for every sing-box log line.
      logStore.append(entry);
    });
    const offAgentLogs = api.onAgentLogAppended((entry) => {
      agentLogStore.append(entry);
    });
    const offDropHighlight = api.onTabDropHighlight((highlighted) => {
      setDropHighlight(highlighted);
    });
    const offDownloads = api.onDownloadsUpdated((items) => {
      const prevMap = prevDownloadStateRef.current;
      for (const item of items) {
        const prev = prevMap.get(item.id);
        if (!prev && item.state === 'progressing') {
          notify(
            tRef.current(
              `开始下载：${truncate(item.filename, 28)}（完成后自动保存）`,
              `Downloading: ${truncate(item.filename, 28)}`,
            ),
            'info',
          );
        } else if (prev === 'progressing' && item.state === 'completed') {
          notify(
            tRef.current(`下载完成：${truncate(item.filename, 28)}`, `Download complete: ${truncate(item.filename, 28)}`),
            'success',
          );
        } else if (prev === 'progressing' && item.state === 'interrupted') {
          notify(
            tRef.current(`下载中断：${truncate(item.filename, 28)}`, `Download interrupted: ${truncate(item.filename, 28)}`),
            'error',
          );
        } else if (prev === 'progressing' && item.state === 'cancelled') {
          notify(
            tRef.current(`已取消下载：${truncate(item.filename, 28)}`, `Download canceled: ${truncate(item.filename, 28)}`),
            'info',
          );
        }
        prevMap.set(item.id, item.state);
      }
      setDownloads(items);
    });
    const offUpdateStatus = api.onUpdateStatus?.((nextUpdate) => {
      const prevStage = prevUpdateStageRef.current;
      prevUpdateStageRef.current = nextUpdate.stage;
      setUpdateStatus(nextUpdate);
      if (
        (prevStage === 'idle' || prevStage === 'checking' || prevStage === 'up-to-date') &&
        nextUpdate.stage === 'available' &&
        nextUpdate.latestVersion
      ) {
        notify(
          tRef.current(
            `发现新版本 v${nextUpdate.latestVersion}，可在「设置 → 通用与内核」下载更新`,
            `New version v${nextUpdate.latestVersion} available in Settings → General & Core`,
          ),
          'info',
        );
      } else if (prevStage !== 'downloaded' && nextUpdate.stage === 'downloaded' && nextUpdate.latestVersion) {
        notify(
          tRef.current(
            `PrismX v${nextUpdate.latestVersion} 已下载并校验完成，可点击右上角安装更新`,
            `PrismX v${nextUpdate.latestVersion} downloaded and ready to install`,
          ),
          'success',
        );
      }
    });
    const offFind = api.onFindResult((res) => setFindResult(res));
    const offPermission = api.onPermissionRequest?.((payload) => {
      setPermissionRemember(false);
      setPermissionPrompt(payload);
    });
    const offMax = api.onWindowMaximized((max) => setIsMaximized(max));
    const offFullscreen = api.onWindowFullscreen?.((fs) => setIsFullscreen(Boolean(fs)));
    const offSubRefreshed = api.onSubscriptionRefreshed?.((notice) => {
      void api.getState().then(setSnapshot).catch(() => {});
      if (notice.error) {
        notify(
          notice.auto
            ? tRef.current(`订阅自动刷新失败 (${notice.subName})：${notice.error}`, `Subscription auto-refresh failed (${notice.subName}): ${notice.error}`)
            : tRef.current(`订阅刷新失败 (${notice.subName})：${notice.error}`, `Subscription refresh failed (${notice.subName}): ${notice.error}`),
          'error',
        );
      } else if (notice.auto) {
        const diffText =
          notice.added > 0 || notice.removed > 0
            ? tRef.current(`（+${notice.added} 新增，-${notice.removed} 移除）`, ` (+${notice.added} added, -${notice.removed} removed)`)
            : tRef.current('（节点无变化）', ' (no changes)');
        notify(
          tRef.current(
            `订阅「${notice.subName}」已自动更新 · 共 ${notice.total} 个节点${diffText}`,
            `Subscription "${notice.subName}" auto-updated · ${notice.total} nodes${diffText}`
          ),
          'info',
        );
      }
    });
    return () => {
      offTabs();
      offState();
      offLogs();
      offAgentLogs();
      offDropHighlight();
      offDownloads();
      offUpdateStatus?.();
      offFind();
      offPermission?.();
      offMax();
      offFullscreen?.();
      offSubRefreshed?.();
    };
  }, [notify]);

  // Keep the active tab visible inside the horizontally scrolled strip.
  useEffect(() => {
    tabsScrollRef.current
      ?.querySelector('.edge-tab.is-active')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, tabs.length]);

  const overlayOpen = overlays.length > 0;
  useEffect(() => {
    if (!hasApi()) return;
    void api.setBrowserVisible(view === 'browser' && !overlayOpen).catch(() => {});
  }, [view, overlayOpen]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const splitTab = useMemo(
    () => (splitTabId ? tabs.find((t) => t.id === splitTabId) ?? null : null),
    [tabs, splitTabId],
  );

  useEffect(() => {
    if (!activeTab || activeTab.url === HOME_URL) {
      setDraftUrl('');
    } else {
      setDraftUrl(activeTab.url);
    }
    setFindResult(null);
  }, [activeTab?.id, activeTab?.url]);

  const nodes = snapshot?.nodes ?? [];
  const searchDisplay = useMemo(
    () => getSearchEngineDisplay(snapshot?.browserSettings),
    [snapshot?.browserSettings],
  );
  const bookmarks = snapshot?.bookmarks ?? [];
  const history = snapshot?.history ?? [];
  const extensions = snapshot?.extensions ?? [];
  const enabledQuickExtensions = useMemo(
    () => extensions.filter((ext) => ext.enabled && ext.chromeId).slice(0, 5),
    [extensions],
  );
  const activeDownloads = useMemo(
    () => downloads.filter((d) => d.state === 'progressing'),
    [downloads],
  );
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);

  // Precomputed lookups: the tab strip used to run `resolveTargetNode` and
  // `getCountryInfoByCode` (a full country-rule scan) for every tab on every
  // render. Both are now O(1) map lookups.
  const nodeById = useMemo(() => {
    const map = new Map<string, (typeof nodes)[number]>();
    for (const node of nodes) map.set(node.id, node);
    return map;
  }, [nodes]);

  const countryByCode = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getCountryInfoByCode>>();
    for (const group of countryGroups) {
      map.set(group.code, { code: group.code, name: group.name, flag: group.flag });
    }
    for (const tab of tabs) {
      const code = extractCountryCode(tab.nodeId);
      if (code && !map.has(code)) map.set(code, getCountryInfoByCode(code));
    }
    return map;
  }, [countryGroups, tabs]);

  const tabSearchResults = useMemo(() => {
    const q = tabSearchQuery.trim().toLowerCase();
    if (!q) return tabs;
    return tabs.filter((tab) => `${tab.title} ${tab.url}`.toLowerCase().includes(q));
  }, [tabSearchQuery, tabs]);

  useEffect(() => {
    setTabSearchSelectedIndex(0);
  }, [tabSearchOpen, tabSearchQuery]);

  const activeResolvedNode = useMemo(
    () => (activeTab ? resolveTargetNode(nodes, activeTab.nodeId) : undefined),
    [activeTab, nodes],
  );

  // 自动补查当前标签页激活节点的真实出口 IP（避免出口 IP 长期停留在未查询状态）
  useEffect(() => {
    if (!hasApi() || !activeResolvedNode) return;
    if (activeResolvedNode.exitIp || requestedIpSet.current.has(activeResolvedNode.id)) {
      return;
    }
    requestedIpSet.current.add(activeResolvedNode.id);
    void api.lookupNodeExitIp(activeResolvedNode.id).catch(() => {});
  }, [activeResolvedNode?.id, activeResolvedNode?.exitIp]);

  const isBookmarked = useMemo(
    () => Boolean(activeTab && activeTab.url !== HOME_URL && bookmarks.some((b) => b.url === activeTab.url)),
    [activeTab, bookmarks],
  );

  const activeRoutePillText = useMemo(() => {
    if (!activeTab || activeTab.nodeId === DIRECT_NODE_ID) return t('直连', 'Direct');
    const cCode = extractCountryCode(activeTab.nodeId);
    if (cCode) {
      const info = countryByCode.get(cCode) ?? getCountryInfoByCode(cCode);
      const lat =
        activeResolvedNode && !activeResolvedNode.testError && typeof activeResolvedNode.latencyMs === 'number'
          ? ` ${formatLatency(activeResolvedNode.latencyMs, lang)}`
          : '';
      return `${info.code} ${countryName(info.code, info.name)}${lat}`;
    }
    return truncate(activeResolvedNode?.name ?? t('节点失效', 'Missing'), 14);
  }, [activeResolvedNode, activeTab, countryByCode, countryName, lang, t]);

  const activeRouteHoverTitle = useMemo(() => {
    if (!activeTab || activeTab.nodeId === DIRECT_NODE_ID) {
      return t('当前出口：直连 (本机 IP) — 点击切换或测速', 'Exit: Direct (Local IP) — Click to switch or test');
    }
    if (!activeResolvedNode) {
      return t('当前绑定节点已失效，请重新选择', 'Bound node is missing, please choose another');
    }
    const parts = [t(`节点: ${activeResolvedNode.name}`, `Node: ${activeResolvedNode.name}`)];
    if (typeof activeResolvedNode.latencyMs === 'number') {
      parts.push(t(`延迟: ${formatLatency(activeResolvedNode.latencyMs, lang)}`, `Latency: ${formatLatency(activeResolvedNode.latencyMs, lang)}`));
    }
    parts.push(
      activeResolvedNode.exitIp
        ? t(
            `出口 IP: ${activeResolvedNode.exitIp}${activeResolvedNode.exitLocation ? ` (${activeResolvedNode.exitLocation})` : ''}`,
            `Exit IP: ${activeResolvedNode.exitIp}${activeResolvedNode.exitLocation ? ` (${activeResolvedNode.exitLocation})` : ''}`
          )
        : t('出口 IP: 正在查询或点击探测', 'Exit IP: probing or click to check'),
    );
    return parts.join(' | ');
  }, [activeResolvedNode, activeTab, lang, t]);

  const createTab = useCallback(
    async (nodeId?: string, url?: string, incognito?: boolean) => {
      try {
        await api.createTab({
          ...(nodeId ? { nodeId } : {}),
          ...(url ? { url } : {}),
          ...(incognito ? { incognito: true } : {}),
        });
        setView('browser');
      } catch (err) {
        notify(t(`新建标签页失败：${errorMessage(err)}`, `Failed to create tab: ${errorMessage(err)}`), 'error');
      }
    },
    [notify, t],
  );

  const resumeHistoryEntry = useCallback(
    async (item: HistoryItem) => {
      try {
        await api.createTab({
          url: item.url,
          nodeId: item.nodeId || DIRECT_NODE_ID,
          ...(item.partition ? { partition: item.partition } : {}),
          ...(typeof item.fingerprintProtection === 'boolean'
            ? { fingerprintProtection: item.fingerprintProtection }
            : {}),
          ...(typeof item.zoomFactor === 'number' ? { zoomFactor: item.zoomFactor } : {}),
        });
        setView('browser');
        notify(
          item.partition
            ? t('已恢复历史会话（保留当时 Cookie 与出口环境）', 'History session resumed (cookies and outbound environment restored)')
            : t('已按历史出口重新打开页面', 'Reopened page using its historical outbound route'),
          'success',
        );
      } catch (err) {
        notify(t(`恢复历史会话失败：${errorMessage(err)}`, `Failed to resume history session: ${errorMessage(err)}`), 'error');
      }
    },
    [notify, t],
  );

  const closeTab = useCallback(
    async (tabId: string) => {
      const index = tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) {
        try {
          await api.closeTab(tabId);
        } catch (err) {
          notify(
            t(`关闭标签页失败：${errorMessage(err)}`, `Failed to close tab: ${errorMessage(err)}`),
            'error',
          );
        }
        return;
      }

      const prevTabs = tabs;
      const prevActiveTabId = activeTabId;
      const prevSplitTabId = splitTabId;
      const nextTabs = tabs.filter((tab) => tab.id !== tabId);
      const nextActiveTabId =
        activeTabId === tabId
          ? nextTabs[Math.min(index, Math.max(0, nextTabs.length - 1))]?.id ?? null
          : activeTabId;

      // Optimistic: remove the tab strip entry immediately, then let the main
      // process push the authoritative `tabsUpdated` snapshot.
      setTabs(nextTabs);
      setActiveTabId(nextActiveTabId);
      if (splitTabId === tabId) setSplitTabId(null);

      try {
        await api.closeTab(tabId);
      } catch (err) {
        setTabs(prevTabs);
        setActiveTabId(prevActiveTabId);
        setSplitTabId(prevSplitTabId);
        notify(
          t(`关闭标签页失败：${errorMessage(err)}`, `Failed to close tab: ${errorMessage(err)}`),
          'error',
        );
      }
    },
    [activeTabId, notify, splitTabId, t, tabs],
  );

  const activateTab = useCallback(
    async (tabId: string) => {
      setView('browser');
      // Optimistically flip the active tab so the strip repaints on the same frame;
      // the main process pushes `events:tabsUpdated` right after the IPC call.
      setActiveTabId(tabId);
      if (tabId === splitTabId) {
        setSplitTabId(null);
      }
      void api.activateTab(tabId);
    },
    [splitTabId],
  );

  const navigate = useCallback(
    async (raw: string) => {
      const target = raw.trim();
      if (!target) return;
      setView('browser');
      if (!activeTab) {
        await api.createTab({ url: target });
        return;
      }
      await api.navigateTab(activeTab.id, target);
    },
    [activeTab],
  );

  const goHome = useCallback(async () => {
    if (!activeTab) return;
    setView('browser');
    await api.navigateTab(activeTab.id, HOME_URL);
    await refreshTabs();
  }, [activeTab, refreshTabs]);

  const reloadOrStop = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) return;
    if (activeTab.isLoading) {
      await api.stopTab(activeTab.id);
    } else {
      await api.reloadTab(activeTab.id);
    }
    await refreshTabs();
  }, [activeTab, refreshTabs]);

  const toggleBookmark = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(t('新标签页无需加入收藏夹', 'Start page does not need to be bookmarked'), 'info');
      return;
    }
    const url = activeTab.url;
    const title = activeTab.title || url;
    const wasBookmarked = isBookmarked;
    const previousBookmarks = bookmarks;

    // Optimistic local flip so the omnibox star reacts on the same frame.
    if (wasBookmarked) {
      setSnapshot((prev) =>
        prev ? { ...prev, bookmarks: prev.bookmarks.filter((bookmark) => bookmark.url !== url) } : prev,
      );
    } else {
      const optimisticBookmark: BookmarkItem = {
        id: `optimistic:${url}`,
        title,
        url,
        createdAt: Date.now(),
      };
      setSnapshot((prev) =>
        prev ? { ...prev, bookmarks: [optimisticBookmark, ...prev.bookmarks] } : prev,
      );
    }

    try {
      if (wasBookmarked) {
        await api.removeBookmark(url);
        notify(t('已移出收藏夹', 'Removed from bookmarks'), 'info');
      } else {
        await api.addBookmark(title, url);
        notify(t('已添加到收藏夹', 'Added to bookmarks'), 'success');
      }
      // Reconcile with the authoritative snapshot (real bookmark ids, etc.).
      void refreshState().catch(() => {});
    } catch (err) {
      setSnapshot((prev) => (prev ? { ...prev, bookmarks: previousBookmarks } : prev));
      notify(t(`收藏操作失败：${errorMessage(err)}`, `Bookmark action failed: ${errorMessage(err)}`), 'error');
    }
  }, [activeTab, bookmarks, isBookmarked, notify, refreshState, t]);

  const toggleSplitView = useCallback(async () => {
    setView('browser');
    if (splitTabId) {
      await api.setSplitTab(null);
      await refreshTabs();
      return;
    }
    const currentId = activeTab?.id;
    let secondary = tabs.find((t) => t.id !== currentId);
    if (!secondary) {
      secondary = await api.createTab({});
    }
    if (currentId && secondary.id !== currentId) {
      await api.activateTab(currentId);
    }
    await api.setSplitTab(secondary.id);
    await refreshTabs();
  }, [activeTab?.id, refreshTabs, splitTabId, tabs]);

  const handleZoomChange = useCallback(
    async (nextZoom: number) => {
      if (!activeTab) return;
      const clamped = Math.max(0.5, Math.min(2.0, Number(nextZoom.toFixed(2))));
      await api.setTabZoom(activeTab.id, clamped);
      await refreshTabs();
    },
    [activeTab, refreshTabs],
  );

  const handleCaptureScreenshot = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(t('请先打开网页再进行截图', 'Open a webpage before capturing a screenshot'), 'info');
      return;
    }
    try {
      const res = await api.captureTabScreenshot(activeTab.id);
      if (res.savedPath) {
        notify(t(`截图已复制并保存到：${res.savedPath}`, `Screenshot copied and saved to: ${res.savedPath}`), 'success');
      } else if (res.copied) {
        notify(t('网页截图已复制到剪贴板', 'Screenshot copied to clipboard'), 'success');
      }
    } catch (err) {
      notify(t(`截图失败：${errorMessage(err)}`, `Screenshot failed: ${errorMessage(err)}`), 'error');
    }
  }, [activeTab, notify, t]);

  const handlePrint = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(t('请先打开网页再打印', 'Open a webpage before printing'), 'info');
      return;
    }
    try {
      await api.printTab(activeTab.id);
    } catch (err) {
      notify(t(`打印失败：${errorMessage(err)}`, `Print failed: ${errorMessage(err)}`), 'error');
    }
  }, [activeTab, notify, t]);

  const handleTranslatePage = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(t('请先打开需要翻译的网页', 'Open a webpage to translate'), 'info');
      return;
    }
    const targetLang = lang === 'en-US' ? 'en' : 'zh-CN';
    const targetUrl = `https://translate.google.com/translate?sl=auto&tl=${targetLang}&u=${encodeURIComponent(activeTab.url)}`;
    // Open the translation in a new tab so the original page (and its session
    // state) is never destroyed by a navigation.
    await createTab(activeTab.nodeId, targetUrl);
    notify(
      t('已在新标签页打开 Google 翻译', 'Opened Google Translate in a new tab'),
      'info'
    );
  }, [activeTab, createTab, lang, navigate, notify, t]);

  const isMac =
    (hasApi() ? api.platform : undefined) === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || ''));
  const modLabel = isMac ? 'Cmd' : 'Ctrl';

  const openFindBar = useCallback(() => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(t(`当前是新标签页，打开网页后可使用 ${modLabel}+F 查找`, `Open a webpage to search with ${modLabel}+F`), 'info');
      return;
    }
    setView('browser');
    setFindOpen(true);
    window.setTimeout(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }, 30);
  }, [activeTab, modLabel, notify, t]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindResult(null);
    if (activeTab) {
      void api.stopFindInPage(activeTab.id).catch(() => {});
    }
  }, [activeTab]);

  const runFind = useCallback(
    (query: string, opts?: { forward?: boolean; findNext?: boolean }) => {
      setFindQuery(query);
      if (!activeTab) return;
      if (!query.trim()) {
        setFindResult(null);
        void api.stopFindInPage(activeTab.id).catch(() => {});
        return;
      }
      void api.findInPage(activeTab.id, query, opts).catch(() => {});
    },
    [activeTab],
  );

  const togglePanel = useCallback(
    (mode: Exclude<RightPanelMode, null>) => {
      if (view !== 'browser') {
        setView('browser');
        setRightPanel(mode);
        return;
      }
      setRightPanel((prev) => (prev === mode ? null : mode));
    },
    [view],
  );

  // Keep the shortcut bridge subscription stable: it must not unbind/rebind on
  // every active-tab or bookmark change. The ref always carries the newest
  // handlers.
  const shortcutHandlersRef = useRef<ShortcutHandlers | null>(null);
  useEffect(() => {
    shortcutHandlersRef.current = {
      openFindBar,
      toggleBookmark,
      togglePanel,
      handleCaptureScreenshot,
      handlePrint,
    };
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (findOpen) {
        e.preventDefault();
        closeFindBar();
        return;
      }
      // A modal owns Escape while it is open (it calls stopPropagation too, but
      // this listener is registered first, so check the overlay state as well).
      if (overlayOpen) return;
      if (rightPanel) {
        e.preventDefault();
        setRightPanel(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeFindBar, findOpen, overlayOpen, rightPanel]);

  useEffect(() => {
    if (!hasApi() || !api.onShortcutAction) return;
    return api.onShortcutAction((action) => {
      const handlers = shortcutHandlersRef.current;
      if (!handlers) return;
      switch (action) {
        case 'show-browser-view':
          setView('browser');
          return;
        case 'focus-address':
          setView('browser');
          requestAnimationFrame(() => {
            addressRef.current?.focus();
            addressRef.current?.select();
          });
          return;
        case 'find-in-page':
          setView('browser');
          handlers.openFindBar();
          return;
        case 'tab-search':
          setView('browser');
          setTabSearchQuery('');
          setTabSearchOpen(true);
          return;
        case 'toggle-bookmarks':
          handlers.togglePanel('bookmarks');
          return;
        case 'bookmark-page':
          void handlers.toggleBookmark();
          return;
        case 'toggle-history':
          handlers.togglePanel('history');
          return;
        case 'toggle-downloads':
          handlers.togglePanel('downloads');
          return;
        case 'capture-screenshot':
          void handlers.handleCaptureScreenshot();
          return;
        case 'print-page':
          void handlers.handlePrint();
          return;
        case 'clear-browsing-data':
          setClearDataOpen(true);
          return;
        case 'open-settings':
          setView('settings');
          return;
        case 'open-routing':
          setView('routing');
          return;
      }
    });
  }, []);

  useEffect(() => {
    if (!hasApi()) return;
    void api.setWindowActiveView?.(view).catch(() => {});
  }, [view]);

  const handleClearLogs = useCallback(async () => {
    await api.clearLogs();
    logStore.clear();
    notify(t('日志已清空', 'Logs cleared'), 'success');
  }, [notify, t]);

  const handleClearAgentLogs = useCallback(async () => {
    await api.clearAgentLogs();
    agentLogStore.clear();
    notify(t('AI 操作日志已清空', 'AI action logs cleared'), 'success');
  }, [notify, t]);

  const handleDragPointerMove = useCallback((e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.active) {
      if (Math.hypot(dx, dy) < 6) return;
      drag.active = true;
      dragMovedRef.current = true;
      try {
        drag.el.setPointerCapture(drag.pointerId);
      } catch { /* pointer can be released before capture; drag keeps tracking */ }
    }

    const detaching =
      Math.abs(dy) > 36 ||
      e.clientY < 0 ||
      e.clientY > window.innerHeight ||
      e.clientX < 0 ||
      e.clientX > window.innerWidth;

    drag.detaching = detaching;
    setDragUi({
      tabId: drag.tabId,
      detaching,
      x: e.clientX,
      y: e.clientY,
      title: drag.title,
      badgeLabel: drag.badgeLabel,
    });

    if (detaching || lastDragHighlightRef.current) {
      lastDragHighlightRef.current = detaching;
      void api.notifyTabDragMove(detaching).catch(() => {});
    }

    if (!detaching && tabsScrollRef.current) {
      const tabEls = Array.from(
        tabsScrollRef.current.querySelectorAll<HTMLElement>('.edge-tab[data-tab-index]')
      );
      for (const el of tabEls) {
        const candidateIdx = Number(el.dataset.tabIndex);
        if (!Number.isInteger(candidateIdx) || candidateIdx === drag.index) continue;
        const rect = el.getBoundingClientRect();
        const midX = rect.left + rect.width / 2;
        if (
          (candidateIdx > drag.index && e.clientX > midX) ||
          (candidateIdx < drag.index && e.clientX < midX)
        ) {
          const fromIdx = drag.index;
          drag.index = candidateIdx;
          void api.reorderTabs(fromIdx, candidateIdx);
          break;
        }
      }
    }
  }, []);

  const handleDragPointerUp = useCallback(
    (e: PointerEvent) => {
      window.removeEventListener('pointermove', handleDragPointerMove);
      window.removeEventListener('pointerup', handleDragPointerUp);
      window.removeEventListener('pointercancel', handleDragPointerUp);

      const drag = dragRef.current;
      dragRef.current = null;
      setDragUi(null);
      if (lastDragHighlightRef.current) {
        lastDragHighlightRef.current = false;
        void api.notifyTabDragMove(false).catch(() => {});
      }
      if (!drag) return;
      if (drag.active) {
        try {
          if (drag.el.hasPointerCapture(drag.pointerId)) {
            drag.el.releasePointerCapture(drag.pointerId);
          }
        } catch { /* browser may have released the capture already */ }
        if (drag.detaching) {
          void api.detachTabToNewWindow(drag.tabId, e.screenX, e.screenY);
        }
        window.setTimeout(() => {
          dragMovedRef.current = false;
        }, 50);
      }
    },
    [handleDragPointerMove],
  );

  useEffect(() => {
    return () => {
      window.removeEventListener('pointermove', handleDragPointerMove);
      window.removeEventListener('pointerup', handleDragPointerUp);
      window.removeEventListener('pointercancel', handleDragPointerUp);
    };
  }, [handleDragPointerMove, handleDragPointerUp]);

  const handleConfirmClearData = async () => {
    setClearingData(true);
    try {
      await api.clearBrowserData(clearOpts);
      await refreshState();
      if (clearOpts.downloads) {
        setDownloads(await api.getDownloads().catch(() => []));
      }
      notify(t('已清除所选浏览数据', 'Selected browsing data cleared'), 'success');
      setClearDataOpen(false);
    } catch (err) {
      notify(t(`清除失败：${errorMessage(err)}`, `Failed to clear data: ${errorMessage(err)}`), 'error');
    } finally {
      setClearingData(false);
    }
  };

  const onSubmitOmnibox = (e: FormEvent) => {
    e.preventDefault();
    addressRef.current?.blur();
    if (!draftUrl.trim()) {
      void goHome();
      return;
    }
    void navigate(draftUrl);
  };

  if (!hasApi() || !snapshot) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          {loadError ? <AlertIcon size={24} /> : <span className="spinner spinner-lg" />}
          <h1>{loadError ? t('启动失败', 'Startup Failed') : t('正在打开浏览器…', 'Launching PrismX…')}</h1>
          <p className={loadError ? 'boot-error' : undefined}>
            {loadError ?? t('正在初始化多 IP 引擎与代理内核', 'Initializing multi-IP engine and sing-box core')}
          </p>
          {loadError && hasApi() ? (
            <button type="button" className="btn btn-primary" onClick={() => void loadAll()}>
              {t('重试', 'Retry')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const onTabPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    tab: BrowserTabState,
    index: number,
    badgeLabel: string,
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button.tab-close')) return;
    dragMovedRef.current = false;
    dragRef.current = {
      tabId: tab.id,
      index,
      startX: e.clientX,
      startY: e.clientY,
      pointerId: e.pointerId,
      el: e.currentTarget,
      active: false,
      detaching: false,
      title: tab.title || HOME_TITLE,
      badgeLabel,
    };
    window.addEventListener('pointermove', handleDragPointerMove);
    window.addEventListener('pointerup', handleDragPointerUp);
    window.addEventListener('pointercancel', handleDragPointerUp);
  };

  const core = snapshot.coreStatus;
  const agentStatus = snapshot.agentStatus;

  return (
    <UiContext.Provider value={uiApi}>
      <div className={`app-shell${isMac ? ' is-darwin' : ''}${dropHighlight ? ' is-drop-target' : ''}${isFullscreen && view === 'browser' ? ' is-fullscreen' : ''}`}>
        {dropHighlight ? (
          <div className="window-drop-banner">{t('松开鼠标将标签页合并到此窗口', 'Drop to merge tab into this window')}</div>
        ) : null}

        {dragUi ? (
          <div
            className={`tab-drag-ghost${dragUi.detaching ? ' is-detaching' : ''}`}
            style={{
              left: Math.min(window.innerWidth - 210, Math.max(8, dragUi.x + 10)),
              top: Math.min(window.innerHeight - 52, Math.max(8, dragUi.y + 12)),
            }}
          >
            <div className="tab-drag-ghost-title">{truncate(dragUi.title, 20)}</div>
            <div className="tab-drag-ghost-sub">
              {dragUi.detaching
                ? t('松开弹出独立窗口 / 拖到他窗口合并', 'Release to detach window / drag to merge')
                : t(`排序中 · ${dragUi.badgeLabel}`, `Reordering · ${dragUi.badgeLabel}`)}
            </div>
          </div>
        ) : null}

        {/* Edge / Chrome Row 1: Tab Strip + Native Window Controls */}
        <header
          className={`edge-tabstrip${linkDraggingInWindow ? ' is-link-dragging' : ''}${linkDropOverTabStrip ? ' is-link-drop-target' : ''}`}
          onDragEnter={(e) => {
            const types = e.dataTransfer ? Array.from(e.dataTransfer.types) : [];
            if (
              types.includes('text/uri-list') ||
              types.includes('text/plain') ||
              types.includes('text/html')
            ) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              setLinkDraggingInWindow(true);
              setLinkDropOverTabStrip(true);
            }
          }}
          onDragOver={(e) => {
            const types = e.dataTransfer ? Array.from(e.dataTransfer.types) : [];
            if (
              types.includes('text/uri-list') ||
              types.includes('text/plain') ||
              types.includes('text/html')
            ) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              setLinkDraggingInWindow(true);
              if (!linkDropOverTabStrip) setLinkDropOverTabStrip(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setLinkDropOverTabStrip(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setLinkDropOverTabStrip(false);
            setLinkDraggingInWindow(false);
            const target = resolveDroppedTabTarget(
              e.dataTransfer.getData('text/uri-list'),
              e.dataTransfer.getData('text/plain'),
              e.dataTransfer.getData('text/html'),
              snapshot?.browserSettings,
            );
            if (!target) return;
            void api
              .createTab({
                url: target.url,
                ...(activeTab
                  ? { inheritFromTabId: activeTab.id, insertAfterTabId: activeTab.id }
                  : {}),
              })
              .then(() => setView('browser'))
              .catch((err) => notify(errorMessage(err), 'error'));
          }}
        >
          <div className="edge-tabs-bar">
            <div ref={tabsScrollRef} className="edge-tabs-scroll" role="tablist" aria-label={t('标签页', 'Tabs')}>
              {tabs.map((tab, tabIdx) => {
                const isCur = view === 'browser' && tab.id === activeTab?.id;
                const isDragging = dragUi?.tabId === tab.id;
                const isDetaching = isDragging && dragUi?.detaching;
                const isAiControlled = agentStatus?.activeAgentTabId === tab.id;
                const cCode = extractCountryCode(tab.nodeId);
                const countryInfo = cCode ? countryByCode.get(cCode) : undefined;
                const badgeLabel =
                  tab.nodeId === DIRECT_NODE_ID
                    ? t('直连', 'Direct')
                    : countryInfo
                      ? `${countryInfo.code} ${countryName(countryInfo.code, countryInfo.name)}`
                      : truncate(nodeById.get(tab.nodeId)?.name ?? t('失效', 'Missing'), 7);
                const accent = nodeAccent(tab.nodeId);
                const defaultTabTitle = tab.url === HOME_URL
                  ? tab.incognito
                    ? t('无痕新标签页', 'Private New Tab')
                    : t('新标签页', 'New Tab')
                  : tab.title || t('新标签页', 'New Tab');

                return (
                  <div
                    key={tab.id}
                    data-tab-index={tabIdx}
                    role="tab"
                    aria-selected={isCur}
                    tabIndex={0}
                    className={`edge-tab${isCur ? ' is-active' : ''}${tab.sleeping ? ' is-sleeping' : ''}${isDragging ? ' is-dragging' : ''}${isDetaching ? ' is-detaching' : ''}${tab.nodeId !== DIRECT_NODE_ID ? ' is-proxied' : ' is-direct'}`}
                    onPointerDown={(e) => onTabPointerDown(e, tab, tabIdx, badgeLabel)}
                    onClick={() => {
                      if (dragMovedRef.current) return;
                      void activateTab(tab.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      void api.showTabContextMenu(tab.id);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        void closeTab(tab.id);
                      }
                    }}
                    title={`${tab.sleeping ? `[${t('已休眠省内存 · 点击唤醒', 'Sleeping · Click to wake')}] ` : ''}${tab.incognito ? `[${t('隐私模式', 'Private')}] ` : ''}${defaultTabTitle}`}
                  >
                    <div className="edge-tab-inner">
                      <div className="edge-tab-content">
                        <TabFavicon tab={tab} />
                        <span className="edge-tab-title">
                          {tab.incognito ? t('隐私 · ', 'Private · ') : ''}
                          {defaultTabTitle}
                        </span>
                        {isAiControlled ? (
                          <span className="tab-ai-badge" title={t('AI Agent 最近操作过此标签页', 'Recently controlled by AI Agent')}>
                            AI
                          </span>
                        ) : null}
                        <span
                          className="tab-route-dot"
                          style={tab.nodeId !== DIRECT_NODE_ID ? { background: accent.color } : undefined}
                        />
                        <span
                          className="tab-route-badge"
                          style={
                            tab.nodeId !== DIRECT_NODE_ID
                              ? { borderColor: accent.border, color: accent.color, background: accent.background }
                              : undefined
                          }
                        >
                          {badgeLabel}
                        </span>
                        {tab.proxyFallback ? (
                          <span
                            className="tab-fallback-badge"
                            title={t(
                              '该标签页绑定的节点不可用，已临时回退直连，请注意出口 IP',
                              'Bound node unavailable — this tab fell back to direct. Check its exit IP.'
                            )}
                          >
                            {t('直连', 'Direct')}
                          </span>
                        ) : null}
                        {tab.muted || tab.audible ? (
                          <button
                            type="button"
                            className={`tab-mute${tab.muted ? ' is-muted' : ''}`}
                            title={tab.muted ? t('取消静音', 'Unmute tab') : t('静音标签页', 'Mute tab')}
                            aria-label={tab.muted ? t('取消静音', 'Unmute tab') : t('静音标签页', 'Mute tab')}
                            onClick={(e) => {
                              e.stopPropagation();
                              void api.setTabMuted(tab.id, !tab.muted);
                            }}
                          >
                            {tab.muted ? '🔇' : '🔊'}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="tab-close"
                          aria-label={t('关闭标签页', 'Close tab')}
                          onClick={(e) => {
                            e.stopPropagation();
                            void closeTab(tab.id);
                          }}
                        >
                          <CloseIcon size={11} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              className="edge-newtab-btn"
              title={t(`新建标签页 (${modLabel}+T)`, `New Tab (${modLabel}+T)`)}
              onClick={() => void createTab()}
            >
              <PlusIcon size={15} />
            </button>
            {linkDropOverTabStrip ? (
              <span className="edge-link-drop-hint">
                {t('松开在新标签页打开或搜索（沿用当前 Cookie 与配置）', 'Drop to open link or search in new tab (same cookies & config)')}
              </span>
            ) : null}
          </div>

          {!isMac ? (
            <div className="edge-win-controls">
              <button
                type="button"
                className="win-ctrl-btn"
                title={t('最小化', 'Minimize')}
                onClick={() => void api.windowMinimize()}
              >
                ─
              </button>
              <button
                type="button"
                className="win-ctrl-btn"
                title={isMaximized ? t('向下还原', 'Restore') : t('最大化', 'Maximize')}
                onClick={() => void api.windowToggleMaximize().then(setIsMaximized)}
              >
                {isMaximized ? '❐' : '□'}
              </button>
              <button
                type="button"
                className="win-ctrl-btn is-close"
                title={t('关闭', 'Close')}
                onClick={() => void api.windowClose()}
              >
                ✕
              </button>
            </div>
          ) : null}
        </header>

        {/* Edge / Chrome Row 2: Navigation Toolbar + Omnibox + Route/Tools/Menu */}
        <div className="edge-toolbar">
          <div className="nav-controls">
            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab?.canGoBack}
              title={t('后退', 'Back')}
              onClick={() => activeTab && void api.goBack(activeTab.id).then(refreshTabs)}
            >
              <ArrowLeftIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab?.canGoForward}
              title={t('前进', 'Forward')}
              onClick={() => activeTab && void api.goForward(activeTab.id).then(refreshTabs)}
            >
              <ArrowRightIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab || activeTab.url === HOME_URL}
              title={activeTab?.isLoading ? t('停止', 'Stop') : t(`刷新 (${modLabel}+R)`, `Reload (${modLabel}+R)`)}
              onClick={() => void reloadOrStop()}
            >
              {activeTab?.isLoading ? <StopIcon size={15} /> : <ReloadIcon size={15} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('主页 / 新标签页', 'Home / New Tab')}
              onClick={() => void goHome()}
            >
              <HomeIcon size={15} />
            </button>
          </div>

          <form className="edge-omnibox" onSubmit={onSubmitOmnibox}>
            <span className="omnibox-icon">
              {activeTab?.url.startsWith('https://') ? (
                <LockIcon size={13} />
              ) : activeTab?.url.startsWith('http://') ? (
                <UnlockIcon size={13} />
              ) : (
                <SearchIcon size={13} />
              )}
            </span>
            <input
              ref={addressRef}
              value={draftUrl}
              onChange={(e) => setDraftUrl(e.target.value)}
              placeholder={t(
                `在 ${searchDisplay.name} 上搜索，或者输入网址 (${modLabel}+L)`,
                `Search on ${searchDisplay.name}, or enter URL (${modLabel}+L)`
              )}
              spellCheck={false}
            />
            {activeTab && activeTab.url !== HOME_URL ? (
              <button
                type="button"
                className={`omnibox-star${isBookmarked ? ' is-starred' : ''}`}
                title={
                  isBookmarked
                    ? t(`取消收藏 (${modLabel}+D)`, `Remove bookmark (${modLabel}+D)`)
                    : t(`添加到收藏夹 (${modLabel}+D)`, `Bookmark this tab (${modLabel}+D)`)
                }
                onClick={() => void toggleBookmark()}
              >
                <StarIcon size={14} filled={isBookmarked} />
              </button>
            ) : null}
          </form>

          <div className="toolbar-actions">
            <button
              type="button"
              className={`route-trigger${view === 'browser' && rightPanel === 'route' ? ' is-open' : ''}`}
              title={activeRouteHoverTitle}
              onClick={() => togglePanel('route')}
            >
              <span
                className="node-dot"
                style={{ background: nodeAccent(activeTab?.nodeId).color }}
              />
              <span>{activeRoutePillText}</span>
            </button>

            <button
              type="button"
              data-nav="stealth"
              aria-busy={togglingStealth}
              className={`tool-pill-btn${snapshot.browserSettings?.ultimateStealthMode ? ' is-stealth' : ''}`}
              title={t(
                '伪装模式：自动同步出口时区/语言/地理位置 + Client Hints + OS 匹配 + Canvas/WebGL/Audio/WebRTC 防护 — 点击一键开关',
                'Stealth Mode: auto-sync exit timezone/locale/geolocation + Client Hints + OS match + Canvas/WebGL/Audio/WebRTC shielding — Click to toggle'
              )}
              onClick={async () => {
                if (togglingStealth) return;
                const prevEnabled = Boolean(snapshot.browserSettings?.ultimateStealthMode);
                const nextEnabled = !prevEnabled;
                setTogglingStealth(true);
                setSnapshot((prev) =>
                  prev
                    ? {
                        ...prev,
                        browserSettings: {
                          ...prev.browserSettings,
                          ultimateStealthMode: nextEnabled,
                        },
                      }
                    : prev
                );
                try {
                  await api.updateBrowserSettings({ ultimateStealthMode: nextEnabled });
                  if (view === 'browser' && activeTab && activeTab.url !== HOME_URL) {
                    await api.reloadTab(activeTab.id, true).catch(() => {});
                  }
                  notify(
                    nextEnabled
                      ? t('已开启伪装模式（全维度指纹与出口环境对齐）', 'Stealth Mode enabled (full anti-detect & exit alignment)')
                      : t('已关闭伪装模式', 'Stealth Mode disabled'),
                    'success',
                  );
                } catch (err) {
                  setSnapshot((prev) =>
                    prev
                      ? {
                          ...prev,
                          browserSettings: {
                            ...prev.browserSettings,
                            ultimateStealthMode: prevEnabled,
                          },
                        }
                      : prev
                  );
                  notify(errorMessage(err), 'error');
                } finally {
                  setTogglingStealth(false);
                }
              }}
            >
              <ShieldIcon size={14} />
              <span>{t('伪装', 'Stealth')}</span>
              {snapshot.browserSettings?.ultimateStealthMode ? <span className="stealth-dot" /> : null}
            </button>

            {enabledQuickExtensions.map((ext) => (
              <button
                key={ext.id}
                type="button"
                className="ext-quick-btn"
                title={
                  ext.popupPath
                    ? t(`${ext.name} — 点击打开扩展弹窗`, `${ext.name} — Open extension popup`)
                    : t(`${ext.name} — 点击打开扩展`, `${ext.name} — Open extension`)
                }
                onClick={async () => {
                  try {
                    if (ext.popupPath || ext.optionsPath) {
                      await api.openExtensionPopupWindow(ext.id);
                    } else {
                      togglePanel('extensions');
                    }
                  } catch (err) {
                    notify(errorMessage(err), 'error');
                  }
                }}
              >
                {ext.iconDataUrl ? (
                  <img src={ext.iconDataUrl} alt={ext.name} />
                ) : (
                  <PuzzleIcon size={14} />
                )}
              </button>
            ))}

              <button
                type="button"
                data-nav="routing"
                className={`tool-pill-btn${view === 'routing' ? ' is-active' : ''}`}
                title={t('其他软件分流设置 (TUN 虚拟网卡)', 'App Traffic Routing (TUN)')}
                onClick={() => setView((v) => (v === 'routing' ? 'browser' : 'routing'))}
              >
                <RouteIcon size={15} />
                <span>{t('软件分流', 'App Routing')}</span>
                {core.tunRunning ? <span className="tun-dot" /> : null}
              </button>

              {activeDownloads.length > 0 || (view === 'browser' && rightPanel === 'downloads') ? (
                <button
                  type="button"
                  data-nav="downloads"
                  className={`tool-pill-btn${activeDownloads.length > 0 || (view === 'browser' && rightPanel === 'downloads') ? ' is-active' : ''}`}
                  title={t('查看下载进度与文件', 'View downloads')}
                  onClick={() => togglePanel('downloads')}
                >
                  <DownloadIcon size={14} />
                  <span>
                    {activeDownloads.length > 0
                      ? activeDownloads.every((d) => d.paused)
                        ? t('已暂停', 'Paused')
                        : activeDownloads[0].totalBytes > 0
                          ? `${Math.min(99, Math.round((activeDownloads[0].receivedBytes / activeDownloads[0].totalBytes) * 100))}%`
                          : formatBytes(activeDownloads[0].receivedBytes)
                      : t('下载', 'Downloads')}
                  </span>
                </button>
              ) : null}

              {updateStatus &&
              (updateStatus.stage === 'available' ||
                updateStatus.stage === 'downloading' ||
                updateStatus.stage === 'verifying' ||
                updateStatus.stage === 'downloaded') ? (
                <button
                  type="button"
                  className="tool-pill-btn update-pill"
                  title={t(
                    `PrismX v${updateStatus.latestVersion ?? ''} 更新`,
                    `PrismX v${updateStatus.latestVersion ?? ''} update`,
                  )}
                  onClick={() => {
                    setSettingsTab('core');
                    setView('settings');
                  }}
                >
                  <ReloadIcon size={13} />
                  <span>
                    {updateStatus.stage === 'downloaded'
                      ? t(`安装 v${updateStatus.latestVersion ?? ''}`, `Install v${updateStatus.latestVersion ?? ''}`)
                      : updateStatus.stage === 'downloading'
                        ? updateStatus.totalBytes
                          ? `${Math.min(99, Math.round(((updateStatus.downloadedBytes ?? 0) / updateStatus.totalBytes) * 100))}%`
                          : t('更新中', 'Updating')
                        : updateStatus.stage === 'verifying'
                          ? t('校验中', 'Verifying')
                          : `v${updateStatus.latestVersion ?? ''}`}
                  </span>
                </button>
              ) : null}

              <button
                type="button"
                className="icon-btn"
                title={
                  theme === 'light'
                    ? t('切换到深色模式', 'Switch to Dark Mode')
                    : t('切换到浅色模式', 'Switch to Light Mode')
                }
                onClick={() => setTheme((cur) => (cur === 'light' ? 'dark' : 'light'))}
              >
                {theme === 'light' ? '🌙' : '☀️'}
              </button>

              <button
                type="button"
                className="icon-btn"
                disabled={view !== 'browser' || !activeTab || activeTab.url === HOME_URL}
                title={t('开发者工具', 'Developer Tools')}
                onClick={() => activeTab && void api.openTabDevTools(activeTab.id)}
              >
                <CodeIcon size={15} />
              </button>

              <button
                type="button"
                data-edge-menu="true"
                className={`icon-btn${
                  view === 'settings' ||
                  view === 'ai' ||
                  (view === 'browser' && (rightPanel === 'menu' || rightPanel === 'extensions'))
                    ? ' is-active'
                    : ''
                }`}
                title={t('设置、扩展及其他 (Edge 菜单)', 'Settings, Extensions & More')}
                onClick={() => togglePanel('menu')}
              >
                <MoreHorizontalIcon size={16} />
              </button>
          </div>

          {/* 工具栏顶部 2px 发光加载进度条（GPU 合成，加载中才可见） */}
          <div
            className={`toolbar-progress${view === 'browser' && activeTab?.isLoading ? ' is-loading' : ''}`}
            aria-hidden="true"
          />
        </div>

        {permissionPrompt ? (
          <div className="permission-bar" role="alertdialog" aria-live="polite">
            <div className="permission-text">
              <strong>
                {t('网站请求权限：', 'Permission request: ')}
                {permissionPrompt.permission}
                {permissionPrompt.details ? ` (${permissionPrompt.details})` : ''}
              </strong>
              <span className="permission-origin">{permissionPrompt.origin}</span>
            </div>
            <label className="permission-remember">
              <input
                type="checkbox"
                checked={permissionRemember}
                onChange={(e) => setPermissionRemember(e.target.checked)}
              />
              <span>{t('记住此站选择', 'Remember for this site')}</span>
            </label>
            <div className="permission-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  const current = permissionPrompt;
                  setPermissionPrompt(null);
                  if (current) {
                    void api
                      .respondPermission(current.id, false, permissionRemember)
                      .catch(() => {});
                  }
                }}
              >
                {t('拒绝', 'Block')}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  const current = permissionPrompt;
                  setPermissionPrompt(null);
                  if (current) {
                    void api
                      .respondPermission(current.id, true, permissionRemember)
                      .catch(() => {});
                  }
                }}
              >
                {t('允许', 'Allow')}
              </button>
            </div>
          </div>
        ) : null}

        {/*
          Native WebContentsView starts below the toolbar, so a fixed bottom
          toast was completely hidden while browsing. In the browser view the
          toast host participates in the document flow (just above the
          viewport); other views keep the floating bottom-right stack.
        */}
        <div
          className={`toast-host${view === 'browser' ? ' is-browser-inline' : ''}`}
          role="status"
          aria-live="polite"
        >
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast-${toast.tone}`}>
              {toast.message}
            </div>
          ))}
        </div>

        {/* Main Content Area */}
        <main className="app-content">
          {view === 'browser' ? (
            <BrowserWorkspaceConnector
              activeTab={activeTab}
              splitTab={splitTab}
              nodes={nodes}
              countryGroups={countryGroups}
              bookmarks={bookmarks}
              history={history}
              downloads={downloads}
              extensions={extensions}
              profiles={snapshot?.profiles ?? []}
              proxyAssets={snapshot?.proxyAssets ?? []}
              assetAudit={snapshot?.assetAudit ?? []}
              browserSettings={snapshot.browserSettings}
              aiSettings={snapshot.aiSettings}
              agentStatus={snapshot.agentStatus}
              rightPanel={rightPanel}
              theme={theme}
              isFullscreen={isFullscreen}
              findOpen={findOpen}
              findQuery={findQuery}
              findResult={findResult}
              findInputRef={findInputRef}
              updateStatus={updateStatus}
              onSetRightPanel={setRightPanel}
              onCheckUpdates={() => {
                setSettingsTab('core');
                setView('settings');
                if (!updateStatus || updateStatus.stage === 'idle' || updateStatus.stage === 'up-to-date' || updateStatus.stage === 'error') {
                  void api.checkForUpdates?.();
                }
              }}
              onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              onTabsRefresh={refreshTabs}
              onStateRefresh={refreshState}
              onClearAgentLogs={handleClearAgentLogs}
              onDownloadsRefresh={async () => setDownloads(await api.getDownloads().catch(() => []))}
              onCreateTab={createTab}
              onResumeHistory={resumeHistoryEntry}
              onActivateTab={activateTab}
              onCloseSplit={() => void api.setSplitTab(null).then(refreshTabs)}
              onToggleSplit={() => void toggleSplitView()}
              onNavigate={navigate}
              onZoomChange={handleZoomChange}
              onCaptureScreenshot={() => void handleCaptureScreenshot()}
              onPrint={() => void handlePrint()}
              onTranslate={() => void handleTranslatePage()}
              onOpenFind={openFindBar}
              onCloseFind={closeFindBar}
              onFindQuery={runFind}
              onOpenClearData={() => setClearDataOpen(true)}
              onOpenSettings={(tab = 'nodes') => {
                setSettingsTab(tab);
                setView('settings');
              }}
              onOpenAiMode={() => setView('ai')}
            />
          ) : view === 'ai' ? (
            <AiHubViewConnector
              snapshot={snapshot}
              activeTab={activeTab}
              onRefresh={refreshState}
              onTabsRefresh={refreshTabs}
              onClearAgentLogs={handleClearAgentLogs}
              onBackToBrowser={() => setView('browser')}
            />
          ) : view === 'routing' ? (
            <AppRoutingView snapshot={snapshot} onRefresh={refreshState} />
          ) : (
            <SettingsViewConnector
              snapshot={snapshot}
              updateStatus={updateStatus}
              activeTab={settingsTab}
              onTabChange={setSettingsTab}
              onRefresh={refreshState}
              onClearLogs={handleClearLogs}
              onOpenTabWithNode={(targetId) => createTab(targetId)}
              onOpenUrl={(url) => createTab(undefined, url)}
            />
          )}
        </main>

        {clearDataOpen ? (
          <Modal
            id="clear-data-modal"
            title={t('删除浏览数据', 'Clear Browsing Data')}
            subtitle={t(
              '清理多 IP 浏览器的缓存、Cookie、浏览历史和下载记录（不影响已导入节点）。',
              'Clear cache, cookies, browsing history, and download records (proxy nodes are kept).'
            )}
            size="md"
            onClose={() => setClearDataOpen(false)}
            footer={
              <div className="drawer-btn-row" style={{ width: '100%' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setClearDataOpen(false)}
                >
                  {t('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={clearingData}
                  onClick={() => void handleConfirmClearData()}
                >
                  {clearingData ? t('清理中…', 'Clearing…') : t('立即清除', 'Clear Now')}
                </button>
              </div>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.cache}
                  onChange={(e) => setClearOpts((o) => ({ ...o, cache: e.target.checked }))}
                />
                <span>{t('缓存的图片与页面文件', 'Cached images and files')}</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.cookies}
                  onChange={(e) => setClearOpts((o) => ({ ...o, cookies: e.target.checked }))}
                />
                <span>{t('所有标签页的 Cookie 与站点存储 (LocalStorage / IndexedDB)', 'Cookies and site storage (LocalStorage / IndexedDB) across all tabs')}</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.history}
                  onChange={(e) => setClearOpts((o) => ({ ...o, history: e.target.checked }))}
                />
                <span>{t(`浏览历史记录 (${history.length} 条)`, `Browsing history (${history.length})`)}</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.downloads}
                  onChange={(e) => setClearOpts((o) => ({ ...o, downloads: e.target.checked }))}
                />
                <span>{t(`下载列表记录 (${downloads.length} 条，不删除本地文件)`, `Download history (${downloads.length}, local files are kept)`)}</span>
              </label>
            </div>
          </Modal>
        ) : null}

        {tabSearchOpen ? (
          <Modal
            id="tab-search-modal"
            title={t('搜索标签页', 'Search Tabs')}
            subtitle={t(
              `共 ${tabs.length} 个标签页 (${modLabel}+Shift+A)`,
              `${tabs.length} open tabs (${modLabel}+Shift+A)`,
            )}
            size="md"
            onClose={() => setTabSearchOpen(false)}
          >
            <input
              className="input"
              autoFocus
              placeholder={t('输入标题或网址筛选…', 'Filter by title or URL…')}
              value={tabSearchQuery}
              onChange={(e) => setTabSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setTabSearchSelectedIndex((index) =>
                    tabSearchResults.length === 0
                      ? 0
                      : Math.min(tabSearchResults.length - 1, index + 1),
                  );
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setTabSearchSelectedIndex((index) => Math.max(0, index - 1));
                  return;
                }
                if (e.key !== 'Enter') return;
                const target = tabSearchResults[tabSearchSelectedIndex] ?? tabSearchResults[0];
                if (target) {
                  void activateTab(target.id);
                  setTabSearchOpen(false);
                }
              }}
            />
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                marginTop: 10,
                maxHeight: 320,
                overflowY: 'auto',
              }}
            >
              {tabSearchResults.length === 0 ? (
                <div className="empty-state">
                  {t('没有匹配的标签页', 'No matching tabs')}
                </div>
              ) : (
                tabSearchResults.map((tab, index) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`panel-list-main tab-search-row${index === tabSearchSelectedIndex ? ' is-selected' : ''}`}
                    style={{ textAlign: 'left' }}
                    onMouseEnter={() => setTabSearchSelectedIndex(index)}
                    onClick={() => {
                      void activateTab(tab.id);
                      setTabSearchOpen(false);
                    }}
                  >
                    <span className="panel-list-title">{truncate(tab.title || tab.url, 60)}</span>
                    <span className="panel-list-sub">{truncate(tab.url, 80)}</span>
                  </button>
                ))
              )}
            </div>
          </Modal>
        ) : null}

      </div>
    </UiContext.Provider>
  );
}
