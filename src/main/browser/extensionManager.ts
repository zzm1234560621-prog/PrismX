import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import type { InstalledExtension } from '../../shared/types';

/** Hard cap for .crx inputs; anything larger is rejected before being read into memory. */
const MAX_CRX_BYTES = 150 * 1024 * 1024;

/** Upper bound for the external unzip/python helpers so a stuck process cannot hang installs. */
const EXTRACT_TIMEOUT_MS = 60_000;

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

/** `path.resolve` plus case folding on Windows, where file names are case-insensitive. */
function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True only when `target` resolves to a path strictly inside `root`.
 *
 * Uses `path.relative` (case-insensitive on Windows) instead of a bare `startsWith`,
 * which would wrongly accept `C:\Data\extensions-evil` for root `C:\Data\extensions`
 * and would wrongly reject a case-different but valid path on Windows.
 */
function isPathInsideDir(root: string, target: string): boolean {
  const rel = path.relative(normalizePathForCompare(root), normalizePathForCompare(target));
  if (!rel) return false;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function extractZipToDir(zipPath: string, destDir: string): Promise<void> {
  const absZip = path.resolve(zipPath);
  const absDest = path.resolve(destDir);
  if (!fs.existsSync(absZip)) {
    throw new Error(`找不到插件压缩包：${absZip}`);
  }
  fs.mkdirSync(absDest, { recursive: true });

  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      '$destFull = [System.IO.Path]::GetFullPath($env:MR_ZIP_DST);',
      'if (-not $destFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $destFull += [System.IO.Path]::DirectorySeparatorChar };',
      '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:MR_ZIP_SRC);',
      'try {',
      '  foreach ($entry in $zip.Entries) {',
      '    $rel = $entry.FullName -replace "/", [System.IO.Path]::DirectorySeparatorChar;',
      '    $rel = $rel.TrimStart([System.IO.Path]::DirectorySeparatorChar);',
      '    if ([string]::IsNullOrWhiteSpace($rel)) { continue };',
      '    $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destFull, $rel));',
      '    if (-not $target.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {',
      '      throw "Unsafe zip entry path: $($entry.FullName)"',
      '    };',
      '    if ($entry.FullName.EndsWith("/") -or $entry.FullName.EndsWith("\\")) {',
      '      [System.IO.Directory]::CreateDirectory($target) | Out-Null;',
      '      continue;',
      '    };',
      '    $parent = [System.IO.Path]::GetDirectoryName($target);',
      '    if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null };',
      '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true);',
      '  }',
      '} finally { $zip.Dispose() }',
    ].join(' ');

    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          env: {
            ...process.env,
            MR_ZIP_SRC: absZip,
            MR_ZIP_DST: absDest,
          },
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          timeout: EXTRACT_TIMEOUT_MS,
        },
        (err, _stdout, stderr) => {
          if (err) {
            reject(new Error(`解压 .zip 失败：${stderr?.trim() || err.message}`));
            return;
          }
          resolve();
        }
      );
    });
    return;
  }

  // macOS / Linux: prefer python3's stdlib zipfile (available on both by default),
  // and fall back to the `unzip` CLI when python3 is not installed.
  try {
    await extractZipToDirWithPython3(absZip, absDest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
    await extractZipToDirWithUnzip(absZip, absDest);
  }
}

/**
 * Inline python3 extractor used on darwin/linux. Every entry is validated against the
 * resolved destination so absolute paths, drive letters and `../` traversal are rejected.
 */
