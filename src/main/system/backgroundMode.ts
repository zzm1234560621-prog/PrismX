export type WindowViewId = 'browser' | 'ai' | 'routing' | 'settings';

export type CloseShortcutBehavior = 'close-tab' | 'close-tab-and-window' | 'close-window';

/**
 * Decides what `Cmd/Ctrl+W` (`close-tab`) or `Shift+Cmd/Ctrl+W` / `Alt+F4`
 * (`close-window`) should close:
 * - Explicit `close-window` always closes the window.
 * - Pressing `Cmd/Ctrl+W` outside the browser tab view (e.g. App Routing,
 *   Settings, AI Hub) closes the window immediately instead of silently closing
 *   a hidden browser tab.
 * - Inside the browser view, closing the last remaining tab closes both the tab
 *   (stopping any audio/video) and the window cleanly.
 */
export function decideCloseShortcutBehavior(opts: {
  action: 'close-tab' | 'close-window';
  activeView: WindowViewId;
  tabCount: number;
}): CloseShortcutBehavior {
  if (opts.action === 'close-window') return 'close-window';
  if (opts.activeView !== 'browser') return 'close-window';
  if (opts.tabCount <= 0) return 'close-window';
  if (opts.tabCount === 1) return 'close-tab-and-window';
  return 'close-tab';
}

/**
 * Returns `true` when closing the last window should hide it to the background
 * tray / menu bar instead of quitting the app (so TUN per-app routing stays alive).
 */
export function shouldHideLastWindowToBackground(opts: {
  isForceQuitting: boolean;
  isAutomatedRun: boolean;
  openWindowCount: number;
  keepRunningInBackground: boolean;
  platform: NodeJS.Platform;
  hasTray: boolean;
}): boolean {
  if (opts.isForceQuitting || opts.isAutomatedRun) return false;
  if (opts.openWindowCount > 1) return false;
  if (!opts.keepRunningInBackground) return false;
  return opts.hasTray || opts.platform === 'darwin';
}

/**
 * Generates an antialiased prism/diamond bitmap (RGBA, 4 bytes/pixel) used for
 * the macOS monochrome template menu-bar icon and Windows/Linux fallback tray icon.
 */
export function createTrayIconRgba(size: number, monochrome: boolean): Buffer {
  const safeSize = Math.max(16, Math.min(128, Math.round(size)));
  const buf = Buffer.alloc(safeSize * safeSize * 4);
  const cx = (safeSize - 1) / 2;
  const cy = (safeSize - 1) / 2;
  const outerR = safeSize * 0.4;
  const innerR = safeSize * 0.16;

  for (let y = 0; y < safeSize; y += 1) {
    for (let x = 0; x < safeSize; x += 1) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const manhattan = dx + dy;
      const inOuter = manhattan <= outerR;
      const inInnerHole = manhattan <= innerR;
      const offset = (y * safeSize + x) * 4;

      if (!inOuter || inInnerHole) {
        buf[offset] = 0;
        buf[offset + 1] = 0;
        buf[offset + 2] = 0;
        buf[offset + 3] = 0;
        continue;
      }

      // Soften outer and inner edges cleanly over 1px
      const outerAlpha = Math.max(0, Math.min(1, outerR - manhattan + 0.75));
      const innerAlpha = Math.max(0, Math.min(1, manhattan - innerR + 0.75));
      const alpha = Math.round(Math.min(outerAlpha, innerAlpha) * 255);

      if (monochrome) {
        buf[offset] = 0;
        buf[offset + 1] = 0;
        buf[offset + 2] = 0;
        buf[offset + 3] = alpha;
      } else {
        // Prism gradient (#3b82f6 -> #6366f1)
        const t = x / Math.max(1, safeSize - 1);
        buf[offset] = Math.round(59 + t * (99 - 59));
        buf[offset + 1] = Math.round(130 + t * (102 - 130));
        buf[offset + 2] = Math.round(246 + t * (241 - 246));
        buf[offset + 3] = alpha;
      }
    }
  }

  return buf;
}
