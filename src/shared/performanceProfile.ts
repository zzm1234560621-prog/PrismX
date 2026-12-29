import type { BrowserSettings, PerformanceMode } from './types';

const GIB = 1024 * 1024 * 1024;

/** Hosts at or below 8 GiB RAM or 4 logical CPUs auto-select lite mode under `auto`. */
export const LOW_MEMORY_THRESHOLD_BYTES = 8 * GIB;
export const LOW_CPU_THRESHOLD_COUNT = 4;
/** Spare pre-warmed tab view costs ~80 MB idle RAM; only enable on >= 16 GiB balanced hosts. */
export const SPARE_TAB_MIN_MEMORY_BYTES = 16 * GIB;

export interface HostHardwareInfo {
  totalMemBytes: number;
  cpuCount: number;
}

export interface RuntimePerformanceProfile {
  requestedMode: PerformanceMode;
  effectiveMode: 'balanced' | 'lite';
  autoDetectedLite: boolean;
  disableHardwareAcceleration: boolean;
  enableSpareTab: boolean;
  maxAttachedWebTabs: number;
  /** Idle duration (ms) before background web tabs are put to sleep; 0 disables auto-sleep. */
  tabSleepMs: number;
  /** Delay (ms) after hiding to tray before sleeping non-audible tabs to reclaim RAM. */
  traySleepDelayMs: number;
  /** Delay (ms) after hiding to tray before destroying the hidden BrowserWindow to free UI + GPU RAM. */
  trayDestroyWindowDelayMs: number;
  /** Idle duration (ms) before stopping an unused browser-core sing-box process. */
  browserCoreIdleStopMs: number;
  /** Adaptive batch node-test concurrency scaled by host CPU cores & performance mode. */
  nodeTestConcurrency: number;
  /** Adaptive batch proxy-asset test concurrency scaled by host CPU cores & performance mode. */
  assetTestConcurrency: number;
  /** Go runtime memory ceiling for browser-core sing-box. */
  browserCoreGoMemLimit: string;
  /** Go runtime memory ceiling for tun-core sing-box. */
  tunCoreGoMemLimit: string;
  /** Go GC target percentage (`GOGC`). */
  goGcPercent: number;
  /** Node.js V8 heap cap (MB) for the elevated tun-helper process. */
  tunHelperMaxOldSpaceMb: number;
  /** Chromium renderer process cap (0 = Chromium default). */
  rendererProcessLimit: number;
  /** Chromium V8 old-space cap in MB (0 = Chromium default). */
  v8MaxOldSpaceMb: number;
  /** Chromium HTTP disk cache cap in bytes. */
  diskCacheSizeBytes: number;
  /** Chromium media cache cap in bytes. */
  mediaCacheSizeBytes: number;
  /** Disable backdrop blur, transitions, and shadows in the app chrome. */
  reducedVisualEffects: boolean;
  /** Recommended live-traffic poll interval (ms) while the window is visible. */
  trafficPollIntervalMs: number;
}

export function isPerformanceMode(value: unknown): value is PerformanceMode {
  return value === 'auto' || value === 'balanced' || value === 'lite';
}

export function isLowSpecHost(host: HostHardwareInfo): boolean {
  const mem = Number.isFinite(host.totalMemBytes) && host.totalMemBytes > 0 ? host.totalMemBytes : 16 * GIB;
  const cpus = Number.isFinite(host.cpuCount) && host.cpuCount > 0 ? host.cpuCount : 8;
  return mem <= LOW_MEMORY_THRESHOLD_BYTES || cpus <= LOW_CPU_THRESHOLD_COUNT;
}

/**
 * Resolves concrete Electron / Chromium / TabManager / sing-box resource knobs
 * from persisted `BrowserSettings` and host hardware capacity.
 */