const PY3_EXTRACT_ZIP_SCRIPT = [
  'import os',
  'import sys',
  'import zipfile',
  '',
  'def fail(name):',
  '    sys.stderr.write("Unsafe zip entry path: " + name + "\\n")',
  '    sys.stderr.flush()',
  '    sys.exit(2)',
  '',
  'src = os.environ["MR_ZIP_SRC"]',
  'dst = os.environ["MR_ZIP_DST"]',
  'destFull = os.path.realpath(dst)',
  'if not destFull.endswith(os.sep):',
  '    destFull += os.sep',
  'with zipfile.ZipFile(src) as zf:',
  '    for info in zf.infolist():',
  '        name = info.filename',
  '        norm = name.replace("\\\\", "/")',
  '        if not norm.strip():',
  '            continue',
  '        if norm.startswith("/"):',
  '            fail(name)',
  '        if len(norm) > 1 and norm[1] == ":":',
  '            fail(name)',
  '        target = os.path.realpath(os.path.join(destFull, norm))',
  '        if not (target + os.sep).startswith(destFull):',
  '            fail(name)',
  '        if norm.endswith("/"):',
  '            os.makedirs(target, exist_ok=True)',
  '            continue',
  '        parent = os.path.dirname(target)',
  '        if parent:',
  '            os.makedirs(parent, exist_ok=True)',
  '        with zf.open(info) as srcf:',
  '            with open(target, "wb") as outf:',
  '                while True:',
  '                    chunk = srcf.read(1 << 16)',
  '                    if not chunk:',
  '                        break',
  '                    outf.write(chunk)',
].join('\n');

function extractZipToDirWithPython3(absZip: string, absDest: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      'python3',
      ['-c', PY3_EXTRACT_ZIP_SCRIPT],
      {
        env: {
          ...process.env,
          MR_ZIP_SRC: absZip,
          MR_ZIP_DST: absDest,
        },
        maxBuffer: 4 * 1024 * 1024,
        timeout: EXTRACT_TIMEOUT_MS,
      },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // python3 not installed -> caller falls back to the `unzip` CLI.
          reject(err);
          return;
        }
        const unsafeLine = (stderr ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.startsWith('Unsafe zip entry path:'));
        if (unsafeLine) {
          reject(new Error(unsafeLine));
          return;
        }
        reject(new Error(`解压 .zip 失败：${stderr?.trim() || err.message}`));
      }
    );
  });
}

function isUnsafeZipEntryName(entry: string): boolean {
  const name = entry.trim();
  if (!name) return true;
  if (name.startsWith('/') || name.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(name)) return true;
  return name.split(/[/\\]/).some((segment) => segment === '..');
}

/**
 * Detects symlink entries from `unzip -Z` (zipinfo long listing). A symlink is
 * reported with a leading `l` mode (e.g. `lrwxrwxrwx ... name -> /etc/passwd`);
 * extracting it would let a later entry write through the link outside the
 * destination, so such archives are rejected before extraction.
 */
function findZipSymlinkEntry(zipInfoListing: string): string | null {
  for (const rawLine of zipInfoListing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const modeField = line.split(/\s+/)[0] ?? '';
    // Windows-created zips report a short MS-DOS attribute field (`-rw-a--`) while
    // Unix-created ones use the 10-char mode (`lrwxrwxrwx`); both start with the type char.
    if (!/^l[-rwxsStTaA]{5,9}$/.test(modeField)) continue;
    return line;
  }
  return null;
}

