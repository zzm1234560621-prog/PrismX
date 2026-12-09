export type ShortcutAction =
  | 'new-tab'
  | 'reopen-closed-tab'
  | 'close-tab'
  | 'close-window'
  | 'new-window'
  | 'new-incognito-tab'
  | 'detach-tab'
  | 'focus-address'
  | 'tab-search'
  | 'reload'
  | 'hard-reload'
  | 'go-back'
  | 'go-forward'
  | 'next-tab'
  | 'prev-tab'
  | 'select-tab-1'
  | 'select-tab-2'
  | 'select-tab-3'
  | 'select-tab-4'
  | 'select-tab-5'
  | 'select-tab-6'
  | 'select-tab-7'
  | 'select-tab-8'
  | 'select-last-tab'
  | 'find-in-page'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'toggle-fullscreen'
  | 'toggle-devtools'
  | 'toggle-bookmarks'
  | 'bookmark-page'
  | 'toggle-history'
  | 'toggle-downloads'
  | 'capture-screenshot'
  | 'print-page'
  | 'clear-browsing-data'
  | 'open-settings'
  | 'open-routing'
  | 'show-browser-view';

export interface ShortcutKeyInput {
  type?: string;
  key: string;
  code?: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
  isAutoRepeat?: boolean;
}

const REPEAT_ALLOWED_ACTIONS = new Set<ShortcutAction>([
  'zoom-in',
  'zoom-out',
  'next-tab',
  'prev-tab',
]);

function applyRepeatGuard(action: ShortcutAction | null, isAutoRepeat?: boolean): ShortcutAction | null {
  if (!action) return null;
  if (isAutoRepeat && !REPEAT_ALLOWED_ACTIONS.has(action)) return null;
  return action;
}

function matchKeyOrCode(input: ShortcutKeyInput, expectedCode: string, expectedKeys: string[]): boolean {
  if (input.code && input.code === expectedCode) return true;
  const k = (input.key || '').toLowerCase();
  return expectedKeys.includes(k);
}

/**
 * Pure cross-platform browser shortcut matcher (`darwin` | `win32` | `linux`).
 *
 * Designed for Electron `before-input-event` (both shell BrowserWindow and
 * embedded `WebContentsView` tabs), so shortcuts keep working regardless of
 * whether focus is in the address bar or inside a webpage, and under IME or
 * macOS Option-modified dead keys (via `input.code`).
 *
 * Intentionally leaves text editing (`Ctrl/Cmd+C/V/X/A/Z`), `Escape`,
 * macOS Hide App (`Cmd+H`), and macOS cursor navigation (`Cmd+Left/Right`)
 * untouched so OS/page text editing never breaks.
 */
