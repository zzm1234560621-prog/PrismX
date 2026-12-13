import crypto from 'node:crypto';
import type { ProxyNode, ProxyProtocol, SingboxOutbound } from '../../shared/types';

export interface ParseOutput {
  nodes: ProxyNode[];
  errors: string[];
}

const PORT_START = 21001;
const PORT_END = 39999;

/**
 * `decodeURIComponent` that leaves the raw value untouched when it contains an
 * invalid escape (e.g. a node name like `#HK 100% 流量`). A malformed `%` must
 * never drop an otherwise valid node.
 */
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) return value;
    throw error;
  }
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function allocateLocalPort(usedPorts: Set<number>, startPort: number = PORT_START): number {
  const start =
    Number.isInteger(startPort) && startPort >= PORT_START && startPort <= PORT_END
      ? startPort
      : PORT_START;
  for (let port = start; port <= PORT_END; port++) {
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error('No available local ports in range 21001-39999');
}

/** Monotonic per-parse cursor: batch allocation is O(N), not O(N^2). */
interface PortAllocationCursor {
  next: number;
}

let activePortCursor: PortAllocationCursor | null = null;

function allocateLocalPortForParse(usedPorts: Set<number>): number {
  if (!activePortCursor) return allocateLocalPort(usedPorts);
  const port = allocateLocalPort(usedPorts, activePortCursor.next);
  activePortCursor.next = port + 1;
  return port;
}

function makeId(prefix = 'node'): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function decodeBase64Flexible(raw: string): string {
  const cleaned = raw.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + '='.repeat(padLen);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function looksLikeBase64(str: string): boolean {
  const s = str.trim();
  if (!s || s.includes('://') || s.startsWith('{') || s.startsWith('[')) {
    return false;
  }
  return /^[A-Za-z0-9+/=_-]{16,}$/.test(s.replace(/\s+/g, ''));
}

function splitAlpn(alpnRaw?: string | string[] | null): string[] | undefined {
  if (!alpnRaw) return undefined;
  const parts = Array.isArray(alpnRaw)
    ? alpnRaw.map((x) => String(x).trim()).filter(Boolean)
    : String(alpnRaw)
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

/**
 * `sing-box check` (1.14.7) accepts Reality public keys only as URL-safe,
 * unpadded base64 (`base64.RawURLEncoding`) decoding to exactly 32 bytes.
 * Providers occasionally hand out URL-encoded strings (`%3D`), whitespace, or
 * standard base64 (`+`, `/`, `=` padding), so normalize first before validating.
 */
export function normalizeRealityPublicKey(value: string): string {
  let trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.includes('%')) {
    trimmed = safeDecodeURIComponent(trimmed).trim();
  }
  const stripped = trimmed.replace(/\s+/g, '');
  if (/^[A-Za-z0-9_-]+$/.test(stripped)) return stripped;
  const converted = stripped.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return /^[A-Za-z0-9_-]+$/.test(converted) ? converted : stripped;
}

export function isValidRealityPublicKey(value: string): boolean {
  const norm = normalizeRealityPublicKey(value);
  if (!/^[A-Za-z0-9_-]{43}$/.test(norm)) return false;
  const buf = Buffer.from(norm, 'base64url');
  return buf.length === 32 && buf.toString('base64url') === norm;
}

export function isValidBase64Key32(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || !/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(trimmed)) return false;
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64').length === 32;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  }
  if (typeof value === 'string') {
    const num = Number(value.trim());
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : undefined;
  }
  return undefined;
}

/**
 * Extract WebSocket `?ed=<bytes>` 0-RTT early data parameter from a WS path and
 * strip it from the URL query string (sing-box expects `max_early_data` +
 * `early_data_header_name` instead of an inline `?ed=` parameter).
 */
export function normalizeWsPathAndEarlyData(
  rawPath?: string,
  explicitMaxEarlyData?: number,
  explicitHeaderName?: string
): { path: string; maxEarlyData?: number; earlyDataHeaderName?: string } {
  const inputPath = (rawPath || '/').trim() || '/';
  let cleanPath = inputPath;
  let extractedEd: number | undefined;

  const qIdx = inputPath.indexOf('?');
  if (qIdx !== -1) {
    const basePath = inputPath.slice(0, qIdx) || '/';
    const queryStr = inputPath.slice(qIdx + 1);
    const params = new URLSearchParams(queryStr);
    const edRaw = params.get('ed');
    if (edRaw !== null) {
      extractedEd = parsePositiveInt(edRaw);
      params.delete('ed');
    }
    const remaining = params.toString();
    cleanPath = remaining ? `${basePath}?${remaining}` : basePath;
  }

  const resolvedMaxEarlyData = parsePositiveInt(explicitMaxEarlyData) ?? extractedEd;
  if (resolvedMaxEarlyData !== undefined) {
    return {
      path: cleanPath,
      maxEarlyData: resolvedMaxEarlyData,
      earlyDataHeaderName: explicitHeaderName?.trim() || 'Sec-WebSocket-Protocol',
    };
  }

  return { path: cleanPath };
}

function parseBandwidthMbps(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : undefined;
  }
  const text = String(raw).trim();
  if (!text) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(?:mbps|m)?$/i.exec(text);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined;
}

function buildTransport(params: {
  network?: string;
  path?: string;
  host?: string;
  serviceName?: string;
  headerType?: string;
  maxEarlyData?: number;
  earlyDataHeaderName?: string;
}): Record<string, unknown> | undefined {
  const net = (params.network || 'tcp').toLowerCase();
  if (net === 'tcp' || net === 'raw' || !net) {
    if (params.headerType === 'http') {
      const hosts = params.host
        ? params.host.split(',').map((h) => h.trim()).filter(Boolean)
        : undefined;
      return {
        type: 'http',
        ...(hosts && hosts.length > 0 ? { host: hosts } : {}),
        ...(params.path ? { path: params.path } : {}),
      };
    }
    return undefined;
  }

  if (net === 'ws' || net === 'websocket') {
    const wsMeta = normalizeWsPathAndEarlyData(
      params.path,
      params.maxEarlyData,
      params.earlyDataHeaderName
    );
    const transport: Record<string, unknown> = {
      type: 'ws',
      path: wsMeta.path,
    };
    if (params.host) {
      transport.headers = { Host: params.host };
    }
    if (wsMeta.maxEarlyData !== undefined) {
      transport.max_early_data = wsMeta.maxEarlyData;
      transport.early_data_header_name = wsMeta.earlyDataHeaderName || 'Sec-WebSocket-Protocol';
    }
    return transport;
  }

  if (net === 'grpc') {
    return {
      type: 'grpc',
      service_name: params.serviceName || params.path || '',
    };
  }

  if (net === 'h2' || net === 'http') {
    const hosts = params.host
      ? params.host.split(',').map((h) => h.trim()).filter(Boolean)
      : undefined;
    return {
      type: 'http',
      ...(hosts && hosts.length > 0 ? { host: hosts } : {}),
      path: params.path || '/',
    };
  }

  if (net === 'httpupgrade') {
    return {
      type: 'httpupgrade',
      ...(params.host ? { host: params.host } : {}),
      path: params.path || '/',
    };
  }

  return undefined;
}

function buildTlsConfig(opts: {
  enabled: boolean;
  serverName?: string;
  insecure?: boolean;
  alpn?: string[];
  fingerprint?: string;
  realityPublicKey?: string;
  realityShortId?: string;
}): Record<string, unknown> | undefined {
  if (!opts.enabled) return undefined;
  const tls: Record<string, unknown> = {
    enabled: true,
  };
  if (opts.serverName) tls.server_name = opts.serverName;
  if (opts.insecure) tls.insecure = true;
  if (opts.alpn && opts.alpn.length > 0) tls.alpn = opts.alpn;
  if (opts.fingerprint) {
    tls.utls = {
      enabled: true,
      fingerprint: opts.fingerprint,
    };
  }
  if (opts.realityPublicKey) {
    const normKey = normalizeRealityPublicKey(opts.realityPublicKey);
    if (!isValidRealityPublicKey(normKey)) {
      throw new Error('无效的 Reality public_key（非合法 32 字节 Base64URL）');
    }
    const cleanShortId = opts.realityShortId?.trim();
    tls.reality = {
      enabled: true,
      public_key: normKey,
      ...(cleanShortId && /^[0-9a-fA-F]{1,16}$/.test(cleanShortId) ? { short_id: cleanShortId } : {}),
    };
    if (!tls.utls) {
      tls.utls = {
        enabled: true,
        fingerprint: 'chrome',
      };
    }
  }
  return tls;
}

