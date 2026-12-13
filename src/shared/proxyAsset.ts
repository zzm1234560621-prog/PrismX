import type { ProxyAsset, ProxyAssetProtocol } from './types';

/**
 * Proxy asset import / materialization helpers (pure, unit-testable).
 *
 * Supported one-per-line import formats:
 *   host:port
 *   host:port:user:pass
 *   user:pass@host:port
 *   socks5://user:pass@host:port#label
 *   http://user:pass@host:port
 *   ss:// / vmess:// / vless:// / trojan:// / hysteria2://  (stored as raw URI)
 *
 * Assets are *not* parse results: they keep a stable id and are later
 * materialized into disposable `ProxyNode`s for sing-box.
 */

export const ASSET_NODE_PREFIX = 'asset_';

export interface ProxyAssetDraft {
  name: string;
  protocol: ProxyAssetProtocol;
  server: string;
  port: number;
  username?: string;
  password?: string;
  rawUri?: string;
}

export interface ParseAssetImportOptions {
  defaultProtocol?: 'socks' | 'http';
  /** Prefix applied to generated names, e.g. "US-LA". */
  namePrefix?: string;
}

const URI_SCHEMES: Array<{ prefix: string; protocol: ProxyAssetProtocol }> = [
  { prefix: 'socks5h://', protocol: 'socks' },
  { prefix: 'socks5://', protocol: 'socks' },
  { prefix: 'socks4a://', protocol: 'socks' },
  { prefix: 'socks4://', protocol: 'socks' },
  { prefix: 'socks://', protocol: 'socks' },
  { prefix: 'https://', protocol: 'http' },
  { prefix: 'http://', protocol: 'http' },
  { prefix: 'ss://', protocol: 'shadowsocks' },
  { prefix: 'vmess://', protocol: 'vmess' },
  { prefix: 'vless://', protocol: 'vless' },
  { prefix: 'trojan://', protocol: 'trojan' },
  { prefix: 'hysteria2://', protocol: 'hysteria2' },
  { prefix: 'hy2://', protocol: 'hysteria2' },
];

const RAW_URI_PROTOCOLS = new Set<ProxyAssetProtocol>([
  'shadowsocks',
  'vmess',
  'vless',
  'trojan',
  'hysteria2',
]);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeHost(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function isValidHost(host: string): boolean {
  if (!host || host.length > 255) return false;
  if (/\s/.test(host)) return false;
  if (host.includes('/') || host.includes('@')) return false;
  return /^[a-z0-9._:-]+$/i.test(host);
}

function parsePort(raw: string | number): number | null {
  const port = typeof raw === 'number' ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return port;
}

function decodeBase64Utf8(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (typeof atob === 'function') {
    try {
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return new TextDecoder().decode(bytes);
    } catch {
      return '';
    }
  }
  return '';
}

/** Default port implied by a proxy URI scheme that omits an explicit port. */
function defaultPortForScheme(protocol: string): number {
  const scheme = protocol.toLowerCase().replace(/:$/, '');
  if (scheme === 'https') return 443;
  if (scheme === 'http') return 80;
  if (scheme.startsWith('socks')) return 1080;
  return 0;
}

/** Splits `[v6]:port` / `host:port` without mistaking IPv6 colons for the port separator. */
function splitHostPort(value: string): { server: string; port: number } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const bracketed = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed);
  if (bracketed) {
    const server = normalizeHost(bracketed[1]);
    const port = parsePort(bracketed[2]);
    return isValidHost(server) && port ? { server, port } : null;
  }
  const sep = trimmed.lastIndexOf(':');
  if (sep <= 0) return null;
  const server = normalizeHost(trimmed.slice(0, sep));
  const port = parsePort(trimmed.slice(sep + 1));
  return isValidHost(server) && port ? { server, port } : null;
}