export function matchShortcutInput(
  input: ShortcutKeyInput,
  platform: NodeJS.Platform = process.platform,
): ShortcutAction | null {
  if (input.type && input.type !== 'keyDown') return null;

  const isMac = platform === 'darwin';
  const ctrl = Boolean(input.control);
  const meta = Boolean(input.meta);
  const shift = Boolean(input.shift);
  const alt = Boolean(input.alt);
  const mod = isMac ? meta : ctrl;
  const otherMod = isMac ? ctrl : meta;
  const code = input.code || '';
  const k = (input.key || '').toLowerCase();

  let matched: ShortcutAction | null = null;

  // 1. Function keys
  if (!ctrl && !alt && !meta && !shift) {
    if (code === 'F11' || k === 'f11') matched = 'toggle-fullscreen';
    else if (code === 'F12' || k === 'f12') matched = 'toggle-devtools';
    else if (!isMac && (code === 'F6' || k === 'f6')) matched = 'focus-address';
  }
  if (!matched && !alt && !meta && (code === 'F5' || k === 'f5')) {
    matched = ctrl || shift ? 'hard-reload' : 'reload';
  }

  // 2. macOS native fullscreen (Ctrl+Cmd+F)
  if (!matched && isMac && ctrl && meta && !alt && !shift && matchKeyOrCode(input, 'KeyF', ['f'])) {
    matched = 'toggle-fullscreen';
  }

  // 3. Tab cycling (Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PageUp/PageDown + macOS Option+Cmd+Arrows)
  if (!matched && ctrl && !meta && !alt) {
    if (code === 'Tab' || k === 'tab') {
      matched = shift ? 'prev-tab' : 'next-tab';
    } else if (!shift && (code === 'PageDown' || k === 'pagedown')) {
      matched = 'next-tab';
    } else if (!shift && (code === 'PageUp' || k === 'pageup')) {
      matched = 'prev-tab';
    }
  }
  if (!matched && isMac && meta && alt && !ctrl && !shift) {
    if (code === 'ArrowRight' || k === 'arrowright') matched = 'next-tab';
    else if (code === 'ArrowLeft' || k === 'arrowleft') matched = 'prev-tab';
    else if (matchKeyOrCode(input, 'KeyI', ['i'])) matched = 'toggle-devtools';
    else if (matchKeyOrCode(input, 'KeyB', ['b'])) matched = 'toggle-bookmarks';
    else if (matchKeyOrCode(input, 'KeyL', ['l'])) matched = 'toggle-downloads';
  }

  // 4. Back / Forward / Alt+D / Alt+F4
  if (!matched && !isMac && alt && !ctrl && !meta && !shift) {
    if (code === 'ArrowLeft' || k === 'arrowleft') matched = 'go-back';
    else if (code === 'ArrowRight' || k === 'arrowright') matched = 'go-forward';
    else if (matchKeyOrCode(input, 'KeyD', ['d'])) matched = 'focus-address';
    else if (code === 'F4' || k === 'f4') matched = 'close-window';
  }
  if (!matched && isMac && meta && !ctrl && !alt && !shift) {
    if (code === 'BracketLeft' || k === '[') matched = 'go-back';
    else if (code === 'BracketRight' || k === ']') matched = 'go-forward';
  }

  // 5. Primary modifier shortcuts (Cmd on macOS, Ctrl on Windows/Linux)
  if (!matched && mod && !otherMod && !alt) {
    if (!shift) {
      if (matchKeyOrCode(input, 'KeyT', ['t'])) matched = 'new-tab';
      else if (matchKeyOrCode(input, 'KeyW', ['w'])) matched = 'close-tab';
      else if (!isMac && (code === 'F4' || k === 'f4')) matched = 'close-tab';
      else if (matchKeyOrCode(input, 'KeyN', ['n'])) matched = 'new-window';
      else if (matchKeyOrCode(input, 'KeyL', ['l'])) matched = 'focus-address';
      else if (matchKeyOrCode(input, 'KeyR', ['r'])) matched = 'reload';
      else if (matchKeyOrCode(input, 'KeyF', ['f'])) matched = 'find-in-page';
      else if (matchKeyOrCode(input, 'KeyD', ['d'])) matched = 'bookmark-page';
      else if (matchKeyOrCode(input, 'KeyP', ['p'])) matched = 'print-page';
      else if (code === 'Comma' || k === ',') matched = 'open-settings';
      else if (!isMac && matchKeyOrCode(input, 'KeyH', ['h'])) matched = 'toggle-history';
      else if (isMac && matchKeyOrCode(input, 'KeyY', ['y'])) matched = 'toggle-history';
      else if (matchKeyOrCode(input, 'KeyJ', ['j'])) matched = 'toggle-downloads';
      else if (code === 'Equal' || code === 'NumpadAdd' || k === '=' || k === '+') matched = 'zoom-in';
      else if (code === 'Minus' || code === 'NumpadSubtract' || k === '-' || k === '_') matched = 'zoom-out';
      else if (code === 'Digit0' || code === 'Numpad0' || k === '0') matched = 'zoom-reset';
      else if (code === 'Digit1' || k === '1') matched = 'select-tab-1';
      else if (code === 'Digit2' || k === '2') matched = 'select-tab-2';
      else if (code === 'Digit3' || k === '3') matched = 'select-tab-3';
      else if (code === 'Digit4' || k === '4') matched = 'select-tab-4';
      else if (code === 'Digit5' || k === '5') matched = 'select-tab-5';
      else if (code === 'Digit6' || k === '6') matched = 'select-tab-6';
      else if (code === 'Digit7' || k === '7') matched = 'select-tab-7';
      else if (code === 'Digit8' || k === '8') matched = 'select-tab-8';
      else if (code === 'Digit9' || k === '9') matched = 'select-last-tab';
    } else {
      if (matchKeyOrCode(input, 'KeyT', ['t'])) matched = 'reopen-closed-tab';
      else if (matchKeyOrCode(input, 'KeyA', ['a'])) matched = 'tab-search';
      else if (matchKeyOrCode(input, 'KeyW', ['w'])) matched = 'close-window';
      else if (matchKeyOrCode(input, 'KeyN', ['n'])) matched = 'new-incognito-tab';
      else if (matchKeyOrCode(input, 'KeyR', ['r'])) matched = 'hard-reload';
      else if (matchKeyOrCode(input, 'KeyO', ['o'])) matched = 'toggle-bookmarks';
      else if (matchKeyOrCode(input, 'KeyS', ['s'])) matched = 'capture-screenshot';
      else if (matchKeyOrCode(input, 'KeyM', ['m'])) matched = 'detach-tab';
      else if (!isMac && matchKeyOrCode(input, 'KeyI', ['i'])) matched = 'toggle-devtools';
      else if (isMac && matchKeyOrCode(input, 'KeyJ', ['j'])) matched = 'toggle-downloads';
      else if (code === 'Equal' || k === '+' || k === '=') matched = 'zoom-in';
      else if (
        code === 'Delete' ||
        k === 'delete' ||
        (isMac && (code === 'Backspace' || k === 'backspace'))
      ) {
        matched = 'clear-browsing-data';
      }
    }
  }

  return applyRepeatGuard(matched, input.isAutoRepeat);
}

