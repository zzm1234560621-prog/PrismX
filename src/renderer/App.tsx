import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';

import {
  extractCountryCode,
  getCountryInfoByCode,
  groupNodesByCountry,
  resolveTargetNode,
} from '../shared/countryGroups';
import { getSearchEngineDisplay } from '../shared/searchEngines';
import type {
  AgentActionLogEntry,
  AppStateSnapshot,
  BrowserTabState,
  DownloadItem,
  FindResultPayload,
  LogEntry,
} from '../shared/types';
import AppRoutingView from './components/AppRoutingView';
import AiHubView from './components/AiHubView';
import BrowserWorkspace from './components/BrowserWorkspace';
import type { RightPanelMode } from './components/BrowserWorkspace';
import { Modal } from './components/Modal';
import SettingsView from './components/SettingsView';
import type { SettingsTab } from './components/SettingsView';
import { api, DIRECT_NODE_ID, HOME_TITLE, HOME_URL, hasApi } from './lib/api';
import { errorMessage, formatLatency, nodeAccent, truncate } from './lib/format';
import {
  AlertIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  CloseIcon,
  CodeIcon,
  GlobeIcon,
  HomeIcon,
  LockIcon,
  MoreHorizontalIcon,
  PlusIcon,
  PuzzleIcon,
  ReloadIcon,
  RouteIcon,
  SearchIcon,
  SettingsIcon,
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

const THEME_KEY = 'multiroute.theme';
const MAX_LOGS = 2000;

function readInitialTheme(): ThemeMode {
  try {
    return window.localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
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
  const [snapshot, setSnapshot] = useState<AppStateSnapshot | null>(null);
  const [tabs, setTabs] = useState<BrowserTabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [agentLogs, setAgentLogs] = useState<AgentActionLogEntry[]>([]);
  const [dropHighlight, setDropHighlight] = useState(false);
  const [view, setView] = useState<ViewId>('browser');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('nodes');
  const [rightPanel, setRightPanel] = useState<RightPanelMode>(null);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [isMaximized, setIsMaximized] = useState(false);
  const [overlays, setOverlays] = useState<string[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftUrl, setDraftUrl] = useState('');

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

  const toastSeq = useRef(0);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const requestedIpSet = useRef(new Set<string>());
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
  const [dragUi, setDragUi] = useState<{
    tabId: string;
    detaching: boolean;
    x: number;
    y: number;
    title: string;
    badgeLabel: string;
  } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);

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

  const loadAll = useCallback(async () => {
    if (!hasApi()) {
      setLoadError('未检测到 Electron window.api，请使用 npm.cmd start 启动。');
      return;
    }
    try {
      const [state, tabsPayload, initialLogs, initialAgentLogs, initialDownloads, maxState] = await Promise.all([
        api.getState(),
        api.getTabs(),
        api.getLogs(),
        api.getAgentLogs().catch(() => []),
        api.getDownloads().catch(() => []),
        api.windowIsMaximized().catch(() => false),
      ]);
      setSnapshot(state);
      setTabs(tabsPayload.tabs);
      setActiveTabId(tabsPayload.activeTabId);
      setSplitTabId(tabsPayload.splitTabId);
      setLogs(initialLogs.slice(-MAX_LOGS));
      setAgentLogs(initialAgentLogs.slice(0, 200));
      setDownloads(initialDownloads);
      setIsMaximized(maxState);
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
    const offState = api.onStateUpdated((next) => setSnapshot(next));
    const offLogs = api.onLogAppended((entry) => {
      setLogs((prev) => [...prev.slice(-(MAX_LOGS - 1)), entry]);
    });
    const offAgentLogs = api.onAgentLogAppended((entry) => {
      setAgentLogs((prev) => [entry, ...prev].slice(0, 200));
    });
    const offDropHighlight = api.onTabDropHighlight((highlighted) => {
      setDropHighlight(highlighted);
    });
    const offDownloads = api.onDownloadsUpdated((items) => setDownloads(items));
    const offFind = api.onFindResult((res) => setFindResult(res));
    const offMax = api.onWindowMaximized((max) => setIsMaximized(max));
    return () => {
      offTabs();
      offState();
      offLogs();
      offAgentLogs();
      offDropHighlight();
      offDownloads();
      offFind();
      offMax();
    };
  }, []);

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
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);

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
    if (!activeTab || activeTab.nodeId === DIRECT_NODE_ID) return '直连';
    const cCode = extractCountryCode(activeTab.nodeId);
    if (cCode) {
      const info = getCountryInfoByCode(cCode);
      const lat =
        activeResolvedNode && !activeResolvedNode.testError && typeof activeResolvedNode.latencyMs === 'number'
          ? ` ${formatLatency(activeResolvedNode.latencyMs)}`
          : '';
      return `${info.code} ${info.name}${lat}`;
    }
    return truncate(activeResolvedNode?.name ?? '节点失效', 14);
  }, [activeResolvedNode, activeTab]);

  const activeRouteHoverTitle = useMemo(() => {
    if (!activeTab || activeTab.nodeId === DIRECT_NODE_ID) {
      return '当前出口：直连 (本机 IP) — 点击切换或测速';
    }
    if (!activeResolvedNode) {
      return '当前绑定节点已失效，请重新选择';
    }
    const parts = [`节点: ${activeResolvedNode.name}`];
    if (typeof activeResolvedNode.latencyMs === 'number') {
      parts.push(`延迟: ${formatLatency(activeResolvedNode.latencyMs)}`);
    }
    parts.push(
      activeResolvedNode.exitIp
        ? `出口 IP: ${activeResolvedNode.exitIp}${activeResolvedNode.exitLocation ? ` (${activeResolvedNode.exitLocation})` : ''}`
        : '出口 IP: 正在查询或点击探测',
    );
    return parts.join(' | ');
  }, [activeResolvedNode, activeTab]);

  const createTab = useCallback(
    async (nodeId?: string, url?: string, incognito?: boolean) => {
      try {
        await api.createTab({
          ...(nodeId ? { nodeId } : {}),
          ...(url ? { url } : {}),
          ...(incognito ? { incognito: true } : {}),
        });
        setView('browser');
        await refreshTabs();
      } catch (err) {
        notify(`新建标签页失败：${errorMessage(err)}`, 'error');
      }
    },
    [notify, refreshTabs],
  );

  const closeTab = useCallback(
    async (tabId: string) => {
      await api.closeTab(tabId);
      await refreshTabs();
    },
    [refreshTabs],
  );

  const activateTab = useCallback(
    async (tabId: string) => {
      setView('browser');
      if (tabId !== activeTabId) {
        await api.activateTab(tabId);
        await refreshTabs();
      }
    },
    [activeTabId, refreshTabs],
  );

  const navigate = useCallback(
    async (raw: string) => {
      const target = raw.trim();
      if (!target) return;
      setView('browser');
      if (!activeTab) {
        await api.createTab({ url: target });
        await refreshTabs();
        return;
      }
      await api.navigateTab(activeTab.id, target);
      await refreshTabs();
    },
    [activeTab, refreshTabs],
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
      notify('新标签页无需加入收藏夹', 'info');
      return;
    }
    try {
      if (isBookmarked) {
        await api.removeBookmark(activeTab.url);
        notify('已移出收藏夹', 'info');
      } else {
        await api.addBookmark(activeTab.title || activeTab.url, activeTab.url);
        notify('已添加到收藏夹', 'success');
      }
      await refreshState();
    } catch (err) {
      notify(`收藏操作失败：${errorMessage(err)}`, 'error');
    }
  }, [activeTab, isBookmarked, notify, refreshState]);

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
      notify('请先打开网页再进行截图', 'info');
      return;
    }
    try {
      const res = await api.captureTabScreenshot(activeTab.id);
      if (res.savedPath) {
        notify(`截图已复制并保存到：${res.savedPath}`, 'success');
      } else if (res.copied) {
        notify('网页截图已复制到剪贴板', 'success');
      }
    } catch (err) {
      notify(`截图失败：${errorMessage(err)}`, 'error');
    }
  }, [activeTab, notify]);

  const handlePrint = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify('请先打开网页再打印', 'info');
      return;
    }
    try {
      await api.printTab(activeTab.id);
    } catch (err) {
      notify(`打印失败：${errorMessage(err)}`, 'error');
    }
  }, [activeTab, notify]);

  const handleTranslatePage = useCallback(async () => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify('请先打开需要翻译的网页', 'info');
      return;
    }
    const targetUrl = `https://translate.google.com/translate?sl=auto&tl=zh-CN&u=${encodeURIComponent(activeTab.url)}`;
    await navigate(targetUrl);
  }, [activeTab, navigate, notify]);

  const isMac =
    (hasApi() ? api.platform : undefined) === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || ''));
  const modLabel = isMac ? 'Cmd' : 'Ctrl';

  const openFindBar = useCallback(() => {
    if (!activeTab || activeTab.url === HOME_URL) {
      notify(`当前是新标签页，打开网页后可使用 ${modLabel}+F 查找`, 'info');
      return;
    }
    setView('browser');
    setFindOpen(true);
    window.setTimeout(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }, 30);
  }, [activeTab, notify]);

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
      setView('browser');
      setRightPanel((prev) => (prev === mode ? null : mode));
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const k = e.key.toLowerCase();

      if (e.key === 'Escape' && findOpen) {
        e.preventDefault();
        closeFindBar();
        return;
      }
      if (e.key === 'F11') {
        e.preventDefault();
        void api.windowToggleFullscreen();
        return;
      }
      if (mod && e.shiftKey && k === 'n') {
        e.preventDefault();
        void createTab(undefined, undefined, true);
      } else if (mod && !e.shiftKey && k === 'n') {
        e.preventDefault();
        void api.createNewWindow();
      } else if (mod && !e.shiftKey && k === 't') {
        e.preventDefault();
        void createTab();
      } else if (mod && !e.shiftKey && k === 'w' && activeTab) {
        e.preventDefault();
        void closeTab(activeTab.id);
      } else if (mod && !e.shiftKey && k === 'l') {
        e.preventDefault();
        setView('browser');
        addressRef.current?.focus();
        addressRef.current?.select();
      } else if ((mod && k === 'r') || e.key === 'F5') {
        e.preventDefault();
        void reloadOrStop();
      } else if (mod && !e.shiftKey && k === 'f') {
        e.preventDefault();
        openFindBar();
      } else if (mod && !e.shiftKey && k === 'h') {
        e.preventDefault();
        togglePanel('history');
      } else if (mod && !e.shiftKey && k === 'j') {
        e.preventDefault();
        togglePanel('downloads');
      } else if (mod && e.shiftKey && k === 'o') {
        e.preventDefault();
        togglePanel('bookmarks');
      } else if (mod && e.shiftKey && k === 's') {
        e.preventDefault();
        void handleCaptureScreenshot();
      } else if (mod && !e.shiftKey && k === 'p') {
        e.preventDefault();
        void handlePrint();
      } else if (mod && e.shiftKey && k === 'm' && activeTab) {
        e.preventDefault();
        void api.detachTabToNewWindow(activeTab.id);
      } else if (mod && e.shiftKey && k === 'delete') {
        e.preventDefault();
        setClearDataOpen(true);
      } else if (mod && !e.shiftKey && k === 'd') {
        e.preventDefault();
        void toggleBookmark();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    isMac,
    activeTab,
    closeFindBar,
    closeTab,
    createTab,
    findOpen,
    handleCaptureScreenshot,
    handlePrint,
    openFindBar,
    reloadOrStop,
    toggleBookmark,
    togglePanel,
  ]);

  const handleClearLogs = useCallback(async () => {
    await api.clearLogs();
    setLogs([]);
    notify('日志已清空', 'success');
  }, [notify]);

  const handleClearAgentLogs = useCallback(async () => {
    await api.clearAgentLogs();
    setAgentLogs([]);
    notify('AI 操作日志已清空', 'success');
  }, [notify]);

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
      } catch {}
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
        } catch {}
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
      notify('已清除所选浏览数据', 'success');
      setClearDataOpen(false);
    } catch (err) {
      notify(`清除失败：${errorMessage(err)}`, 'error');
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
          <h1>{loadError ? '启动失败' : '正在打开浏览器…'}</h1>
          <p className={loadError ? 'boot-error' : undefined}>
            {loadError ?? '正在初始化多 IP 引擎与代理内核'}
          </p>
          {loadError && hasApi() ? (
            <button type="button" className="btn btn-primary" onClick={() => void loadAll()}>
              重试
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
      <div className={`app-shell${isMac ? ' is-darwin' : ''}${dropHighlight ? ' is-drop-target' : ''}`}>
        {dropHighlight ? (
          <div className="window-drop-banner">松开鼠标将标签页合并到此窗口</div>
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
              {dragUi.detaching ? '松开弹出独立窗口 / 拖到他窗口合并' : `排序中 · ${dragUi.badgeLabel}`}
            </div>
          </div>
        ) : null}

        {/* Edge / Chrome Row 1: Tab Strip + Native Window Controls */}
        <header className="edge-tabstrip">
          <div ref={tabsScrollRef} className="edge-tabs-scroll" role="tablist" aria-label="标签页">
            {tabs.map((tab, tabIdx) => {
              const isCur = view === 'browser' && tab.id === activeTab?.id;
              const isDragging = dragUi?.tabId === tab.id;
              const isDetaching = isDragging && dragUi?.detaching;
              const isAiControlled = agentStatus?.activeAgentTabId === tab.id;
              const cCode = extractCountryCode(tab.nodeId);
              const badgeLabel =
                tab.nodeId === DIRECT_NODE_ID
                  ? '直连'
                  : cCode
                    ? `${getCountryInfoByCode(cCode).code} ${getCountryInfoByCode(cCode).name}`
                    : truncate(resolveTargetNode(nodes, tab.nodeId)?.name ?? '失效', 7);
              const accent = nodeAccent(tab.nodeId);

              return (
                <div
                  key={tab.id}
                  data-tab-index={tabIdx}
                  role="tab"
                  aria-selected={isCur}
                  tabIndex={0}
                  className={`edge-tab${isCur ? ' is-active' : ''}${isDragging ? ' is-dragging' : ''}${isDetaching ? ' is-detaching' : ''}`}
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
                  title={tab.incognito ? `[隐私模式] ${tab.title || HOME_TITLE}` : tab.title || HOME_TITLE}
                >
                  <TabFavicon tab={tab} />
                  <span className="edge-tab-title">
                    {tab.incognito ? '隐私 · ' : ''}
                    {tab.title || HOME_TITLE}
                  </span>
                  {isAiControlled ? (
                    <span className="tab-ai-badge" title="AI Agent 最近操作过此标签页">
                      AI
                    </span>
                  ) : null}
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
                  <button
                    type="button"
                    className="tab-close"
                    aria-label="关闭标签页"
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeTab(tab.id);
                    }}
                  >
                    <CloseIcon size={11} />
                  </button>
                </div>
              );
            })}

            <button
              type="button"
              className="edge-newtab-btn"
              title={`新建标签页 (${modLabel}+T)`}
              onClick={() => void createTab()}
            >
              <PlusIcon size={15} />
            </button>
          </div>

          {!isMac ? (
            <div className="edge-win-controls">
              <button
                type="button"
                className="win-ctrl-btn"
                title="最小化"
                onClick={() => void api.windowMinimize()}
              >
                ─
              </button>
              <button
                type="button"
                className="win-ctrl-btn"
                title={isMaximized ? '向下还原' : '最大化'}
                onClick={() => void api.windowToggleMaximize().then(setIsMaximized)}
              >
                {isMaximized ? '❐' : '□'}
              </button>
              <button
                type="button"
                className="win-ctrl-btn is-close"
                title="关闭"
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
              title="后退"
              onClick={() => activeTab && void api.goBack(activeTab.id).then(refreshTabs)}
            >
              <ArrowLeftIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab?.canGoForward}
              title="前进"
              onClick={() => activeTab && void api.goForward(activeTab.id).then(refreshTabs)}
            >
              <ArrowRightIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab || activeTab.url === HOME_URL}
              title={activeTab?.isLoading ? '停止' : `刷新 (${modLabel}+R)`}
              onClick={() => void reloadOrStop()}
            >
              {activeTab?.isLoading ? <StopIcon size={15} /> : <ReloadIcon size={15} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              title="主页 / 新标签页"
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
              placeholder={`在 ${searchDisplay.name} 上搜索，或者输入网址 (${modLabel}+L)`}
              spellCheck={false}
            />
            {activeTab && activeTab.url !== HOME_URL ? (
              <button
                type="button"
                className={`omnibox-star${isBookmarked ? ' is-starred' : ''}`}
                title={isBookmarked ? `取消收藏 (${modLabel}+D)` : `添加到收藏夹 (${modLabel}+D)`}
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

            {enabledQuickExtensions.map((ext) => (
              <button
                key={ext.id}
                type="button"
                className="ext-quick-btn"
                title={ext.popupPath ? `${ext.name} — 点击打开扩展弹窗` : `${ext.name} — 点击打开扩展`}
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
              data-nav="extensions"
              className={`tool-pill-btn${view === 'browser' && rightPanel === 'extensions' ? ' is-active' : ''}`}
              title="管理 Chrome 扩展程序 (.zip / .crx)"
              onClick={() => togglePanel('extensions')}
            >
              <PuzzleIcon size={15} />
              <span>扩展{extensions.length > 0 ? ` (${extensions.length})` : ''}</span>
            </button>

            <button
              type="button"
              data-nav="ai"
              className={`tool-pill-btn${view === 'ai' ? ' is-active' : ''}`}
              title="AI 多 IP 工作台 · 技能 / 已连接 Agent / 历史 / MCP"
              onClick={() => setView((v) => (v === 'ai' ? 'browser' : 'ai'))}
            >
              <BotIcon size={15} />
              <span>AI 模式</span>
              <span
                className={`ai-dot${
                  !agentStatus?.running ? ' is-off' : agentStatus.paused ? ' is-paused' : ''
                }`}
              />
            </button>

            <button
              type="button"
              data-nav="routing"
              className={`tool-pill-btn${view === 'routing' ? ' is-active' : ''}`}
              title="其他软件分流设置 (TUN 虚拟网卡)"
              onClick={() => setView((v) => (v === 'routing' ? 'browser' : 'routing'))}
            >
              <RouteIcon size={15} />
              <span>软件分流</span>
              {core.tunRunning ? <span className="tun-dot" /> : null}
            </button>

            <button
              type="button"
              data-nav="settings"
              className={`tool-pill-btn${view === 'settings' ? ' is-active' : ''}`}
              title="导入节点、订阅、测速与内核设置"
              onClick={() => setView((v) => (v === 'settings' ? 'browser' : 'settings'))}
            >
              <SettingsIcon size={15} />
              <span>设置 ({nodes.length})</span>
            </button>

            <button
              type="button"
              className="icon-btn"
              title={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            >
              {theme === 'light' ? '🌙' : '☀️'}
            </button>

            <button
              type="button"
              className="icon-btn"
              disabled={view !== 'browser' || !activeTab || activeTab.url === HOME_URL}
              title="开发者工具"
              onClick={() => activeTab && void api.openTabDevTools(activeTab.id)}
            >
              <CodeIcon size={15} />
            </button>

            <button
              type="button"
              data-edge-menu="true"
              className={`icon-btn${view === 'browser' && rightPanel === 'menu' ? ' is-active' : ''}`}
              title="设置及其他 (Edge 菜单)"
              onClick={() => togglePanel('menu')}
            >
              <MoreHorizontalIcon size={16} />
            </button>
          </div>
        </div>

        {/* Main Content Area */}
        <main className="app-content">
          {view === 'browser' ? (
            <BrowserWorkspace
              activeTab={activeTab}
              splitTab={splitTab}
              nodes={nodes}
              countryGroups={countryGroups}
              bookmarks={bookmarks}
              history={history}
              downloads={downloads}
              extensions={extensions}
              browserSettings={snapshot.browserSettings}
              aiSettings={snapshot.aiSettings}
              agentStatus={snapshot.agentStatus}
              agentLogs={agentLogs}
              rightPanel={rightPanel}
              theme={theme}
              findOpen={findOpen}
              findQuery={findQuery}
              findResult={findResult}
              findInputRef={findInputRef}
              onSetRightPanel={setRightPanel}
              onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              onTabsRefresh={refreshTabs}
              onStateRefresh={refreshState}
              onClearAgentLogs={handleClearAgentLogs}
              onDownloadsRefresh={async () => setDownloads(await api.getDownloads().catch(() => []))}
              onCreateTab={createTab}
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
            />
          ) : view === 'ai' ? (
            <AiHubView
              snapshot={snapshot}
              activeTab={activeTab}
              agentLogs={agentLogs}
              onRefresh={refreshState}
              onTabsRefresh={refreshTabs}
              onClearAgentLogs={handleClearAgentLogs}
              onBackToBrowser={() => setView('browser')}
            />
          ) : view === 'routing' ? (
            <AppRoutingView snapshot={snapshot} onRefresh={refreshState} />
          ) : (
            <SettingsView
              snapshot={snapshot}
              logs={logs}
              activeTab={settingsTab}
              onTabChange={setSettingsTab}
              onRefresh={refreshState}
              onClearLogs={handleClearLogs}
              onOpenTabWithNode={(targetId) => createTab(targetId)}
            />
          )}
        </main>

        {clearDataOpen ? (
          <Modal
            id="clear-data-modal"
            title="删除浏览数据"
            subtitle="清理多 IP 浏览器的缓存、Cookie、浏览历史和下载记录（不影响已导入节点）。"
            size="md"
            onClose={() => setClearDataOpen(false)}
            footer={
              <div className="drawer-btn-row" style={{ width: '100%' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setClearDataOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={clearingData}
                  onClick={() => void handleConfirmClearData()}
                >
                  {clearingData ? '清理中…' : '立即清除'}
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
                <span>缓存的图片与页面文件</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.cookies}
                  onChange={(e) => setClearOpts((o) => ({ ...o, cookies: e.target.checked }))}
                />
                <span>所有标签页的 Cookie 与站点存储 (LocalStorage / IndexedDB)</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.history}
                  onChange={(e) => setClearOpts((o) => ({ ...o, history: e.target.checked }))}
                />
                <span>浏览历史记录 ({history.length} 条)</span>
              </label>
              <label className="drawer-toggle">
                <input
                  type="checkbox"
                  checked={clearOpts.downloads}
                  onChange={(e) => setClearOpts((o) => ({ ...o, downloads: e.target.checked }))}
                />
                <span>下载列表记录 ({downloads.length} 条，不删除本地文件)</span>
              </label>
            </div>
          </Modal>
        ) : null}

        <div className="toast-host" role="status" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast-${toast.tone}`}>
              {toast.message}
            </div>
          ))}
        </div>
      </div>
    </UiContext.Provider>
  );
}
