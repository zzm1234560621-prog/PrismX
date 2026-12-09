import type { TunStack } from './types';

/**
 * TUN stack defaults and migration rules.
 *
 * `gvisor` works around the Windows 11 TCP LAST_ACK deadlock that makes TUN traffic stall
 * (see the "解决 Win11 卡顿/超时" note in the UI), but on macOS/Linux the kernel stack
 * ("system") is faster and does not have that bug, so it is the better default there.
 */
export function defaultTunStackFor(platform: NodeJS.Platform = process.platform): TunStack {
  return platform === 'win32' ? 'gvisor' : 'system';
}

export function isTunStack(value: unknown): value is TunStack {
  return value === 'system' || value === 'gvisor' || value === 'mixed';
}

/**
 * Resolves the stack to use for a stored state file.
 *
 * - Never-migrated legacy states (pre-`stackMigrated`) always forced gVisor for the Windows
 *   fix; they are re-defaulted per platform instead.
 * - States that predate `stackUserChosen` cannot tell "the user picked gVisor" from "we
 *   forced it on them", so on macOS/Linux a stored `gvisor` is treated as the old forced
 *   default and switched to the platform default once. Users who really want gVisor keep
 *   it as soon as they pick it again (that choice is recorded from now on).
 * - An explicit choice is always preserved.
 */
export function resolveTunStack(input: {
  savedStack?: unknown;
  migrated?: boolean;
  userChosen?: boolean;
  platform?: NodeJS.Platform;
}): TunStack {
  const platformDefault = defaultTunStackFor(input.platform);
  const saved = isTunStack(input.savedStack) ? input.savedStack : null;

  if (!input.migrated) return platformDefault;
  if (saved === null) return platformDefault;
  if (input.userChosen) return saved;
  if ((input.platform ?? process.platform) !== 'win32' && saved === 'gvisor') {
    return platformDefault;
  }
  return saved;
}