const MAC_LABELS: Record<ShortcutAction, string> = {
  'new-tab': '⌘T',
  'reopen-closed-tab': '⇧⌘T',
  'close-tab': '⌘W',
  'close-window': '⇧⌘W',
  'new-window': '⌘N',
  'new-incognito-tab': '⇧⌘N',
  'detach-tab': '⇧⌘M',
  'focus-address': '⌘L',
  'tab-search': '⇧⌘A',
  reload: '⌘R',
  'hard-reload': '⇧⌘R',
  'go-back': '⌘[',
  'go-forward': '⌘]',
  'next-tab': '⌃Tab',
  'prev-tab': '⌃⇧Tab',
  'select-tab-1': '⌘1',
  'select-tab-2': '⌘2',
  'select-tab-3': '⌘3',
  'select-tab-4': '⌘4',
  'select-tab-5': '⌘5',
  'select-tab-6': '⌘6',
  'select-tab-7': '⌘7',
  'select-tab-8': '⌘8',
  'select-last-tab': '⌘9',
  'find-in-page': '⌘F',
  'zoom-in': '⌘+',
  'zoom-out': '⌘-',
  'zoom-reset': '⌘0',
  'toggle-fullscreen': '⌃⌘F',
  'toggle-devtools': '⌥⌘I',
  'toggle-bookmarks': '⇧⌘O',
  'bookmark-page': '⌘D',
  'toggle-history': '⌘Y',
  'toggle-downloads': '⌘J',
  'capture-screenshot': '⇧⌘S',
  'print-page': '⌘P',
  'clear-browsing-data': '⇧⌘⌫',
  'open-settings': '⌘,',
  'open-routing': '',
  'show-browser-view': '',
};

const WIN_LINUX_LABELS: Record<ShortcutAction, string> = {
  'new-tab': 'Ctrl+T',
  'reopen-closed-tab': 'Ctrl+Shift+T',
  'close-tab': 'Ctrl+W',
  'close-window': 'Ctrl+Shift+W',
  'new-window': 'Ctrl+N',
  'new-incognito-tab': 'Ctrl+Shift+N',
  'detach-tab': 'Ctrl+Shift+M',
  'focus-address': 'Ctrl+L',
  'tab-search': 'Ctrl+Shift+A',
  reload: 'Ctrl+R',
  'hard-reload': 'Ctrl+Shift+R',
  'go-back': 'Alt+←',
  'go-forward': 'Alt+→',
  'next-tab': 'Ctrl+Tab',
  'prev-tab': 'Ctrl+Shift+Tab',
  'select-tab-1': 'Ctrl+1',
  'select-tab-2': 'Ctrl+2',
  'select-tab-3': 'Ctrl+3',
  'select-tab-4': 'Ctrl+4',
  'select-tab-5': 'Ctrl+5',
  'select-tab-6': 'Ctrl+6',
  'select-tab-7': 'Ctrl+7',
  'select-tab-8': 'Ctrl+8',
  'select-last-tab': 'Ctrl+9',
  'find-in-page': 'Ctrl+F',
  'zoom-in': 'Ctrl++',
  'zoom-out': 'Ctrl+-',
  'zoom-reset': 'Ctrl+0',
  'toggle-fullscreen': 'F11',
  'toggle-devtools': 'F12',
  'toggle-bookmarks': 'Ctrl+Shift+O',
  'bookmark-page': 'Ctrl+D',
  'toggle-history': 'Ctrl+H',
  'toggle-downloads': 'Ctrl+J',
  'capture-screenshot': 'Ctrl+Shift+S',
  'print-page': 'Ctrl+P',
  'clear-browsing-data': 'Ctrl+Shift+Del',
  'open-settings': 'Ctrl+,',
  'open-routing': '',
  'show-browser-view': '',
};

export function formatShortcutLabel(
  action: ShortcutAction,
  platform: NodeJS.Platform = 'win32',
): string {
  return platform === 'darwin' ? MAC_LABELS[action] : WIN_LINUX_LABELS[action];
}