function extractZipToDirWithUnzip(absZip: string, absDest: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      'unzip',
      ['-Z1', absZip],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: EXTRACT_TIMEOUT_MS },
      (listErr, listStdout, listStderr) => {
        if (listErr) {
          reject(
            new Error(
              `解压 .zip 失败：${listStderr?.trim() || listErr.message}（python3 与 unzip 均不可用）`
            )
          );
          return;
        }
        const entries = (listStdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        for (const entry of entries) {
          if (isUnsafeZipEntryName(entry)) {
            reject(new Error(`Unsafe zip entry path: ${entry}`));
            return;
          }
        }

        // `-Z1` only lists names, so inspect the long listing for symlink mode bits.
        execFile(
          'unzip',
          ['-Z', absZip],
          { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: EXTRACT_TIMEOUT_MS },
          (modeErr, modeStdout, modeStderr) => {
            if (modeErr) {
              const detail = modeStderr?.trim() || modeErr.message;
              reject(new Error(`无法校验 .zip 条目权限位，已拒绝解压：${detail}`));
              return;
            }
            const symlinkLine = findZipSymlinkEntry(modeStdout ?? '');
            if (symlinkLine) {
              reject(
                new Error(
                  `Unsafe zip entry path: 压缩包包含符号链接条目，已拒绝解压：${symlinkLine}`
                )
              );
              return;
            }

            execFile(
              'unzip',
              ['-oq', absZip, '-d', absDest],
              { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: EXTRACT_TIMEOUT_MS },
              (err, _stdout, stderr) => {
                if (err) {
                  const detail =
                    (err as NodeJS.ErrnoException & { killed?: boolean }).killed
                      ? `解压超时（超过 ${EXTRACT_TIMEOUT_MS}ms）`
                      : stderr?.trim() || err.message;
                  reject(new Error(`解压 .zip 失败：${detail}`));
                  return;
                }
                resolve();
              }
            );
          }
        );
      }
    );
  });
}

export function extractCrxToZip(crxPath: string, outZipPath: string): void {
  // Read the whole .crx into memory, so reject oversized inputs up front instead of OOMing.
  const stat = fs.statSync(crxPath);
  if (!stat.isFile()) {
    throw new Error(`找不到 .crx 文件：${path.resolve(crxPath)}`);
  }
  if (stat.size > MAX_CRX_BYTES) {
    throw new Error(
      `.crx 文件过大（${(stat.size / (1024 * 1024)).toFixed(1)}MB），上限为 ${MAX_CRX_BYTES / (1024 * 1024)}MB。`
    );
  }
  const buf = fs.readFileSync(crxPath);
  if (buf.length < 16 || buf.subarray(0, 4).toString('ascii') !== 'Cr24') {
    throw new Error('无效的 .crx 文件头（缺少 Cr24 标识）。');
  }
  const version = buf.readUInt32LE(4);
  let zipOffset = 0;
  if (version === 2) {
    const pubKeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    zipOffset = 16 + pubKeyLen + sigLen;
  } else if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    zipOffset = 12 + headerLen;
  } else {
    throw new Error(`不支持的 .crx 格式版本：${version}`);
  }
  if (zipOffset <= 0 || zipOffset >= buf.length) {
    throw new Error('无法定位 .crx 文件内部的 ZIP 数据区。');
  }
  fs.writeFileSync(outZipPath, buf.subarray(zipOffset));
}

