import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';

import type { AgentControlServer, AgentTabInfo } from '../agent/agentServer';
import type { ExtensionManager } from '../browser/extensionManager';
import type { DetachedTab, TabManager } from '../browser/tabManager';
import type { CountryHealthMonitor } from '../core/countryHealthMonitor';
import type { SingboxManager } from '../core/singboxManager';
import type { SubscriptionAutoRefresher } from '../core/subscriptionRefresher';
import type {
  AgentServerStatus,
  AppStateSnapshot,
  AssetAuditAction,
  BatchTestProgress,
  BrowserProfile,
  DownloadItem,
  LogEntry,
  PermissionRequestPayload,
  ProxyAsset,
  ProxyNode,
  SessionSnapshot,
} from '../../shared/types';
import type { RuntimePerformanceProfile } from '../../shared/performanceProfile';
import type { StateStore } from '../storage/store';
import type { WindowViewId } from '../system/backgroundMode';

export interface WindowContext {
  id: number;
  win: BrowserWindow;
  tabManager: TabManager;
  activeView: WindowViewId;
  /** Set when state/log broadcasts were skipped while this window was hidden/minimized. */
  stateDirty?: boolean;
  logsDirty?: boolean;
}

export interface CreateBrowserWindowOptions {
  x?: number;
  y?: number;
  initialTab?: { url?: string; nodeId?: string; incognito?: boolean };
  initialDetachedTab?: DetachedTab;
  show?: boolean;
  /** Reopen these tabs instead of starting with a blank new tab. */
  restoreSession?: SessionSnapshot | null;
}

/**
 * Shared mutable state and cross-domain helpers for the main-process IPC
 * modules. The object is created once in `index.ts`; getters/setters keep the
 * domain modules in sync with module-level `let` bindings that are reassigned
 * during boot and shutdown.
 */
export interface MainCtx {
  readonly windows: Map<number, WindowContext>;
  readonly store: StateStore;
  readonly singbox: SingboxManager;
  readonly extensionManager: ExtensionManager;
  readonly agentServer: AgentControlServer | null;
  readonly isSmokeTest: boolean;
  readonly capturePreviewDir: string | null;
  bootCoreTask: Promise<void> | null;

  healthMonitor: CountryHealthMonitor | null;
  subAutoRefresher: SubscriptionAutoRefresher | null;
  downloadsList: DownloadItem[];
  isForceQuitting: boolean;
  readonly isShuttingDown: boolean;

  getWindowContext(event: IpcMainInvokeEvent): WindowContext | undefined;
  getFocusedOrAnyWindow(): BrowserWindow | undefined;
  firstWindowContext(): WindowContext | undefined;
  getPreferredWindowContext(windowId?: number): WindowContext | undefined;
  findTabContext(tabId: string): { ctx: WindowContext; tab: AgentTabInfo } | null;
  requireTabWebContents(tabId: string): {
    ctx: WindowContext;
    wc: WebContents;
    isHome: boolean;
  };

  buildSnapshot(): AppStateSnapshot;
  buildDefaultAgentStatus(): AgentServerStatus;
  getPerformanceProfile(): RuntimePerformanceProfile;
  syncWindowVisibility(): void;
  flushWindowOnVisible(ctx: WindowContext): void;
  safeSend(win: BrowserWindow, channel: string, payload: unknown): void;
  sendToAllWindows(channel: string, payload: unknown): void;
  broadcastState(): void;
  broadcastTestProgress(progress: BatchTestProgress): void;
  broadcastDownloads(): void;
  appendAppLog(level: LogEntry['level'], message: string): void;

  getRuntimeNodes(): ProxyNode[];
  startBrowserCoreSafely(): Promise<void>;
  ensureBrowserCoreRunning(): Promise<void>;
  scheduleBrowserCoreIdleCheck(delayMs?: number): void;
  ensureTargetExitIpInBackground(targetId: string | undefined): void;
  ensureTargetFreshInBackground(targetId: string | undefined | null): void;

  resolveProfileForTab(profileId: string | undefined): BrowserProfile | undefined;
  findAssetByRuntimeId(nodeId: string | undefined | null): ProxyAsset | undefined;
  assertAssetConcurrency(nodeId: string | undefined): void;
  recordAssetAudit(
    asset: Pick<ProxyAsset, 'id' | 'name'>,
    action: AssetAuditAction,
    extra?: {
      ok?: boolean;
      profileId?: string;
      profileName?: string;
      tabId?: string;
      detail?: string;
      silent?: boolean;
    },
  ): void;


  syncAllSessionsExtensions(): Promise<void>;
  createBrowserWindow(options?: CreateBrowserWindowOptions): Promise<WindowContext>;

  /** Pending permission prompts are registered by BrowserWindow callbacks. */
  pendingPermissionPrompts: Map<
    string,
    { payload: PermissionRequestPayload; resolve: (allow: boolean, remember?: boolean) => void }
  >;
}