function createNode(
  base: {
    name: string;
    protocol: ProxyProtocol;
    server: string;
    port: number;
    rawUri?: string;
    singboxOutbound: SingboxOutbound;
    subscriptionId?: string;
  },
  usedPorts: Set<number>
): ProxyNode {
  return {
    id: makeId('node'),
    name: base.name.trim() || `${base.protocol.toUpperCase()} ${base.server}:${base.port}`,
    protocol: base.protocol,
    server: base.server,
    port: base.port,
    subscriptionId: base.subscriptionId,
    rawUri: base.rawUri,
    singboxOutbound: base.singboxOutbound,
    localPort: allocateLocalPortForParse(usedPorts),
    createdAt: Date.now(),
  };
}

function parseVmessUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const encoded = uri.slice('vmess://'.length).trim();
  const jsonStr = decodeBase64Flexible(encoded);
  const cfg = JSON.parse(jsonStr) as Record<string, unknown>;

  const server = String(cfg.add || '').trim();
  const port = Number(cfg.port);
  const uuid = String(cfg.id || '').trim();
  if (!server || !isValidPort(port) || !uuid) {
    throw new Error('VMess payload missing add/port/id');
  }

  const tlsEnabled = String(cfg.tls || '').toLowerCase() === 'tls';
  const sni = String(cfg.sni || cfg.host || server).trim();
  const transport = buildTransport({
    network: String(cfg.net || 'tcp'),
    path: cfg.path ? String(cfg.path) : undefined,
    host: cfg.host ? String(cfg.host) : undefined,
    headerType: cfg.type ? String(cfg.type) : undefined,
  });

  const tls = buildTlsConfig({
    enabled: tlsEnabled,
    serverName: sni || undefined,
    alpn: splitAlpn(cfg.alpn ? String(cfg.alpn) : undefined),
    fingerprint: cfg.fp ? String(cfg.fp) : undefined,
    insecure: Boolean(cfg.allowInsecure || cfg.skipCertVerify),
  });

  const security = String(cfg.scy || cfg.security || 'auto').trim() || 'auto';
  const alterId = Number(cfg.aid ?? 0);

  const outbound: SingboxOutbound = {
    type: 'vmess',
    server,
    server_port: port,
    uuid,
    security,
    alter_id: Number.isFinite(alterId) ? alterId : 0,
    ...(tls ? { tls } : {}),
    ...(transport ? { transport } : {}),
  };

  return createNode(
    {
      name: String(cfg.ps || `VMess ${server}:${port}`),
      protocol: 'vmess',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseVlessUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const url = new URL(uri);
  const uuid = safeDecodeURIComponent(url.username);
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!uuid || !server || !isValidPort(port)) {
    throw new Error('VLESS link missing uuid, host, or port');
  }

  const q = url.searchParams;
  const security = (q.get('security') || 'none').toLowerCase();
  const tlsEnabled = security === 'tls' || security === 'reality';
  const flow = q.get('flow') || undefined;
  const net = q.get('type') || 'tcp';

  const transport = buildTransport({
    network: net,
    path: q.get('path') || undefined,
    host: q.get('host') || undefined,
    serviceName: q.get('serviceName') || undefined,
    headerType: q.get('headerType') || undefined,
  });

  const tls = buildTlsConfig({
    enabled: tlsEnabled,
    serverName: q.get('sni') || q.get('peer') || q.get('host') || server,
    alpn: splitAlpn(q.get('alpn')),
    fingerprint: q.get('fp') || undefined,
    insecure: q.get('allowInsecure') === '1' || q.get('insecure') === '1',
    realityPublicKey: security === 'reality' ? q.get('pbk') || undefined : undefined,
    realityShortId: security === 'reality' ? q.get('sid') || undefined : undefined,
  });

  const outbound: SingboxOutbound = {
    type: 'vless',
    server,
    server_port: port,
    uuid,
    ...(flow ? { flow } : {}),
    ...(tls ? { tls } : {}),
    ...(transport ? { transport } : {}),
  };

  const name = url.hash ? safeDecodeURIComponent(url.hash.slice(1)) : `VLESS ${server}:${port}`;
  return createNode(
    {
      name,
      protocol: 'vless',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseTrojanUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const url = new URL(uri);
  const password = safeDecodeURIComponent(url.username);
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!password || !server || !isValidPort(port)) {
    throw new Error('Trojan link missing password, host, or port');
  }

  const q = url.searchParams;
  const security = (q.get('security') || 'tls').toLowerCase();
  const tlsEnabled = security !== 'none';
  const net = q.get('type') || 'tcp';

  const transport = buildTransport({
    network: net,
    path: q.get('path') || undefined,
    host: q.get('host') || undefined,
    serviceName: q.get('serviceName') || undefined,
    headerType: q.get('headerType') || undefined,
  });

  const tls = buildTlsConfig({
    enabled: tlsEnabled,
    serverName: q.get('sni') || q.get('peer') || server,
    alpn: splitAlpn(q.get('alpn')),
    fingerprint: q.get('fp') || undefined,
    insecure: q.get('allowInsecure') === '1' || q.get('insecure') === '1',
  });

  const outbound: SingboxOutbound = {
    type: 'trojan',
    server,
    server_port: port,
    password,
    ...(tls ? { tls } : {}),
    ...(transport ? { transport } : {}),
  };

  const name = url.hash ? safeDecodeURIComponent(url.hash.slice(1)) : `Trojan ${server}:${port}`;
  return createNode(
    {
      name,
      protocol: 'trojan',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseShadowsocksUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const hashIdx = uri.indexOf('#');
  const name = hashIdx >= 0 ? safeDecodeURIComponent(uri.slice(hashIdx + 1)) : '';
  let body = hashIdx >= 0 ? uri.slice('ss://'.length, hashIdx) : uri.slice('ss://'.length);

  // Strip `?plugin=...` before splitting userinfo/host: a plugin query value may
  // itself contain `@` (e.g. `?plugin=v2ray-plugin;host=a@b`).
  const queryIdx = body.indexOf('?');
  if (queryIdx !== -1) body = body.slice(0, queryIdx);

  let method = '';
  let password = '';
  let server = '';
  let port = 0;

  if (body.includes('@')) {
    // The last `@` separates userinfo from the host, so a password that itself
    // contains `@` (raw or decoded) does not shift the split point.
    const atIdx = body.lastIndexOf('@');
    const userinfoPart = body.slice(0, atIdx);
    const hostPort = body.slice(atIdx + 1).replace(/\/+$/, '');
    const colonIdx = hostPort.lastIndexOf(':');
    if (colonIdx === -1) throw new Error('Invalid Shadowsocks server:port');
    server = hostPort.slice(0, colonIdx).replace(/^\[|\]$/g, '');
    port = Number(hostPort.slice(colonIdx + 1));

    const decodedUserinfo = userinfoPart.includes(':')
      ? safeDecodeURIComponent(userinfoPart)
      : decodeBase64Flexible(safeDecodeURIComponent(userinfoPart));
    const sep = decodedUserinfo.indexOf(':');
    if (sep === -1) throw new Error('Invalid Shadowsocks userinfo');
    method = decodedUserinfo.slice(0, sep);
    password = decodedUserinfo.slice(sep + 1);
  } else {
    const decoded = decodeBase64Flexible(body);
    const atIdx = decoded.lastIndexOf('@');
    if (atIdx === -1) throw new Error('Invalid legacy Shadowsocks URI');
    const userinfo = decoded.slice(0, atIdx);
    const hostPort = decoded.slice(atIdx + 1).replace(/\/+$/, '');
    const sep = userinfo.indexOf(':');
    const colonIdx = hostPort.lastIndexOf(':');
    if (sep === -1 || colonIdx === -1) throw new Error('Invalid legacy Shadowsocks payload');
    method = userinfo.slice(0, sep);
    password = userinfo.slice(sep + 1);
    server = hostPort.slice(0, colonIdx).replace(/^\[|\]$/g, '');
    port = Number(hostPort.slice(colonIdx + 1));
  }

  if (!server || !isValidPort(port) || !method) {
    throw new Error('Shadowsocks node missing required fields');
  }

  const outbound: SingboxOutbound = {
    type: 'shadowsocks',
    server,
    server_port: port,
    method,
    password,
  };

  return createNode(
    {
      name: name || `SS ${server}:${port}`,
      protocol: 'shadowsocks',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseSocksUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const normalized = uri.replace(/^socks5h?:\/\//i, 'socks://');
  const url = new URL(normalized);
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 1080);
  if (!server || !isValidPort(port)) {
    throw new Error('SOCKS link missing host or port');
  }

  const rawUsername = url.username;
  let username = rawUsername ? safeDecodeURIComponent(rawUsername) : '';
  let password = url.password ? safeDecodeURIComponent(url.password) : '';

  // Only fall back to `user:pass` base64 guessing for genuine base64-shaped
  // userinfo whose decoded bytes are valid text (no U+FFFD / control chars).
  if (username && !password && /^[A-Za-z0-9+/_-]+=*$/.test(username)) {
    const maybeDecoded = decodeBase64Flexible(username);
    if (!maybeDecoded.includes('\uFFFD') && !/[\x00-\x1f\x7f]/.test(maybeDecoded)) {
      const sep = maybeDecoded.indexOf(':');
      if (sep > 0) {
        username = maybeDecoded.slice(0, sep);
        password = maybeDecoded.slice(sep + 1);
      }
    }
  }

  const outbound: SingboxOutbound = {
    type: 'socks',
    server,
    server_port: port,
    version: '5',
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };

  const name = url.hash ? safeDecodeURIComponent(url.hash.slice(1)) : `SOCKS5 ${server}:${port}`;
  return createNode(
    {
      name,
      protocol: 'socks',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseHttpProxyUri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const url = new URL(uri);
  const isHttps = url.protocol === 'https:';
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (isHttps ? 443 : 80));
  if (!server || !isValidPort(port)) {
    throw new Error('HTTP proxy link missing host or port');
  }

  const username = url.username ? safeDecodeURIComponent(url.username) : '';
  const password = url.password ? safeDecodeURIComponent(url.password) : '';

  const outbound: SingboxOutbound = {
    type: 'http',
    server,
    server_port: port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(isHttps ? { tls: { enabled: true, server_name: server } } : {}),
  };

  const name = url.hash ? safeDecodeURIComponent(url.hash.slice(1)) : `HTTP ${server}:${port}`;
  return createNode(
    {
      name,
      protocol: 'http',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function parseHysteria2Uri(uri: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const normalized = uri.replace(/^(hysteria2|hy2):\/\//i, 'https://');
  const url = new URL(normalized);
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  const password = safeDecodeURIComponent(url.username);
  if (!server || !isValidPort(port) || !password) {
    throw new Error('Hysteria2 link missing password, host, or port');
  }

  const q = url.searchParams;
  const obfsType = q.get('obfs');
  const obfsPassword = q.get('obfs-password');
  const upMbps = parseBandwidthMbps(q.get('upmbps') || q.get('up'));
  const downMbps = parseBandwidthMbps(q.get('downmbps') || q.get('down'));

  const tls = buildTlsConfig({
    enabled: true,
    serverName: q.get('sni') || server,
    insecure: q.get('insecure') === '1' || q.get('allowInsecure') === '1',
    alpn: splitAlpn(q.get('alpn')),
  });

  const outbound: SingboxOutbound = {
    type: 'hysteria2',
    server,
    server_port: port,
    password,
    ...(upMbps !== undefined ? { up_mbps: upMbps } : {}),
    ...(downMbps !== undefined ? { down_mbps: downMbps } : {}),
    ...(tls ? { tls } : {}),
    ...(obfsType && obfsType !== 'none'
      ? {
          obfs: {
            type: obfsType,
            ...(obfsPassword ? { password: obfsPassword } : {}),
          },
        }
      : {}),
  };

  const name = url.hash ? safeDecodeURIComponent(url.hash.slice(1)) : `Hysteria2 ${server}:${port}`;
  return createNode(
    {
      name,
      protocol: 'hysteria2',
      server,
      port,
      rawUri: uri,
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

function convertV2RayOutbound(obj: Record<string, unknown>, usedPorts: Set<number>, subscriptionId?: string): ProxyNode | null {
  const protocolRaw = String(obj.protocol || '').toLowerCase();
  const settings = (obj.settings || {}) as Record<string, unknown>;
  const stream = (obj.streamSettings || {}) as Record<string, unknown>;
  const tagName = String(obj.tag || '').trim();

  if (['freedom', 'blackhole', 'dns', 'direct', 'block'].includes(protocolRaw)) {
    return null;
  }

  const net = String(stream.network || 'tcp');
  const ws = (stream.wsSettings || {}) as Record<string, unknown>;
  const grpc = (stream.grpcSettings || {}) as Record<string, unknown>;
  const http = (stream.httpSettings || {}) as Record<string, unknown>;
  const headers = (ws.headers || {}) as Record<string, unknown>;

  const transport = buildTransport({
    network: net,
    path: (ws.path as string) || (http.path as string) || undefined,
    host:
      (headers.Host as string) ||
      (Array.isArray(http.host) ? (http.host as string[]).join(',') : undefined),
    serviceName: (grpc.serviceName as string) || undefined,
    maxEarlyData: typeof ws.maxEarlyData === 'number' ? ws.maxEarlyData : undefined,
    earlyDataHeaderName:
      typeof ws.earlyDataHeaderName === 'string' ? ws.earlyDataHeaderName : undefined,
  });

  const sec = String(stream.security || 'none').toLowerCase();
  const tlsSettings = (stream.tlsSettings || {}) as Record<string, unknown>;
  const realitySettings = (stream.realitySettings || {}) as Record<string, unknown>;

  const tls = buildTlsConfig({
    enabled: sec === 'tls' || sec === 'reality',
    serverName:
      (tlsSettings.serverName as string) ||
      (realitySettings.serverName as string) ||
      undefined,
    insecure: Boolean(tlsSettings.allowInsecure),
    alpn: splitAlpn(tlsSettings.alpn as string[] | undefined),
    fingerprint:
      (tlsSettings.fingerprint as string) ||
      (realitySettings.fingerprint as string) ||
      undefined,
    realityPublicKey: (realitySettings.publicKey as string) || undefined,
    realityShortId: (realitySettings.shortId as string) || undefined,
  });

  if (protocolRaw === 'vmess' || protocolRaw === 'vless') {
    const vnext = Array.isArray(settings.vnext) ? (settings.vnext[0] as Record<string, unknown>) : null;
    const user = vnext && Array.isArray(vnext.users) ? (vnext.users[0] as Record<string, unknown>) : null;
    if (!vnext || !user) return null;

    const server = String(vnext.address || '');
    const port = Number(vnext.port);
    const uuid = String(user.id || '');
    if (!server || !isValidPort(port) || !uuid) return null;

    const outbound: SingboxOutbound =
      protocolRaw === 'vmess'
        ? {
            type: 'vmess',
            server,
            server_port: port,
            uuid,
            security: String(user.security || 'auto'),
            alter_id: Number(user.alterId ?? 0),
            ...(tls ? { tls } : {}),
            ...(transport ? { transport } : {}),
          }
        : {
            type: 'vless',
            server,
            server_port: port,
            uuid,
            ...(user.flow ? { flow: String(user.flow) } : {}),
            ...(tls ? { tls } : {}),
            ...(transport ? { transport } : {}),
          };

    return createNode(
      {
        name: tagName && tagName !== 'proxy' ? tagName : `${protocolRaw.toUpperCase()} ${server}:${port}`,
        protocol: protocolRaw,
        server,
        port,
        singboxOutbound: outbound,
        subscriptionId,
      },
      usedPorts
    );
  }

  if (protocolRaw === 'trojan' || protocolRaw === 'shadowsocks') {
    const srv = Array.isArray(settings.servers) ? (settings.servers[0] as Record<string, unknown>) : null;
    if (!srv) return null;
    const server = String(srv.address || '');
    const port = Number(srv.port);
    if (!server || !isValidPort(port)) return null;

    const outbound: SingboxOutbound =
      protocolRaw === 'trojan'
        ? {
            type: 'trojan',
            server,
            server_port: port,
            password: String(srv.password || ''),
            ...(tls ? { tls } : {}),
            ...(transport ? { transport } : {}),
          }
        : {
            type: 'shadowsocks',
            server,
            server_port: port,
            method: String(srv.method || ''),
            password: String(srv.password || ''),
          };

    return createNode(
      {
        name: tagName && tagName !== 'proxy' ? tagName : `${protocolRaw} ${server}:${port}`,
        protocol: protocolRaw,
        server,
        port,
        singboxOutbound: outbound,
        subscriptionId,
      },
      usedPorts
    );
  }

  if (protocolRaw === 'socks' || protocolRaw === 'http') {
    const srv = Array.isArray(settings.servers) ? (settings.servers[0] as Record<string, unknown>) : null;
    if (!srv) return null;
    const server = String(srv.address || '');
    const port = Number(srv.port);
    const user = Array.isArray(srv.users) ? (srv.users[0] as Record<string, unknown>) : null;
    if (!server || !isValidPort(port)) return null;

    const outbound: SingboxOutbound = {
      type: protocolRaw,
      server,
      server_port: port,
      ...(protocolRaw === 'socks' ? { version: '5' } : {}),
      ...(user?.user ? { username: String(user.user) } : {}),
      ...(user?.pass ? { password: String(user.pass) } : {}),
    };

    return createNode(
      {
        name: tagName && tagName !== 'proxy' ? tagName : `${protocolRaw.toUpperCase()} ${server}:${port}`,
        protocol: protocolRaw,
        server,
        port,
        singboxOutbound: outbound,
        subscriptionId,
      },
      usedPorts
    );
  }

  return null;
}

function normalizeProtocolName(typeStr: string): ProxyProtocol | null {
  const t = typeStr.toLowerCase();
  if (t === 'vmess' || t === 'vless' || t === 'trojan' || t === 'shadowsocks' || t === 'socks' || t === 'http' || t === 'hysteria2') {
    return t;
  }
  return null;
}

function parseJsonConfig(raw: string, usedPorts: Set<number>, subscriptionId?: string): ParseOutput {
  const nodes: ProxyNode[] = [];
  const errors: string[] = [];
  const parsed = JSON.parse(raw) as unknown;

  const candidates: Record<string, unknown>[] = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') candidates.push(item as Record<string, unknown>);
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.outbounds)) {
      for (const item of obj.outbounds) {
        if (item && typeof item === 'object') candidates.push(item as Record<string, unknown>);
      }
    } else {
      candidates.push(obj);
    }
  }

  for (const item of candidates) {
    try {
      if (typeof item.protocol === 'string') {
        const converted = convertV2RayOutbound(item, usedPorts, subscriptionId);
        if (converted) nodes.push(converted);
        continue;
      }

      if (typeof item.type === 'string') {
        const proto = normalizeProtocolName(item.type);
        if (!proto) continue;
        const server = String(item.server || '');
        const port = Number(item.server_port);
        if (!server || !isValidPort(port)) {
          errors.push(`JSON outbound (${item.tag || item.type}) missing server or server_port`);
          continue;
        }
        const clone = { ...item };
        delete clone.tag;
        nodes.push(
          createNode(
            {
              name: String(item.tag || `${proto.toUpperCase()} ${server}:${port}`),
              protocol: proto,
              server,
              port,
              singboxOutbound: clone as SingboxOutbound,
              subscriptionId,
            },
            usedPorts
          )
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (nodes.length === 0 && errors.length === 0) {
    errors.push('JSON 中未识别到受支持的出站节点 (vmess/vless/trojan/shadowsocks/socks/http/hysteria2)');
  }

  return { nodes, errors };
}

// ---------------------------------------------------------------------------
// Universal non-V2Ray formats
//   1. bare `host:port` / `host:port:user:pass` lists
//   2. WireGuard `.conf` ([Interface] + [Peer]) -> sing-box *endpoint*
//   3. Clash / Mihomo YAML `proxies:` blocks (flow style + multi-line mappings)
//
// WireGuard note: `sing-box check` on 1.14.7 rejects the legacy `wireguard`
// outbound ("WireGuard outbound is deprecated in sing-box 1.11.0 and removed in
// sing-box 1.13.0, use WireGuard endpoint instead"), so the parser emits an
// endpoint-shaped object (`address` / `private_key` / `peers[].allowed_ips`) that
// is valid inside the top-level `endpoints` array.
// ---------------------------------------------------------------------------

type YamlScalar = string | number | boolean | null;
type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };
type YamlMap = { [key: string]: YamlValue };

interface YamlSourceLine {
  indent: number;
  text: string;
}

/** Cursor over pre-sanitized YAML lines; `fork` seeds an inline first key of a sequence item. */
class YamlCursor {
  private readonly source: YamlSourceLine[];
  private index: number;
  private readonly seed: YamlSourceLine | null;
  private seedConsumed: boolean;

  constructor(source: YamlSourceLine[], index: number, seed: YamlSourceLine | null = null) {
    this.source = source;
    this.index = index;
    this.seed = seed;
    this.seedConsumed = seed === null;
  }

  peek(): YamlSourceLine | null {
    if (!this.seedConsumed && this.seed) return this.seed;
    return this.index < this.source.length ? this.source[this.index] : null;
  }

  consume(): YamlSourceLine | null {
    if (!this.seedConsumed && this.seed) {
      this.seedConsumed = true;
      return this.seed;
    }
    if (this.index >= this.source.length) return null;
    const line = this.source[this.index];
    this.index += 1;
    return line;
  }

  fork(seed: YamlSourceLine): YamlCursor {
    return new YamlCursor(this.source, this.index, seed);
  }

  seek(position: number): void {
    this.index = position;
    this.seedConsumed = true;
  }

  get position(): number {
    return this.index;
  }
}

/** Drop a trailing ` # comment` (or ` // comment`) that is not inside quotes. */
function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function tokenizeYaml(text: string): YamlSourceLine[] {
  const lines: YamlSourceLine[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!raw.trim()) continue;
    if (/^\s*#/.test(raw)) continue;
    const content = stripYamlComment(raw.replace(/\t/g, '  '));
    const trimmed = content.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    const indent = content.length - content.trimStart().length;
    lines.push({ indent, text: trimmed });
  }
  return lines;
}

/** Locate the `key:` separator of a block mapping line (quotes/brackets aware). */
function splitYamlKeyValue(text: string): { key: string; value: string } | null {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const rawKey = text.slice(0, i).trim();
        if (!rawKey) return null;
        const key = rawKey.startsWith('"') || rawKey.startsWith("'") ? parseYamlQuoted(rawKey, 0).value : rawKey;
        return { key, value: text.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function parseYamlQuoted(src: string, start: number): { value: string; pos: number } {
  const quote = src[start];
  let out = '';
  let i = start + 1;

  if (quote === '"') {
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') {
        const esc = src[i + 1] ?? '';
        i += 2;
        if (esc === 'n') out += '\n';
        else if (esc === 't') out += '\t';
        else if (esc === 'r') out += '\r';
        else if (esc === 'u') {
          const hex = src.slice(i, i + 4);
          const code = Number.parseInt(hex, 16);
          if (Number.isFinite(code)) out += String.fromCharCode(code);
          i += 4;
        } else out += esc;
        continue;
      }
      if (ch === '"') return { value: out, pos: i + 1 };
      out += ch;
      i += 1;
    }
    return { value: out, pos: i };
  }

  while (i < src.length) {
    const ch = src[i];
    if (ch === "'") {
      if (src[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, pos: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return { value: out, pos: i };
}

/** Index of the first flow separator at depth 0, outside quoted strings. */
function scanYamlFlow(src: string, start: number, stops: string): number {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") {
        if (src[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (depth === 0) return i;
      depth -= 1;
      continue;
    }
    if (depth === 0 && stops.includes(ch)) return i;
  }
  return src.length;
}

function parseYamlScalar(raw: string): YamlScalar {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) return parseYamlQuoted(text, 0).value;
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return parseYamlQuoted(text, 0).value;
  if (text === 'null' || text === 'Null' || text === 'NULL' || text === '~') return null;
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  if (/^-?(?:0|[1-9]\d*)$/.test(text)) {
    // 16+ digit ids (Reality short-id) and values beyond MAX_SAFE_INTEGER would
    // silently lose precision as JS numbers, so keep them as raw strings.
    if (text.replace(/^-/, '').length > 15) return text;
    const numeric = Number(text);
    return Number.isSafeInteger(numeric) ? numeric : text;
  }
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(text)) return Number(text);
  return text;
}

/** Recursive-descent parser for YAML flow collections: `{ ... }` / `[ ... ]`. */
function parseYamlFlowValue(src: string, start: number): { value: YamlValue; pos: number } {
  let pos = start;
  while (pos < src.length && /\s/.test(src[pos])) pos += 1;
  if (pos >= src.length) return { value: null, pos };

  const ch = src[pos];

  if (ch === '{') {
    pos += 1;
    const map: YamlMap = {};
    for (;;) {
      while (pos < src.length && /[\s,]/.test(src[pos])) pos += 1;
      if (pos >= src.length) break;
      if (src[pos] === '}') {
        pos += 1;
        break;
      }

      let key: string;
      if (src[pos] === '"' || src[pos] === "'") {
        const quoted = parseYamlQuoted(src, pos);
        key = quoted.value;
        pos = quoted.pos;
      } else {
        const keyEnd = scanYamlFlow(src, pos, ':,}');
        key = src.slice(pos, keyEnd).trim();
        pos = keyEnd;
      }

      while (pos < src.length && /\s/.test(src[pos])) pos += 1;
      if (src[pos] === ':') pos += 1;

      const entry = parseYamlFlowValue(src, pos);
      pos = entry.pos;
      if (key) map[key] = entry.value;

      while (pos < src.length && /\s/.test(src[pos])) pos += 1;
      if (src[pos] === ',') {
        pos += 1;
        continue;
      }
      if (src[pos] === '}') {
        pos += 1;
        break;
      }
      if (pos >= src.length) break;
      pos += 1; // tolerate malformed flow maps instead of spinning forever
    }
    return { value: map, pos };
  }

  if (ch === '[') {
    pos += 1;
    const items: YamlValue[] = [];
    for (;;) {
      while (pos < src.length && /[\s,]/.test(src[pos])) pos += 1;
      if (pos >= src.length) break;
      if (src[pos] === ']') {
        pos += 1;
        break;
      }
      const item = parseYamlFlowValue(src, pos);
      pos = item.pos;
      items.push(item.value);

      while (pos < src.length && /\s/.test(src[pos])) pos += 1;
      if (src[pos] === ',') {
        pos += 1;
        continue;
      }
      if (src[pos] === ']') {
        pos += 1;
        break;
      }
      if (pos >= src.length) break;
      pos += 1;
    }
    return { value: items, pos };
  }

  if (ch === '"' || ch === "'") {
    const quoted = parseYamlQuoted(src, pos);
    return { value: quoted.value, pos: quoted.pos };
  }

  const end = scanYamlFlow(src, pos, ',}]');
  return { value: parseYamlScalar(src.slice(pos, end)), pos: end };
}

function parseYamlInlineValue(raw: string): YamlValue {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) return parseYamlFlowValue(text, 0).value;
  return parseYamlScalar(text);
}

function parseYamlMapping(cursor: YamlCursor, indent: number): YamlMap {
  const map: YamlMap = {};
  for (;;) {
    const line = cursor.peek();
    if (!line) break;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      cursor.consume(); // stray deeper line: ignore instead of failing the document
      continue;
    }
    if (/^-(?:\s|$)/.test(line.text)) break;

    const pair = splitYamlKeyValue(line.text);
    if (!pair) {
      cursor.consume();
      continue;
    }
    cursor.consume();

    if (pair.value === '') {
      const next = cursor.peek();
      if (next && next.indent > indent) {
        map[pair.key] = parseYamlBlock(cursor, next.indent);
      } else if (next && next.indent === indent && /^-(?:\s|$)/.test(next.text)) {
        // YAML allows a block sequence at the same indent as its parent key,
        // which is the layout `clash`/`mihomo` writes for `proxies:`/`rules:`.
        map[pair.key] = parseYamlSequence(cursor, indent);
      } else {
        map[pair.key] = null;
      }
      continue;
    }

    if (/^[|>][+-]?$/.test(pair.value)) {
      // Block scalar: keep the literal body instead of trying to parse it.
      const collected: string[] = [];
      const fold = pair.value.startsWith('>');
      for (;;) {
        const body = cursor.peek();
        if (!body || body.indent <= indent) break;
        cursor.consume();
        collected.push(body.text);
      }
      map[pair.key] = fold ? collected.join(' ') : collected.join('\n');
      continue;
    }

    map[pair.key] = parseYamlInlineValue(pair.value);
  }
  return map;
}

function parseYamlSequence(cursor: YamlCursor, indent: number): YamlValue[] {
  const items: YamlValue[] = [];
  for (;;) {
    const line = cursor.peek();
    if (!line || line.indent !== indent || !/^-(?:\s|$)/.test(line.text)) break;
    cursor.consume();

    const rest = line.text.replace(/^-\s*/, '');
    if (!rest) {
      const next = cursor.peek();
      items.push(next && next.indent > indent ? parseYamlBlock(cursor, next.indent) : null);
      continue;
    }

    if (rest.startsWith('{') || rest.startsWith('[')) {
      items.push(parseYamlInlineValue(rest));
      continue;
    }

    if (splitYamlKeyValue(rest)) {
      // `- name: x` starts a mapping whose continuation lines are indented deeper.
      const next = cursor.peek();
      const mapIndent = next && next.indent > indent ? next.indent : indent + 2;
      const branch = cursor.fork({ indent: mapIndent, text: rest });
      items.push(parseYamlMapping(branch, mapIndent));
      cursor.seek(branch.position);
      continue;
    }

    items.push(parseYamlInlineValue(rest));
  }
  return items;
}

function parseYamlBlock(cursor: YamlCursor, indent: number): YamlValue {
  const line = cursor.peek();
  if (!line) return null;
  if (/^-(?:\s|$)/.test(line.text)) return parseYamlSequence(cursor, indent);
  return parseYamlMapping(cursor, indent);
}

function parseYamlDocument(text: string): YamlValue {
  const lines = tokenizeYaml(text);
  if (lines.length === 0) return null;
  const first = lines[0].text;
  if (first.startsWith('{') || first.startsWith('[')) return parseYamlInlineValue(first);
  const cursor = new YamlCursor(lines, 0);
  return /^-(?:\s|$)/.test(first) ? parseYamlSequence(cursor, lines[0].indent) : parseYamlMapping(cursor, lines[0].indent);
}

// --- YAML value accessors --------------------------------------------------

function yamlString(value: YamlValue | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function firstString(...values: Array<YamlValue | undefined>): string {
  for (const value of values) {
    const text = yamlString(value);
    if (text) return text;
  }
  return '';
}

function yamlNumber(value: YamlValue | undefined): number {
  const text = yamlString(value);
  if (!text) return Number.NaN;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function yamlBoolean(value: YamlValue | undefined, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  const text = yamlString(value).toLowerCase();
  if (text === 'true' || text === 'yes' || text === 'on' || text === '1') return true;
  if (text === 'false' || text === 'no' || text === 'off' || text === '0') return false;
  return fallback;
}

function yamlMap(value: YamlValue | undefined): YamlMap {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return {};
}

function yamlArray(value: YamlValue | undefined): YamlValue[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

// --- WireGuard `.conf` -----------------------------------------------------

interface IniSection {
  name: string;
  entries: Array<{ key: string; value: string }>;
}

function stripIniComment(value: string): string {
  for (let i = 1; i < value.length; i += 1) {
    if ((value[i] === '#' || value[i] === ';') && /\s/.test(value[i - 1])) return value.slice(0, i).trim();
  }
  return value;
}

function parseIniSections(text: string): IniSection[] {
  const sections: IniSection[] = [];
  let current: IniSection | null = null;

  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;

    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      current = { name: header[1].trim(), entries: [] };
      sections.push(current);
      continue;
    }

    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    current.entries.push({ key, value: stripIniComment(line.slice(eq + 1).trim()) });
  }

  return sections;
}

function iniValue(section: IniSection | undefined, ...names: string[]): string {
  if (!section) return '';
  const wanted = names.map((name) => name.toLowerCase());
  for (const entry of section.entries) {
    if (wanted.includes(entry.key.toLowerCase())) return entry.value;
  }
  return '';
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function splitHostPort(raw: string): { host: string; port: number } {
  const text = raw.trim();
  let host = '';
  let portText = '';

  if (text.startsWith('[')) {
    const closing = text.indexOf(']');
    if (closing === -1) throw new Error(`无效的 Endpoint: ${text}`);
    host = text.slice(1, closing);
    const rest = text.slice(closing + 1);
    if (!rest.startsWith(':')) throw new Error(`Endpoint 缺少端口: ${text}`);
    portText = rest.slice(1);
  } else {
    const sep = text.lastIndexOf(':');
    if (sep <= 0) throw new Error(`无效的 Endpoint: ${text}`);
    host = text.slice(0, sep);
    portText = text.slice(sep + 1);
  }

  const port = Number(portText);
  if (!host || !/^\d{1,5}$/.test(portText) || !isValidPort(port)) {
    throw new Error(`无效的 Endpoint: ${text}`);
  }
  return { host, port };
}

function looksLikeWireGuardConf(text: string): boolean {
  return /\[interface\]/i.test(text) && /\[peer\]/i.test(text);
}

function parseWireGuardConf(raw: string, usedPorts: Set<number>, subscriptionId?: string): ParseOutput {
  const nodes: ProxyNode[] = [];
  const errors: string[] = [];

  const sections = parseIniSections(raw);
  const iface = sections.find((section) => section.name.toLowerCase() === 'interface');
  const peers = sections.filter((section) => section.name.toLowerCase() === 'peer');

  const privateKey = iniValue(iface, 'PrivateKey');
  if (!privateKey) errors.push('WireGuard [Interface] 缺少 PrivateKey');
  const addresses = splitCsv(iniValue(iface, 'Address'));
  const mtuValue = Number(iniValue(iface, 'MTU'));
  const mtu = Number.isFinite(mtuValue) && mtuValue > 0 ? mtuValue : 0;

  if (peers.length === 0) {
    errors.push('WireGuard 配置缺少 [Peer] 段');
    return { nodes, errors };
  }

  peers.forEach((peer, index) => {
    try {
      const publicKey = iniValue(peer, 'PublicKey');
      const endpoint = iniValue(peer, 'Endpoint');
      if (!publicKey) throw new Error(`[Peer] #${index + 1} 缺少 PublicKey`);
      if (!endpoint) throw new Error(`[Peer] #${index + 1} 缺少 Endpoint`);
      if (!privateKey) throw new Error('[Interface] 缺少 PrivateKey，无法生成 WireGuard 节点');

      const { host, port } = splitHostPort(endpoint);
      const presharedKey = iniValue(peer, 'PresharedKey');
      const allowedIps = splitCsv(iniValue(peer, 'AllowedIPs'));
      const keepalive = Number(iniValue(peer, 'PersistentKeepalive'));

      // Endpoint schema verified against `sing-box check` (1.14.7): local
      // addresses go in `address`, and `peers[].allowed_ips` is mandatory.
      const peerConfig: Record<string, unknown> = {
        address: host,
        port,
        public_key: publicKey,
        allowed_ips: allowedIps.length > 0 ? allowedIps : ['0.0.0.0/0', '::/0'],
        ...(presharedKey ? { pre_shared_key: presharedKey } : {}),
        ...(Number.isFinite(keepalive) && keepalive > 0 ? { persistent_keepalive_interval: keepalive } : {}),
      };

      const outbound: SingboxOutbound = {
        type: 'wireguard',
        ...(addresses.length > 0 ? { address: addresses } : {}),
        private_key: privateKey,
        peers: [peerConfig],
        ...(mtu > 0 ? { mtu } : {}),
      };

      nodes.push(
        createNode(
          {
            name: `WireGuard ${host}:${port}`,
            protocol: 'wireguard',
            server: host,
            port,
            singboxOutbound: outbound,
            subscriptionId,
          },
          usedPorts
        )
      );
    } catch (error) {
      errors.push(`WireGuard 节点 #${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  return { nodes, errors };
}

// --- bare `host:port[:user:pass]` lines ------------------------------------

interface BareEndpointParts {
  host: string;
  port: number;
  username: string;
  password: string;
}

/** Trim ` # comment` / ` // comment` suffixes that follow whitespace. */
function stripTrailingComment(line: string): string {
  for (let i = 1; i < line.length; i += 1) {
    const ch = line[i];
    if (!/\s/.test(line[i - 1])) continue;
    if (ch === '#') return line.slice(0, i).trim();
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i).trim();
  }
  return line.trim();
}

function isPlausibleBareHost(host: string): boolean {
  if (!host) return false;
  if (/\s/.test(host)) return false;
  return !/[/@?#]/.test(host);
}

function parseBareEndpointLine(line: string): BareEndpointParts {
  const cleaned = stripTrailingComment(line);
  if (!cleaned) throw new Error('空条目');
  if (/\s/.test(cleaned)) throw new Error(`无法识别的条目: ${cleaned.slice(0, 32)}`);

  let host = '';
  let remainder = '';

  if (cleaned.startsWith('[')) {
    // `[IPv6]:port[:user[:pass]]`
    const closing = cleaned.indexOf(']');
    if (closing === -1) throw new Error(`IPv6 地址缺少 "]": ${cleaned.slice(0, 32)}`);
    host = cleaned.slice(1, closing);
    remainder = cleaned.slice(closing + 1);
    if (!remainder.startsWith(':')) throw new Error(`IPv6 地址缺少端口: ${cleaned.slice(0, 32)}`);
    remainder = remainder.slice(1);
  } else {
    const sep = cleaned.indexOf(':');
    if (sep === -1) throw new Error(`缺少端口: ${cleaned.slice(0, 32)}`);
    host = cleaned.slice(0, sep);
    remainder = cleaned.slice(sep + 1);
  }

  // `remainder` is `port[:user[:pass]]`; a password may contain ':'.
  const parts = remainder.split(':');
  const portText = (parts[0] || '').trim();
  const username = parts.length >= 2 ? parts[1] : '';
  const password = parts.length >= 3 ? parts.slice(2).join(':') : '';

  if (!isPlausibleBareHost(host)) throw new Error(`无效主机名: ${host}`);
  if (!/^\d{1,5}$/.test(portText)) throw new Error(`无效端口: ${portText || '(空)'}`);
  const port = Number(portText);
  if (!isValidPort(port)) throw new Error(`端口超出范围: ${portText}`);

  return { host, port, username, password };
}

function parseBareProxyLine(
  line: string,
  usedPorts: Set<number>,
  subscriptionId: string | undefined,
  defaultBareProtocol: 'socks' | 'http'
): ProxyNode {
  const parts = parseBareEndpointLine(line);
  const isHttp = defaultBareProtocol === 'http';

  const outbound: SingboxOutbound = isHttp
    ? {
        type: 'http',
        server: parts.host,
        server_port: parts.port,
        ...(parts.username ? { username: parts.username } : {}),
        ...(parts.password ? { password: parts.password } : {}),
      }
    : {
        type: 'socks',
        server: parts.host,
        server_port: parts.port,
        version: '5',
        ...(parts.username ? { username: parts.username } : {}),
        ...(parts.password ? { password: parts.password } : {}),
      };

  return createNode(
    {
      name: `${isHttp ? 'HTTP' : 'SOCKS5'} ${parts.host}:${parts.port}`,
      protocol: isHttp ? 'http' : 'socks',
      server: parts.host,
      port: parts.port,
      rawUri: stripTrailingComment(line),
      singboxOutbound: outbound,
      subscriptionId,
    },
    usedPorts
  );
}

// --- Clash / Mihomo YAML ---------------------------------------------------

function looksLikeClashYaml(text: string): boolean {
  let sawProxies = false;
  let sawProxyListItem = false;

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^proxies\s*:/.test(line)) sawProxies = true;
    if (/^-(?:\s|$)/.test(line)) {
      const rest = line.replace(/^-\s*/, '');
      if (rest.startsWith('{') || /^["']?name["']?\s*:/.test(rest)) sawProxyListItem = true;
    }
  }

  return sawProxies || sawProxyListItem;
}

/** Map Clash `network` + `*-opts` blocks onto a sing-box transport object. */
function clashTransport(proxy: YamlMap): Record<string, unknown> | undefined {
  const network = (yamlString(proxy.network) || yamlString(proxy.net) || 'tcp').toLowerCase();
  const wsOpts = yamlMap(proxy['ws-opts']);
  const grpcOpts = yamlMap(proxy['grpc-opts']);
  const h2Opts = yamlMap(proxy['h2-opts']);
  const httpOpts = yamlMap(proxy['http-opts']);
  const wsHeaders = yamlMap(wsOpts.headers);
  const legacyWsHeaders = yamlMap(proxy['ws-headers']);

  const wsPath = firstString(wsOpts.path, proxy['ws-path']);
  const wsHost = firstString(
    wsHeaders.Host,
    wsHeaders.host,
    legacyWsHeaders.Host,
    legacyWsHeaders.host,
    proxy.host
  );
  const httpHosts = yamlArray(httpOpts.host)
    .map((item) => yamlString(item))
    .filter(Boolean)
    .join(',');
  const h2Hosts = yamlArray(h2Opts.host)
    .map((item) => yamlString(item))
    .filter(Boolean)
    .join(',');

  if (network === 'ws' || network === 'websocket') {
    const maxEarlyData = yamlNumber(wsOpts['max-early-data'] ?? wsOpts.maxEarlyData);
    const earlyDataHeaderName =
      firstString(wsOpts['early-data-header-name'], wsOpts.earlyDataHeaderName) || undefined;
    return buildTransport({
      network: 'ws',
      path: wsPath || '/',
      host: wsHost || undefined,
      ...(Number.isFinite(maxEarlyData) && maxEarlyData > 0 ? { maxEarlyData } : {}),
      ...(earlyDataHeaderName ? { earlyDataHeaderName } : {}),
    });
  }

  if (network === 'grpc') {
    return buildTransport({
      network: 'grpc',
      serviceName:
        firstString(grpcOpts['grpc-service-name'], grpcOpts['service-name'], proxy['grpc-service-name']) ||
        undefined,
    });
  }

  if (network === 'h2' || network === 'http') {
    return buildTransport({
      network: 'http',
      path: firstString(h2Opts.path, httpOpts.path, proxy.path) || '/',
      host: h2Hosts || httpHosts || wsHost || undefined,
    });
  }

  if (network === 'httpupgrade') {
    return buildTransport({
      network: 'httpupgrade',
      path: wsPath || firstString(proxy.path) || '/',
      host: wsHost || undefined,
    });
  }

  if ((network === 'tcp' || network === 'raw') && Object.keys(httpOpts).length > 0) {
    return buildTransport({
      network: 'tcp',
      headerType: 'http',
      path: firstString(httpOpts.path, proxy.path) || undefined,
      host: firstString(httpOpts.host, proxy.host) || undefined,
    });
  }

  return undefined;
}

/** Clash TLS block (`tls`, `sni`, `alpn`, `skip-cert-verify`, `reality-opts`, ...). */
function clashTlsConfig(
  proxy: YamlMap,
  server: string,
  defaultEnabled: boolean
): Record<string, unknown> | undefined {
  const reality = yamlMap(proxy['reality-opts']);
  const realityKey = firstString(reality['public-key'], reality.publicKey, reality['public_key']);
  const enabled = proxy.tls === undefined ? defaultEnabled : yamlBoolean(proxy.tls, defaultEnabled);
  if (!enabled && !realityKey) return undefined;

  const alpnValue = proxy.alpn;
  const alpn = Array.isArray(alpnValue)
    ? alpnValue.map((item) => yamlString(item)).filter(Boolean)
    : splitAlpn(yamlString(alpnValue));

  return buildTlsConfig({
    enabled: true,
    serverName: firstString(proxy.servername, proxy['server-name'], proxy.sni, proxy.peer) || server,
    insecure: yamlBoolean(proxy['skip-cert-verify'], false),
    alpn,
    fingerprint: firstString(proxy['client-fingerprint'], proxy.fingerprint) || undefined,
    realityPublicKey: realityKey || undefined,
    realityShortId: firstString(reality['short-id'], reality.shortId, reality['short_id']) || undefined,
  });
}

function clashProxyToNode(
  proxy: YamlMap,
  index: number,
  usedPorts: Set<number>,
  subscriptionId?: string
): ProxyNode | null {
  const type = (yamlString(proxy.type) || '').toLowerCase();
  if (!type) throw new Error(`第 ${index + 1} 个 Clash 代理缺少 type 字段`);
  if (['direct', 'reject', 'block', 'pass', 'dns'].includes(type)) return null;

  const server = firstString(proxy.server, proxy.address, proxy.hostname);
  const port = yamlNumber(proxy.port);
  if (!server) throw new Error(`Clash ${type} 代理缺少 server`);
  if (!isValidPort(port)) {
    throw new Error(`Clash ${type} 代理端口无效: ${yamlString(proxy.port) || '(空)'}`);
  }

  const name = firstString(proxy.name) || `${type.toUpperCase()} ${server}:${port}`;

  const make = (protocol: ProxyProtocol, outbound: SingboxOutbound): ProxyNode =>
    createNode(
      {
        name,
        protocol,
        server,
        port,
        singboxOutbound: outbound,
        subscriptionId,
      },
      usedPorts
    );

  if (type === 'ss' || type === 'shadowsocks') {
    const method = firstString(proxy.cipher, proxy.method);
    const password = yamlString(proxy.password);
    if (!method) throw new Error('Clash Shadowsocks 代理缺少 cipher');
    return make('shadowsocks', {
      type: 'shadowsocks',
      server,
      server_port: port,
      method,
      password,
    });
  }

  if (type === 'vmess') {
    const uuid = firstString(proxy.uuid);
    if (!uuid) throw new Error('Clash VMess 代理缺少 uuid');
    const alterId = yamlNumber(proxy.alterId ?? proxy.alterid ?? proxy.aid);
    const tls = clashTlsConfig(proxy, server, false);
    const transport = clashTransport(proxy);
    return make('vmess', {
      type: 'vmess',
      server,
      server_port: port,
      uuid,
      security: firstString(proxy.cipher, proxy.security) || 'auto',
      alter_id: Number.isFinite(alterId) ? alterId : 0,
      ...(tls ? { tls } : {}),
      ...(transport ? { transport } : {}),
    });
  }

  if (type === 'vless') {
    const uuid = firstString(proxy.uuid);
    if (!uuid) throw new Error('Clash VLESS 代理缺少 uuid');
    const flow = firstString(proxy.flow);
    const tls = clashTlsConfig(proxy, server, false);
    const transport = clashTransport(proxy);
    return make('vless', {
      type: 'vless',
      server,
      server_port: port,
      uuid,
      ...(flow ? { flow } : {}),
      ...(tls ? { tls } : {}),
      ...(transport ? { transport } : {}),
    });
  }

  if (type === 'trojan') {
    const password = firstString(proxy.password, proxy.auth);
    if (!password) throw new Error('Clash Trojan 代理缺少 password');
    const tls = clashTlsConfig(proxy, server, true);
    const transport = clashTransport(proxy);
    return make('trojan', {
      type: 'trojan',
      server,
      server_port: port,
      password,
      ...(tls ? { tls } : {}),
      ...(transport ? { transport } : {}),
    });
  }

  if (type === 'socks' || type === 'socks5') {
    const username = firstString(proxy.username, proxy.user);
    const password = yamlString(proxy.password);
    return make('socks', {
      type: 'socks',
      server,
      server_port: port,
      version: '5',
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    });
  }

  if (type === 'http' || type === 'https') {
    const username = firstString(proxy.username, proxy.user);
    const password = yamlString(proxy.password);
    const tls = clashTlsConfig(proxy, server, type === 'https');
    return make('http', {
      type: 'http',
      server,
      server_port: port,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(tls ? { tls } : {}),
    });
  }

  if (type === 'hysteria2' || type === 'hy2') {
    const password = firstString(proxy.password, proxy.auth, proxy['auth-str']);
    if (!password) throw new Error('Clash Hysteria2 代理缺少 password');
    const tls = clashTlsConfig(proxy, server, true);
    const obfsType = firstString(proxy.obfs);
    const obfsPassword = firstString(proxy['obfs-password'], proxy.obfsPassword);
    const upMbps = parseBandwidthMbps(firstString(proxy.up, proxy['up-mbps']));
    const downMbps = parseBandwidthMbps(firstString(proxy.down, proxy['down-mbps']));
    return make('hysteria2', {
      type: 'hysteria2',
      server,
      server_port: port,
      password,
      ...(upMbps !== undefined ? { up_mbps: upMbps } : {}),
      ...(downMbps !== undefined ? { down_mbps: downMbps } : {}),
      ...(tls ? { tls } : {}),
      ...(obfsType && obfsType !== 'none'
        ? { obfs: { type: obfsType, ...(obfsPassword ? { password: obfsPassword } : {}) } }
        : {}),
    });
  }

  throw new Error(`不支持的 Clash 代理类型: ${type}`);
}

function parseClashYamlConfig(raw: string, usedPorts: Set<number>, subscriptionId?: string): ParseOutput {
  const nodes: ProxyNode[] = [];
  const errors: string[] = [];

  let document: YamlValue;
  try {
    document = parseYamlDocument(raw);
  } catch (error) {
    return {
      nodes: [],
      errors: [`Clash YAML 解析失败: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  let entries: YamlValue[] = [];
  if (Array.isArray(document)) {
    entries = document;
  } else if (document && typeof document === 'object') {
    const proxies = (document as YamlMap).proxies;
    if (Array.isArray(proxies)) entries = proxies;
    else if (proxies && typeof proxies === 'object') entries = [proxies];
  }

  if (entries.length === 0) {
    return { nodes, errors: ['未在 Clash/Mihomo YAML 中找到 proxies 代理列表'] };
  }

  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`第 ${index + 1} 个 Clash 代理条目不是映射`);
      return;
    }
    try {
      const node = clashProxyToNode(entry as YamlMap, index, usedPorts, subscriptionId);
      if (node) nodes.push(node);
    } catch (error) {
      errors.push(`Clash 代理 #${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  if (nodes.length === 0 && errors.length === 0) {
    errors.push('Clash YAML 中未识别到受支持的代理 (ss/vmess/vless/trojan/socks5/http/hysteria2)');
  }

  return { nodes, errors };
}

// --- dispatch --------------------------------------------------------------

const URI_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function parseProxyLine(
  line: string,
  usedPorts: Set<number>,
  subscriptionId: string | undefined,
  defaultBareProtocol: 'socks' | 'http'
): ProxyNode {
  if (URI_PREFIX_PATTERN.test(line)) return parseSingleUri(line, usedPorts, subscriptionId);
  return parseBareProxyLine(line, usedPorts, subscriptionId, defaultBareProtocol);
}

function parseSingleUri(line: string, usedPorts: Set<number>, subscriptionId?: string): ProxyNode {
  const lower = line.toLowerCase();
  if (lower.startsWith('vmess://')) return parseVmessUri(line, usedPorts, subscriptionId);
  if (lower.startsWith('vless://')) return parseVlessUri(line, usedPorts, subscriptionId);
  if (lower.startsWith('trojan://')) return parseTrojanUri(line, usedPorts, subscriptionId);
  if (lower.startsWith('ss://')) return parseShadowsocksUri(line, usedPorts, subscriptionId);
  if (lower.startsWith('socks://') || lower.startsWith('socks5://') || lower.startsWith('socks5h://')) {
    return parseSocksUri(line, usedPorts, subscriptionId);
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return parseHttpProxyUri(line, usedPorts, subscriptionId);
  }
  if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) {
    return parseHysteria2Uri(line, usedPorts, subscriptionId);
  }
  throw new Error(`不支持的协议格式: ${line.slice(0, 32)}`);
}

/**
 * Parse an arbitrary proxy import payload.
 *
 * Supported: V2Ray/sing-box links & JSON, WireGuard `.conf`, Clash/Mihomo YAML
 * `proxies:` blocks, and bare `host:port[:user[:pass]]` lines (mapped to
 * `defaultBareProtocol`).
 */
export function parseProxyInput(
  rawInput: string,
  existingPorts?: Set<number>,
  subscriptionId?: string,
  defaultBareProtocol: 'socks' | 'http' = 'socks'
): ParseOutput {
  // One increasing cursor per import: every node allocation resumes where the
  // previous one stopped, turning batch allocation from O(N^2) into O(N).
  const previousCursor = activePortCursor;
  activePortCursor = { next: PORT_START };
  try {
    return parseProxyInputWithCursor(rawInput, existingPorts, subscriptionId, defaultBareProtocol);
  } finally {
    activePortCursor = previousCursor;
  }
}

function parseProxyInputWithCursor(
  rawInput: string,
  existingPorts?: Set<number>,
  subscriptionId?: string,
  defaultBareProtocol: 'socks' | 'http' = 'socks'
): ParseOutput {
  const usedPorts = new Set<number>(existingPorts || []);
  const bareProtocol: 'socks' | 'http' = defaultBareProtocol === 'http' ? 'http' : 'socks';
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { nodes: [], errors: ['输入内容为空'] };
  }

  // WireGuard `.conf` is INI-shaped, never JSON/YAML.
  if (looksLikeWireGuardConf(trimmed)) {
    return parseWireGuardConf(trimmed, usedPorts, subscriptionId);
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return parseJsonConfig(trimmed, usedPorts, subscriptionId);
    } catch (err) {
      // A YAML flow document (`[{ name: ..., type: ... }]`) also starts with '['.
      if (looksLikeClashYaml(trimmed)) {
        return parseClashYamlConfig(trimmed, usedPorts, subscriptionId);
      }
      return {
        nodes: [],
        errors: [`JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }

  if (looksLikeClashYaml(trimmed)) {
    return parseClashYamlConfig(trimmed, usedPorts, subscriptionId);
  }

  let contentToParse = trimmed;
  if (looksLikeBase64(trimmed)) {
    try {
      const decoded = decodeBase64Flexible(trimmed);
      const decodedTrimmed = decoded.trim();

      if (looksLikeWireGuardConf(decodedTrimmed)) {
        return parseWireGuardConf(decodedTrimmed, usedPorts, subscriptionId);
      }
      if (decodedTrimmed.startsWith('{') || decodedTrimmed.startsWith('[')) {
        return parseJsonConfig(decodedTrimmed, usedPorts, subscriptionId);
      }
      if (looksLikeClashYaml(decodedTrimmed)) {
        return parseClashYamlConfig(decodedTrimmed, usedPorts, subscriptionId);
      }
      if (decoded.includes('://')) contentToParse = decoded;
    } catch {
      // Fall through to line-by-line parsing
    }
  }

  const lines = contentToParse
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

  const nodes: ProxyNode[] = [];
  const errors: string[] = [];

  for (const line of lines) {
    try {
      nodes.push(parseProxyLine(line, usedPorts, subscriptionId, bareProtocol));
    } catch (err) {
      errors.push(`${line.slice(0, 40)}... -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { nodes, errors };
}