export function findManifestRoot(dir: string, depth = 0): string | null {
  const direct = path.join(dir, 'manifest.json');
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return dir;
  }
  if (depth >= 5) return null;

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '__MACOSX' || entry.name.startsWith('.')) continue;
    const found = findManifestRoot(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function loadLocaleMessages(
  manifestDir: string,
  defaultLocale?: string
): Record<string, { message?: string }> | null {
  const candidates = ['zh_CN', 'zh', 'en', 'en_US'];
  if (defaultLocale && !candidates.includes(defaultLocale)) {
    candidates.splice(2, 0, defaultLocale);
  }
  const localesDir = path.join(manifestDir, '_locales');
  if (!fs.existsSync(localesDir)) return null;

  for (const locale of candidates) {
    const filePath = path.join(localesDir, locale, 'messages.json');
    const json = readJsonSafe(filePath);
    if (json) {
      return json as Record<string, { message?: string }>;
    }
  }

  try {
    for (const entry of fs.readdirSync(localesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const json = readJsonSafe(path.join(localesDir, entry.name, 'messages.json'));
      if (json) return json as Record<string, { message?: string }>;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveI18nText(
  value: unknown,
  messages: Record<string, { message?: string }> | null,
  fallback = ''
): string {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const trimmed = value.trim();
  const match = /^__MSG_([A-Za-z0-9_@.-]+)__$/.exec(trimmed);
  if (!match || !messages) return trimmed;
  const key = match[1];
  const direct = messages[key]?.message;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const ciKey = Object.keys(messages).find((k) => k.toLowerCase() === key.toLowerCase());
  const ciMsg = ciKey ? messages[ciKey]?.message : undefined;
  return typeof ciMsg === 'string' && ciMsg.trim() ? ciMsg.trim() : trimmed;
}

function readIconDataUrl(manifestDir: string, icons: unknown): string | undefined {
  if (!icons || typeof icons !== 'object' || Array.isArray(icons)) return undefined;
  const iconMap = icons as Record<string, unknown>;
  const preferredSizes = ['48', '32', '64', '128', '16'];
  let relPath: string | undefined;
  for (const sz of preferredSizes) {
    const v = iconMap[sz];
    if (typeof v === 'string' && v.trim()) {
      relPath = v.trim();
      break;
    }
  }
  if (!relPath) {
    const first = Object.values(iconMap).find((v) => typeof v === 'string' && v.trim());
    if (typeof first === 'string') relPath = first.trim();
  }
  if (!relPath) return undefined;

  const cleanRel = relPath.replace(/^[/\\]+/, '');
  const manifestRoot = path.resolve(manifestDir);
  const fullPath = path.resolve(manifestRoot, cleanRel);
  if (!isPathInsideDir(manifestRoot, fullPath)) return undefined;
  if (!fs.existsSync(fullPath)) return undefined;

  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size > 128 * 1024) return undefined;
    const ext = path.extname(fullPath).toLowerCase();
    const mime =
      ext === '.svg'
        ? 'image/svg+xml'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.ico'
              ? 'image/x-icon'
              : 'image/png';
    const b64 = fs.readFileSync(fullPath).toString('base64');
    return `data:${mime};base64,${b64}`;
  } catch {
    return undefined;
  }
}

export interface ExtensionMetadata {
  name: string;
  version: string;
  description?: string;
  manifestVersion?: number;
  permissions?: string[];
  popupPath?: string;
  optionsPath?: string;
  iconDataUrl?: string;
}

export function readExtensionMetadata(manifestDir: string): ExtensionMetadata {
  const manifestPath = path.join(manifestDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath);
  if (!manifest) {
    throw new Error('扩展目录中的 manifest.json 无法解析或为空。');
  }

  const defaultLocale =
    typeof manifest['default_locale'] === 'string' ? manifest['default_locale'] : undefined;
  const messages = loadLocaleMessages(manifestDir, defaultLocale);

  const name = resolveI18nText(manifest['name'], messages, path.basename(manifestDir));
  const version =
    typeof manifest['version'] === 'string' && manifest['version'].trim()
      ? manifest['version'].trim()
      : '1.0.0';
  const descRaw = resolveI18nText(manifest['description'], messages, '');
  const description = descRaw || undefined;

  const mvRaw = Number(manifest['manifest_version']);
  const manifestVersion = Number.isInteger(mvRaw) && mvRaw > 0 ? mvRaw : undefined;

  const permSet = new Set<string>();
  for (const field of ['permissions', 'host_permissions']) {
    const arr = manifest[field];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) permSet.add(item.trim());
      }
    }
  }
  const permissions = permSet.size > 0 ? [...permSet] : undefined;

  const actionObj =
    (manifest['action'] as Record<string, unknown> | undefined) ??
    (manifest['browser_action'] as Record<string, unknown> | undefined) ??
    (manifest['page_action'] as Record<string, unknown> | undefined);
  const popupPath =
    actionObj && typeof actionObj['default_popup'] === 'string' && actionObj['default_popup'].trim()
      ? actionObj['default_popup'].trim().replace(/^\/+/, '')
      : undefined;

  const optionsUi = manifest['options_ui'] as Record<string, unknown> | undefined;
  const optionsPageRaw =
    (optionsUi && typeof optionsUi['page'] === 'string' ? optionsUi['page'] : undefined) ??
    (typeof manifest['options_page'] === 'string' ? manifest['options_page'] : undefined);
  const optionsPath =
    optionsPageRaw && optionsPageRaw.trim() ? optionsPageRaw.trim().replace(/^\/+/, '') : undefined;

  const iconDataUrl = readIconDataUrl(manifestDir, manifest['icons']);

  return {
    name,
    version,
    description,
    manifestVersion,
    permissions,
    popupPath,
    optionsPath,
    iconDataUrl,
  };
}

