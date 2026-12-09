import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUTOSTART_MINIMIZED_FLAG = '--autostart-minimized';

export interface AutoLaunchExecOptions {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  minimized?: boolean;
  existsSync?: (filePath: string) => boolean;
}

export interface AutoLaunchCommand {
  path: string;
  args: string[];
}

export interface ElectronAutoLaunchAppLike {
  isPackaged: boolean;
  getAppPath: () => string;
  getLoginItemSettings?: () => {
    wasOpenedAsHidden?: boolean;
  };
  setLoginItemSettings: (settings: {
    openAtLogin: boolean;
    openAsHidden?: boolean;
    path?: string;
    args?: string[];
  }) => void;
}

/**
 * Resolve the executable path and CLI arguments for OS login-item / XDG
 * autostart registration across Windows, macOS, and Linux.
 */
export function resolveAutoLaunchExec(options: AutoLaunchExecOptions): AutoLaunchCommand {
  const minimizedArgs = options.minimized ? [AUTOSTART_MINIMIZED_FLAG] : [];
  if (!options.isPackaged) {
    return {
      path: options.execPath,
      args: [options.appPath, ...minimizedArgs],
    };
  }

  if (options.platform === 'linux') {
    const checkExists = options.existsSync ?? fs.existsSync;
    const launcherPath = path.posix.join(path.posix.dirname(options.execPath), 'prismx-launch.sh');
    const nativeLauncherPath = path.join(path.dirname(options.execPath), 'prismx-launch.sh');
    const preferred =
      checkExists(nativeLauncherPath) || checkExists(launcherPath)
        ? path.posix.join(path.posix.dirname(options.execPath), 'prismx-launch.sh')
        : options.execPath;
    return {
      path: preferred,
      args: minimizedArgs,
    };
  }

  return {
    path: options.execPath,
    args: minimizedArgs,
  };
}

function quoteDesktopExecArg(value: string): string {
  if (!value || /[\s"'\\$`!*?;&|<>()[\]{}]/.test(value)) {
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Render an XDG `.desktop` autostart entry for Linux desktop environments.
 */
export function buildLinuxAutostartDesktopEntry(command: AutoLaunchCommand): string {
  const execTokens = [command.path, ...command.args].map(quoteDesktopExecArg).join(' ');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=PrismX',
    'Comment=PrismX Multi-IP Browser & TUN Router',
    `Exec=${execTokens}`,
    'Terminal=false',
    'Categories=Network;WebBrowser;',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export interface LinuxAutostartOptions {
  enabled: boolean;
  execPath: string;
  args: string[];
  xdgConfigHome?: string;
  homedir?: string;
}

/**
 * Install or remove the per-user `~/.config/autostart/prismx.desktop` file.
 */
export function applyLinuxAutostart(options: LinuxAutostartOptions): string {
  const baseConfig =
    options.xdgConfigHome && options.xdgConfigHome.trim()
      ? options.xdgConfigHome.trim()
      : path.join(options.homedir || os.homedir(), '.config');
  const autostartDir = path.join(baseConfig, 'autostart');
  const desktopFile = path.join(autostartDir, 'prismx.desktop');

  if (!options.enabled) {
    fs.rmSync(desktopFile, { force: true });
    return desktopFile;
  }

  fs.mkdirSync(autostartDir, { recursive: true });
  const content = buildLinuxAutostartDesktopEntry({
    path: options.execPath,
    args: options.args,
  });
  fs.writeFileSync(desktopFile, content, 'utf8');
  return desktopFile;
}

/**
 * macOS 13 (Ventura) replaced login items with SMAppService and Electron's
 * `openAsHidden` / `wasOpenedAsHidden` are silently ignored there. Reporting this
 * explicitly beats the old behaviour of pretending the setting took effect.
 */
export function macAutoLaunchHiddenSupported(
  systemVersion: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return true;
  const major = Number.parseInt(String(systemVersion || '').split('.')[0] || '', 10);
  if (!Number.isFinite(major) || major <= 0) return true;
  return major < 13;
}

/**
 * Apply or remove the OS-level login autostart entry on Windows, macOS, or Linux.
 */
export function applyAutoLaunchSetting(
  appLike: ElectronAutoLaunchAppLike,
  options: { enabled: boolean; minimized?: boolean; systemVersion?: string }
): { ok: boolean; error?: string; warning?: string } {
  const enabled = Boolean(options.enabled);
  const minimized = Boolean(enabled && options.minimized);
  const resolved = resolveAutoLaunchExec({
    platform: process.platform,
    isPackaged: Boolean(appLike.isPackaged),
    execPath: process.execPath,
    appPath: appLike.getAppPath(),
    minimized,
  });

  try {
    if (process.platform === 'linux') {
      applyLinuxAutostart({
        enabled,
        execPath: resolved.path,
        args: resolved.args,
        xdgConfigHome: process.env.XDG_CONFIG_HOME,
        homedir: os.homedir(),
      });
      return { ok: true };
    }

    appLike.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: minimized,
      path: resolved.path,
      args: resolved.args,
    });
    if (minimized && !macAutoLaunchHiddenSupported(options.systemVersion)) {
      return {
        ok: true,
        warning:
          '当前 macOS 版本（13+）不再支持“开机隐藏启动”，应用会在登录后正常显示窗口；如需隐藏请改为手动启动后最小化。',
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function isLaunchedMinimized(
  argv: readonly string[] = process.argv,
  appLike?: Pick<ElectronAutoLaunchAppLike, 'getLoginItemSettings'>,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (argv.includes(AUTOSTART_MINIMIZED_FLAG)) return true;
  if (platform === 'darwin' && appLike?.getLoginItemSettings) {
    try {
      return Boolean(appLike.getLoginItemSettings().wasOpenedAsHidden);
    } catch {
      return false;
    }
  }
  return false;
}