export function resolveRuntimePerformanceProfile(
  settings: Partial<BrowserSettings> | null | undefined,
  host: HostHardwareInfo,
): RuntimePerformanceProfile {
  const requestedMode: PerformanceMode = isPerformanceMode(settings?.performanceMode)
    ? settings.performanceMode
    : 'auto';
  const autoDetectedLite = isLowSpecHost(host);
  const effectiveMode: 'balanced' | 'lite' =
    requestedMode === 'lite'
      ? 'lite'
      : requestedMode === 'balanced'
        ? 'balanced'
        : autoDetectedLite
          ? 'lite'
          : 'balanced';

  const isLite = effectiveMode === 'lite';

  // Hardware acceleration: explicit user choice always wins; otherwise disabled in lite mode
  // (eliminating the 300-400 MB GPU process bloat & legacy integrated GPU glitches).
  const disableHardwareAcceleration =
    typeof settings?.hardwareAcceleration === 'boolean'
      ? !settings.hardwareAcceleration
      : isLite;

  // Tab sleep timeout: explicit user choice wins (0 = disabled); otherwise 3m in lite / 15m in balanced.
  const rawSleepMin = settings?.tabSleepMinutes;
  const tabSleepMinutes =
    typeof rawSleepMin === 'number' && Number.isFinite(rawSleepMin)
      ? rawSleepMin <= 0
        ? 0
        : Math.min(240, Math.max(1, Math.round(rawSleepMin)))
      : isLite
        ? 3
        : 15;

  const cpuCount = Number.isFinite(host.cpuCount) && host.cpuCount > 0 ? Math.round(host.cpuCount) : 8;
  const nodeTestConcurrency = isLite
    ? Math.min(8, Math.max(4, cpuCount))
    : Math.min(24, Math.max(6, cpuCount * 2));
  const assetTestConcurrency = isLite
    ? Math.min(6, Math.max(4, cpuCount))
    : Math.min(16, Math.max(4, cpuCount * 2));

  return {
    requestedMode,
    effectiveMode,
    autoDetectedLite,
    disableHardwareAcceleration,
    // `about:home` tabs now defer WebContentsView creation until navigation, so
    // keeping a permanent ~80 MB blank spare renderer process adds zero speed
    // benefit and wastes RAM on every host.
    enableSpareTab: false,
    maxAttachedWebTabs: isLite ? 1 : 2,
    tabSleepMs: tabSleepMinutes > 0 ? tabSleepMinutes * 60_000 : 0,
    traySleepDelayMs: isLite ? 45_000 : 120_000,
    trayDestroyWindowDelayMs: isLite ? 30_000 : 60_000,
    browserCoreIdleStopMs: isLite ? 120_000 : 180_000,
    nodeTestConcurrency,
    assetTestConcurrency,
    browserCoreGoMemLimit: isLite ? '32MiB' : '48MiB',
    tunCoreGoMemLimit: isLite ? '48MiB' : '64MiB',
    goGcPercent: isLite ? 35 : 50,
    tunHelperMaxOldSpaceMb: isLite ? 32 : 48,
    rendererProcessLimit: isLite ? 3 : 0,
    v8MaxOldSpaceMb: isLite ? 256 : 0,
    diskCacheSizeBytes: isLite ? 32 * 1024 * 1024 : 64 * 1024 * 1024,
    mediaCacheSizeBytes: isLite ? 16 * 1024 * 1024 : 32 * 1024 * 1024,
    reducedVisualEffects: isLite,
    trafficPollIntervalMs: isLite ? 3000 : 2000,
  };
}

export interface TrayWindowReleaseInput {
  enabled: boolean;
  keepRunningInBackground: boolean;
  hasTray: boolean;
  isAutomatedRun: boolean;
  isForceQuitting: boolean;
  isVisible: boolean;
  hasAudibleTab: boolean;
  hasActiveDownload: boolean;
  hasRecentAgentActivity: boolean;
}

/**
 * Pure policy deciding whether a hidden tray window may be safely destroyed
 * to reclaim its Electron renderer + GPU process (~150-300 MB RAM).
 * Always preserves active media playback, in-progress downloads, and live AI sessions.
 */
export function shouldDestroyHiddenWindowInTray(input: TrayWindowReleaseInput): boolean {
  if (!input.enabled || !input.keepRunningInBackground || !input.hasTray) return false;
  if (input.isAutomatedRun || input.isForceQuitting || input.isVisible) return false;
  if (input.hasAudibleTab || input.hasActiveDownload || input.hasRecentAgentActivity) return false;
  return true;
}

/** Builds minimal Go runtime memory tuning env vars for a sing-box child process. */
export function buildSingboxMemoryEnv(
  profile: Pick<RuntimePerformanceProfile, 'goGcPercent' | 'browserCoreGoMemLimit' | 'tunCoreGoMemLimit'>,
  role: 'browser' | 'tun',
): Record<string, string> {
  return {
    GOGC: String(profile.goGcPercent),
    GOMEMLIMIT: role === 'tun' ? profile.tunCoreGoMemLimit : profile.browserCoreGoMemLimit,
  };
}