export class ExtensionManager {
  private readonly extensionsRoot: string;

  constructor(userDataDir: string) {
    this.extensionsRoot = path.join(userDataDir, 'extensions');
  }

  getExtensionsRoot(): string {
    return this.extensionsRoot;
  }

  async installFromZip(zipPath: string): Promise<InstalledExtension> {
    const absInput = path.resolve(zipPath);
    if (!fs.existsSync(absInput)) {
      throw new Error(`找不到插件包文件：${absInput}`);
    }
    const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroute-ext-'));
    const unpackDir = path.join(tempParent, 'unpacked');
    try {
      let zipToExtract = absInput;
      if (absInput.toLowerCase().endsWith('.crx')) {
        zipToExtract = path.join(tempParent, 'converted.zip');
        extractCrxToZip(absInput, zipToExtract);
      }
      await extractZipToDir(zipToExtract, unpackDir);
      const manifestRoot = findManifestRoot(unpackDir);
      if (!manifestRoot) {
        throw new Error('压缩包中未找到有效的 Chrome 扩展 manifest.json 文件。');
      }
      return this.copyValidatedExtension(manifestRoot);
    } finally {
      try {
        fs.rmSync(tempParent, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  reloadExtensionMetadata(ext: InstalledExtension): InstalledExtension {
    const meta = readExtensionMetadata(ext.dirPath);
    return {
      ...ext,
      name: meta.name,
      version: meta.version,
      description: meta.description,
      manifestVersion: meta.manifestVersion,
      permissions: meta.permissions,
      popupPath: meta.popupPath,
      optionsPath: meta.optionsPath,
      iconDataUrl: meta.iconDataUrl,
      lastError: undefined,
    };
  }

  installFromFolder(folderPath: string): InstalledExtension {
    const absFolder = path.resolve(folderPath);
    if (!fs.existsSync(absFolder)) {
      throw new Error(`扩展目录不存在：${absFolder}`);
    }
    const manifestRoot = findManifestRoot(absFolder);
    if (!manifestRoot) {
      throw new Error('所选文件夹中未找到有效的 manifest.json 文件。');
    }
    return this.copyValidatedExtension(manifestRoot);
  }

  private copyValidatedExtension(manifestRoot: string): InstalledExtension {
    const meta = readExtensionMetadata(manifestRoot);
    const id = `ext_${crypto.randomBytes(6).toString('hex')}`;
    const targetDir = path.join(this.extensionsRoot, id);
    fs.mkdirSync(this.extensionsRoot, { recursive: true });
    fs.cpSync(manifestRoot, targetDir, { recursive: true });

    return {
      id,
      name: meta.name,
      version: meta.version,
      description: meta.description,
      manifestVersion: meta.manifestVersion,
      permissions: meta.permissions,
      dirPath: targetDir,
      enabled: true,
      popupPath: meta.popupPath,
      optionsPath: meta.optionsPath,
      iconDataUrl: meta.iconDataUrl,
      installedAt: Date.now(),
    };
  }

  deleteExtensionFiles(ext: InstalledExtension): void {
    try {
      const rootResolved = path.resolve(this.extensionsRoot);
      const targetResolved = path.resolve(ext.dirPath);
      if (isPathInsideDir(rootResolved, targetResolved) && fs.existsSync(targetResolved)) {
        fs.rmSync(targetResolved, { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  }

  async syncSessionExtensions(ses: Session, extensions: InstalledExtension[]): Promise<boolean> {
    if (typeof ses.isPersistent === 'function' && !ses.isPersistent()) {
      return false;
    }

    type SessionExtApi = {
      getAllExtensions: () => Array<{ id: string; path?: string; name?: string }>;
      loadExtension: (dirPath: string, opts?: { allowFileAccess?: boolean }) => Promise<{ id: string }>;
      removeExtension: (chromeId: string) => void;
    };

    const rawSes = ses as unknown as Partial<SessionExtApi> & {
      extensions?: Partial<SessionExtApi>;
    };

    // Electron 35 places loadExtension/getAllExtensions/removeExtension directly on Session;
    // newer or future Electron builds may expose ses.extensions. Support both transparently.
    const extApi: SessionExtApi | undefined =
      rawSes.extensions && typeof rawSes.extensions.loadExtension === 'function'
        ? (rawSes.extensions as SessionExtApi)
        : typeof rawSes.loadExtension === 'function'
          ? (rawSes as SessionExtApi)
          : undefined;

    if (!extApi) return false;

    let changed = false;
    const loadedList = extApi.getAllExtensions();
    const loadedByPath = new Map<string, string>();
    const loadedById = new Map<string, { id: string; path?: string }>();
    for (const item of loadedList) {
      loadedById.set(item.id, item);
      if (item.path) {
        loadedByPath.set(path.resolve(item.path).toLowerCase(), item.id);
      }
    }

    const activeEnabledIds = new Set<string>();
    // Work on a shallow copy: never mutate (reorder/splice) the caller's array.
    const extensionList = [...extensions];
    const pendingLoads: InstalledExtension[] = [];

    for (const ext of extensionList) {
      const normDir = path.resolve(ext.dirPath).toLowerCase();
      const loadedId =
        (ext.chromeId && loadedById.has(ext.chromeId) ? ext.chromeId : undefined) ??
        loadedByPath.get(normDir);

      if (!ext.enabled) {
        if (loadedId) {
          try {
            extApi.removeExtension(loadedId);
          } catch {
            // ignore
          }
        }
        continue;
      }

      if (!fs.existsSync(path.join(ext.dirPath, 'manifest.json'))) {
        if (ext.lastError !== '扩展文件已丢失或损坏') {
          ext.lastError = '扩展文件已丢失或损坏';
          changed = true;
        }
        continue;
      }

      if (loadedId) {
        activeEnabledIds.add(loadedId);
        if (ext.chromeId !== loadedId) {
          ext.chromeId = loadedId;
          changed = true;
        }
        if (ext.lastError) {
          ext.lastError = undefined;
          changed = true;
        }
        continue;
      }

      pendingLoads.push(ext);
    }

    // Load every not-yet-loaded extension concurrently; one failure must not abort the rest.
    const loadResults = await Promise.allSettled(
      pendingLoads.map((ext) =>
        extApi.loadExtension(ext.dirPath, { allowFileAccess: false })
      )
    );

    loadResults.forEach((result, index) => {
      const ext = pendingLoads[index];
      if (!ext) return;
      if (result.status === 'fulfilled') {
        activeEnabledIds.add(result.value.id);
        if (ext.chromeId !== result.value.id) {
          ext.chromeId = result.value.id;
          changed = true;
        }
        if (ext.lastError) {
          ext.lastError = undefined;
          changed = true;
        }
        return;
      }
      const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
      if (ext.lastError !== msg) {
        ext.lastError = msg;
        changed = true;
      }
    });

    for (const item of extApi.getAllExtensions()) {
      if (!activeEnabledIds.has(item.id)) {
        try {
          extApi.removeExtension(item.id);
        } catch {
          // ignore
        }
      }
    }

    return changed;
  }
}