/** Extracts `host:port` from a non-http proxy URI for display purposes. */
function sniffRawUriServerPort(uri: string): { server: string; port: number } | null {
  if (/^vmess:\/\//i.test(uri)) {
    try {
      const body = uri.slice('vmess://'.length).split('#')[0].trim();
      const json = JSON.parse(decodeBase64Utf8(body)) as { add?: unknown; port?: unknown };
      if (typeof json.add === 'string' && json.port !== undefined) {
        const port = parsePort(String(json.port));
        if (port) return { server: normalizeHost(json.add), port };
      }
    } catch {
      // fall through to regex
    }
  }

  // `[userinfo@]host:port[?query][#fragment]` — IPv6 hosts are bracketed.
  const withoutScheme = uri.replace(/^[a-z0-9+.-]+:\/\//i, '');
  const body = withoutScheme.split(/[?#]/)[0];
  const at = body.lastIndexOf('@');
  if (at >= 0) {
    const parsed = splitHostPort(body.slice(at + 1));
    if (parsed) return parsed;
  }

  // Legacy `ss://<base64>` links (no `@` in the URI): the whole
  // `method:password@host:port` payload is base64-encoded.
  if (/^ss:\/\//i.test(uri) && at < 0) {
    const decoded = decodeBase64Utf8(body.trim());
    if (decoded) {
      const innerAt = decoded.lastIndexOf('@');
      const parsed = splitHostPort(innerAt >= 0 ? decoded.slice(innerAt + 1) : decoded);
      if (parsed) return parsed;
    }
  }

  return splitHostPort(body);
}

function splitLabel(line: string): { body: string; label: string } {
  const hash = line.lastIndexOf('#');
  if (hash < 0) return { body: line.trim(), label: '' };
  // Only URI-form links may carry a `#fragment` label. In a bare
  // `host:port:user:pass` line a `#` belongs to the password unless it follows
  // whitespace, so it must not truncate the line.
  const isUri = line.includes('://');
  const whitespaceBefore = hash > 0 && /\s/.test(line[hash - 1]);
  if (!isUri && !whitespaceBefore) return { body: line.trim(), label: '' };
  return {
    body: line.slice(0, hash).trim(),
    label: safeDecode(line.slice(hash + 1)).trim().slice(0, 80),
  };
}

/**
 * Parses a bulk proxy list into asset drafts.
 * Lines starting with `#` or `//` are treated as comments.
 */
export function parseAssetImport(
  text: string,
  options: ParseAssetImportOptions = {},
): { assets: ProxyAssetDraft[]; errors: string[] } {
  const raw = typeof text === 'string' ? text : '';
  const assets: ProxyAssetDraft[] = [];
  const errors: string[] = [];
  const defaultProtocol: ProxyAssetProtocol =
    options.defaultProtocol === 'http' ? 'http' : 'socks';
  const namePrefix = (options.namePrefix ?? '').trim();

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('//'));

  for (const line of lines) {
    if (assets.length >= 5000) {
      errors.push('单次导入上限为 5000 条，已截断');
      break;
    }
    const { body, label } = splitLabel(line);
    if (!body) continue;

    const lower = body.toLowerCase();
    const scheme = URI_SCHEMES.find((entry) => lower.startsWith(entry.prefix));
    if (scheme) {
      const name = label || `${body.slice(0, 36)}…#${assets.length + 1}`;
      const protocol = scheme.protocol;

      if (RAW_URI_PROTOCOLS.has(protocol)) {
        const sniffed = sniffRawUriServerPort(body);
        if (!sniffed) {
          errors.push(`无法解析节点：${body.slice(0, 48)}`);
          continue;
        }
        assets.push({
          name: namePrefix ? `${namePrefix} ${name}` : name,
          protocol,
          server: sniffed.server,
          port: sniffed.port,
          rawUri: body,
        });
        continue;
      }

      let url: URL;
      try {
        url = new URL(body.replace(/^socks5h:\/\//i, 'socks5://').replace(/^socks:\/\//i, 'socks5://'));
      } catch {
        errors.push(`链接格式错误：${body.slice(0, 48)}`);
        continue;
      }
      const server = normalizeHost(url.hostname);
      const port = parsePort(url.port || defaultPortForScheme(url.protocol));
      if (!isValidHost(server) || !port) {
        errors.push(`缺少有效主机或端口：${body.slice(0, 48)}`);
        continue;
      }
      const username = url.username ? safeDecode(url.username) : '';
      const password = url.password ? safeDecode(url.password) : '';
      const baseName = label || `${server}:${port}`;
      assets.push({
        name: namePrefix ? `${namePrefix} ${baseName}` : baseName,
        protocol,
        server,
        port,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      });
      continue;
    }

    // [IPv6]:port[:user:pass] — a bare IPv6 host cannot be split on ':'.
    const ipv6 = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})(?::(.*))?$/.exec(body);
    if (ipv6) {
      const server = normalizeHost(ipv6[1]);
      const port = parsePort(ipv6[2]);
      if (isValidHost(server) && port) {
        const rest = ipv6[3] ?? '';
        const sep = rest.indexOf(':');
        const username = sep >= 0 ? rest.slice(0, sep) : rest;
        const password = sep >= 0 ? rest.slice(sep + 1) : '';
        const baseName = label || `${server}:${port}`;
        assets.push({
          name: namePrefix ? `${namePrefix} ${baseName}` : baseName,
          protocol: defaultProtocol,
          server,
          port,
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
        });
        continue;
      }
    }

    // user:pass@host:port
    const at = body.lastIndexOf('@');
    if (at > 0) {
      const userinfo = body.slice(0, at);
      const hostPort = body.slice(at + 1);
      const sep = userinfo.indexOf(':');
      const hostSep = hostPort.lastIndexOf(':');
      if (sep > 0 && hostSep > 0) {
        const server = normalizeHost(hostPort.slice(0, hostSep));
        const port = parsePort(hostPort.slice(hostSep + 1));
        if (isValidHost(server) && port) {
          const baseName = label || `${server}:${port}`;
          assets.push({
            name: namePrefix ? `${namePrefix} ${baseName}` : baseName,
            protocol: defaultProtocol,
            server,
            port,
            username: safeDecode(userinfo.slice(0, sep)),
            password: safeDecode(userinfo.slice(sep + 1)),
          });
          continue;
        }
      }
      errors.push(`无法解析：${body.slice(0, 48)}`);
      continue;
    }

    const parts = body.split(':').map((part) => part.trim());
    if (parts.length === 2) {
      const server = normalizeHost(parts[0]);
      const port = parsePort(parts[1]);
      if (isValidHost(server) && port) {
        const baseName = label || `${server}:${port}`;
        assets.push({
          name: namePrefix ? `${namePrefix} ${baseName}` : baseName,
          protocol: defaultProtocol,
          server,
          port,
        });
        continue;
      }
    }
    if (parts.length >= 4) {
      const server = normalizeHost(parts[0]);
      const port = parsePort(parts[1]);
      if (isValidHost(server) && port) {
        const baseName = label || `${server}:${port}`;
        assets.push({
          name: namePrefix ? `${namePrefix} ${baseName}` : baseName,
          protocol: defaultProtocol,
          server,
          port,
          username: parts[2],
          password: parts.slice(3).join(':'),
        });
        continue;
      }
    }

    errors.push(`无法识别的代理格式：${body.slice(0, 48)}`);
  }

  return { assets, errors };
}

/** Applies `{sid}` / `{session}` placeholders of an asset session template. */
export function applyAssetSession(input: {
  username?: string;
  password?: string;
  sessionTemplate?: string;
  sessionId?: string;
}): { username?: string; password?: string } {
  const passthrough = (): { username?: string; password?: string } => ({
    ...(input.username ? { username: input.username } : {}),
    ...(input.password ? { password: input.password } : {}),
  });

  const sessionId = input.sessionId || '';
  const template = input.sessionTemplate || '';
  // Nothing to render without a concrete session id.
  if (!sessionId) return passthrough();

  const templateHasPlaceholder = /\{(sid|session)\}/i.test(template);
  // Final sid: interpolate the current session id into the template when the
  // template itself carries a placeholder (e.g. `user-{sid}` + `abcd` -> `user-abcd`).
  const finalSid = templateHasPlaceholder
    ? template.replace(/\{(sid|session)\}/gi, () => sessionId)
    : sessionId;
  // Credential placeholders always resolve to the concrete session id, so a template
  // like `user-session-{sid}` is never interpolated into a credential twice.
  const sid = sessionId;

  const render = (value: string | undefined): string | undefined => {
    if (typeof value !== 'string') return undefined;
    // A credential that is *only* the placeholder adopts the fully rendered template.
    const placeholderOnly = /^\{(sid|session)\}$/i.exec(value.trim());
    if (placeholderOnly && templateHasPlaceholder) {
      return value.replace(placeholderOnly[0], () => finalSid);
    }
    return value.replace(/\{(sid|session|random)\}/gi, () => sid);
  };
  const username = render(input.username);
  const password = render(input.password);
  return {
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** Stable runtime node id for an asset. */
export function assetRuntimeNodeId(assetId: string): string {
  return `${ASSET_NODE_PREFIX}${assetId}`;
}

/** Extracts the asset id from a runtime node id (`asset_xxx`). */
export function assetIdFromRuntimeNodeId(nodeId: string | undefined | null): string | null {
  if (!nodeId || !nodeId.startsWith(ASSET_NODE_PREFIX)) return null;
  const id = nodeId.slice(ASSET_NODE_PREFIX.length);
  return id.length > 0 ? id : null;
}

/** True when an asset is currently usable (active and not expired). */
export function isAssetUsable(asset: ProxyAsset, now = Date.now()): boolean {
  if (asset.status !== 'active') return false;
  if (typeof asset.expiresAt === 'number' && asset.expiresAt > 0 && asset.expiresAt <= now) return false;
  return true;
}

/** Round-robin session id for sticky residential proxies. */
export function makeAssetSessionId(seq: number): string {
  const base = Math.abs(Math.floor(seq)) % 1_000_000;
  return base.toString(36).padStart(4, '0');
}

/** True when an asset can rotate at all (sticky template or vendor extract URL). */
export function canRotateAsset(asset: Pick<ProxyAsset, 'sessionTemplate' | 'extractUrl'>): boolean {
  return Boolean(asset.sessionTemplate || asset.extractUrl);
}

/**
 * Endpoint fields applied when a vendor extract URL yields a fresh proxy line.
 *
 * Credentials are replaced, never merged: vendors switch between account/password and
 * IP-whitelist endpoints, and keeping the previous `user:pass` on a whitelisted endpoint
 * makes sing-box authenticate against a proxy that no longer accepts it (HTTP 407 /
 * SOCKS5 auth failure). Assigning `undefined` clears the field — `JSON.stringify` drops
 * it and `buildDirectOutbound` omits empty credentials.
 */
export function buildExtractedAssetPatch(draft: ProxyAssetDraft): Partial<ProxyAsset> {
  return {
    server: draft.server,
    port: draft.port,
    username: draft.username,
    password: draft.password,
    rawUri: draft.rawUri,
  };
}

/**
 * Scheduled rotation: enabled by default once `stickyMinutes` is configured,
 * disabled with `autoRotate: false`. Measured from `lastRotatedAt` (or creation),
 * never from `updatedAt`, so health updates cannot keep postponing a rotation.
 */
export function isAssetRotationDue(asset: ProxyAsset, now = Date.now()): boolean {
  if (asset.autoRotate === false) return false;
  if (!canRotateAsset(asset)) return false;
  if (!isAssetUsable(asset, now)) return false;
  const minutes = typeof asset.stickyMinutes === 'number' ? asset.stickyMinutes : 0;
  if (!(minutes > 0)) return false;
  const last = asset.lastRotatedAt ?? asset.createdAt;
  return now - last >= minutes * 60_000;
}

/** All assets whose sticky session has expired. */
export function selectAssetsDueForRotation(assets: ProxyAsset[], now = Date.now()): ProxyAsset[] {
  return (Array.isArray(assets) ? assets : []).filter((asset) => isAssetRotationDue(asset, now));
}

const FAILURE_ROTATE_THRESHOLD = 3;
const FAILURE_ROTATE_COOLDOWN_MS = 2 * 60_000;

/** Failure-driven rotation: 3+ consecutive failures, at most once every 2 minutes. */
export function shouldRotateAfterFailures(asset: ProxyAsset, now = Date.now()): boolean {
  if (asset.rotateOnFailure === false) return false;
  if (!canRotateAsset(asset)) return false;
  if (!isAssetUsable(asset, now)) return false;
  const failures = asset.health?.consecutiveFailures ?? 0;
  if (failures < FAILURE_ROTATE_THRESHOLD) return false;
  const last = asset.lastRotatedAt ?? 0;
  return now - last >= FAILURE_ROTATE_COOLDOWN_MS;
}

const EXPIRY_WARN_DAYS = 3;

/** True when the asset has an expiry timestamp in the past. */
export function shouldExpireAsset(asset: ProxyAsset, now = Date.now()): boolean {
  if (asset.status === 'expired') return false;
  if (typeof asset.expiresAt !== 'number' || asset.expiresAt <= 0) return false;
  return asset.expiresAt <= now;
}

/** Whole days left before expiry (negative when already expired, null when no expiry). */
export function assetDaysLeft(asset: ProxyAsset, now = Date.now()): number | null {
  if (typeof asset.expiresAt !== 'number' || asset.expiresAt <= 0) return null;
  return Math.ceil((asset.expiresAt - now) / 86_400_000);
}

/** Warn 3 days before expiry so users can renew before an environment breaks. */
export function isAssetExpiringSoon(
  asset: ProxyAsset,
  now = Date.now(),
  warnDays = EXPIRY_WARN_DAYS,
): boolean {
  if (asset.status === 'expired' || asset.status === 'dead') return false;
  const days = assetDaysLeft(asset, now);
  if (days === null) return false;
  return days >= 0 && days <= warnDays;
}

/** Filter assets for the management list (name / server / vendor / note search). */
export function filterProxyAssets(
  assets: ProxyAsset[],
  query: string,
  status: 'all' | ProxyAsset['status'] = 'all',
): ProxyAsset[] {
  const q = (query || '').trim().toLowerCase();
  return (Array.isArray(assets) ? assets : []).filter((asset) => {
    if (status !== 'all' && asset.status !== status) return false;
    if (!q) return true;
    return `${asset.name} ${asset.server} ${asset.port} ${asset.region ?? ''} ${asset.note ?? ''}`
      .toLowerCase()
      .includes(q);
  });
}
