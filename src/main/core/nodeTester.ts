import http from 'node:http';
import type { ProxyNode } from '../../shared/types';

/**
 * Proxy node health & exit IP checking.
 *
 * Probes are sent through each node's sing-box `mixed` inbound (`127.0.0.1:<localPort>`).
 */

const PROBE_URLS = [
  'http://cp.cloudflare.com/generate_204',
  'http://www.gstatic.com/generate_204',
];
const IP_API_URL =
  'http://ip-api.com/json/?fields=status,country,countryCode,city,timezone,lat,lon,query';
const IPWHO_URL = 'http://ipwho.is/';
const IPIFY_URL = 'http://api.ipify.org?format=json';
const AWS_CHECKIP_URL = 'http://checkip.amazonaws.com/';
const MAX_BODY_BYTES = 256 * 1024;
/**
 * Throughput sampling budget. A single stream over 2 MB finishes before TCP leaves slow
 * start on a fast link, so both fast and slow nodes measured "the same". Four parallel
 * streams over 8 MB total is close to how a real page load pulls data, which is what the
 * node ranking is supposed to predict.
 */
const DEFAULT_SPEED_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_SPEED_STREAMS = 4;
const MIN_SPEED_STREAM_BYTES = 256 * 1024;
const SPEED_TEST_URLS = [
  'http://speed.cloudflare.com/__down?bytes=2097152',
  'http://cachefly.cachefly.net/1mb.test',
];
const USER_AGENT = 'PrismX/1.0 (node-probe)';

export interface ProxyHttpResponse {
  statusCode: number;
  body: string;
  latencyMs: number;
}

export interface TestNodeOptions {
  timeoutMs?: number;
  exitIpTimeoutMs?: number;
  lookupExitIp?: boolean;
  signal?: AbortSignal;
}

export interface BatchTestOptions {
  concurrency?: number;
  timeoutMs?: number;
  exitIpTimeoutMs?: number;
  lookupExitIp?: boolean;
  signal?: AbortSignal;
  onProgress?: (updatedNode: ProxyNode, completed: number, total: number) => void;
}

interface IpApiResponse {
  status?: string;
  country?: string;
  countryCode?: string;
  city?: string;
  timezone?: string;
  lat?: number;
  lon?: number;
  query?: string;
}

interface IpWhoResponse {
  success?: boolean;
  ip?: string;
  country?: string;
  country_code?: string;
  city?: string;
  latitude?: number;
  longitude?: number;
  timezone?: { id?: string } | string;
}

interface IpifyResponse {
  ip?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** GET an absolute URL through the local sing-box mixed inbound (HTTP proxy form). */
export function proxyHttpGet(
  localPort: number,
  absoluteUrl: string,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: { agent?: http.Agent | false; keepAlive?: boolean }
): Promise<ProxyHttpResponse> {
  return new Promise<ProxyHttpResponse>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('测速已取消'));
      return;
    }

    let settled = false;

    const onAbort = () => {
      const err = new Error('测速已取消');
      request?.destroy(err);
      finish(() => reject(err));
    };

    const finish = (run: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      run();
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    let hostHeader = 'localhost';
    try {
      hostHeader = new URL(absoluteUrl).host;
    } catch {
      // ignore invalid URL; http.request handles error
    }

    const startedAt = Date.now();
    const request = http.request(
      {
        host: '127.0.0.1',
        port: localPort,
        method: 'GET',
        path: absoluteUrl,
        agent: options?.agent ?? false,
        timeout: timeoutMs,
        headers: {
          Host: hostHeader,
          Accept: '*/*',
          'User-Agent': USER_AGENT,
          Connection: options?.keepAlive ? 'keep-alive' : 'close',
        },
      },
      (response) => {
        const latencyMs = Date.now() - startedAt;
        const chunks: Buffer[] = [];
        let received = 0;

        response.on('data', (chunk: Buffer) => {
          if (received >= MAX_BODY_BYTES) return;
          received += chunk.length;
          chunks.push(chunk);
        });
        response.on('end', () => {
          finish(() =>
            resolve({
              statusCode: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              latencyMs,
            })
          );
        });
        response.on('error', (error) => finish(() => reject(error)));
        response.on('aborted', () => finish(() => reject(new Error('response aborted'))));
      }
    );

    request.on('error', (error) => finish(() => reject(error)));
    request.on('timeout', () => {
      request?.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });

    const timer = setTimeout(() => {
      request?.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs + 250);
    timer.unref?.();

    request.end();
  });
}

function formatLocation(country?: string, city?: string, countryCode?: string): string | undefined {
  const countryPart = (country || countryCode || '').trim();
  const cityPart = (city || '').trim();
  if (countryPart && cityPart) return `${countryPart} / ${cityPart}`;
  if (countryPart) return countryPart;
  if (cityPart) return cityPart;
  return undefined;
}

export interface ExitIpInfo {
  ip: string;
  location?: string;
  timezone?: string;
  lat?: number;
  lon?: number;
}

export async function lookupExitInfo(
  localPort: number,
  timeoutMs = 3000,
  signal?: AbortSignal,
  options?: { geoOnly?: boolean }
): Promise<ExitIpInfo | null> {
  try {
    const response = await proxyHttpGet(localPort, IP_API_URL, timeoutMs, signal);
    if (response.statusCode === 200) {
      const data = JSON.parse(response.body) as IpApiResponse;
      if (data.status === 'success' && data.query) {
        return {
          ip: data.query.trim(),
          location: formatLocation(data.country, data.city, data.countryCode),
          ...(typeof data.timezone === 'string' && data.timezone.trim()
            ? { timezone: data.timezone.trim() }
            : {}),
          ...(typeof data.lat === 'number' && Number.isFinite(data.lat) ? { lat: data.lat } : {}),
          ...(typeof data.lon === 'number' && Number.isFinite(data.lon) ? { lon: data.lon } : {}),
        };
      }
    }
  } catch {
    // fallback
  }

  try {
    const response = await proxyHttpGet(localPort, IPWHO_URL, timeoutMs, signal);
    if (response.statusCode === 200) {
      const data = JSON.parse(response.body) as IpWhoResponse;
      if (data.success !== false && data.ip) {
        const tz =
          typeof data.timezone === 'string'
            ? data.timezone.trim()
            : typeof data.timezone?.id === 'string'
              ? data.timezone.id.trim()
              : undefined;
        return {
          ip: data.ip.trim(),
          location: formatLocation(data.country, data.city, data.country_code),
          ...(tz ? { timezone: tz } : {}),
          ...(typeof data.latitude === 'number' && Number.isFinite(data.latitude)
            ? { lat: data.latitude }
            : {}),
          ...(typeof data.longitude === 'number' && Number.isFinite(data.longitude)
            ? { lon: data.longitude }
            : {}),
        };
      }
    }
  } catch {
    // fallback
  }

  if (options?.geoOnly) {
    return null;
  }

  try {
    const response = await proxyHttpGet(localPort, IPIFY_URL, timeoutMs, signal);
    if (response.statusCode === 200) {
      const data = JSON.parse(response.body) as IpifyResponse;
      if (data.ip) return { ip: data.ip.trim() };
    }
  } catch {
    // fallback
  }

  try {
    const response = await proxyHttpGet(localPort, AWS_CHECKIP_URL, timeoutMs, signal);
    if (response.statusCode === 200) {
      const ip = response.body.trim();
      if (ip && /^[0-9a-fA-F.:]+$/.test(ip)) return { ip };
    }
  } catch {
    // give up
  }

  return null;
}

export async function lookupNodeExitIp(node: ProxyNode, timeoutMs = 3500): Promise<ProxyNode> {
  if (!node || !node.localPort) return node;
  const info = await lookupExitInfo(node.localPort, timeoutMs);
  if (!info) return node;
  return {
    ...node,
    exitIp: info.ip,
    ...(info.location ? { exitLocation: info.location } : {}),
    ...(info.timezone ? { exitTimezone: info.timezone } : {}),
    ...(typeof info.lat === 'number' ? { exitLat: info.lat } : {}),
    ...(typeof info.lon === 'number' ? { exitLon: info.lon } : {}),
  };
}

export interface SpeedTestOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Parallel connections used to sample aggregate throughput (default 4). */
  streams?: number;
  signal?: AbortSignal;
  testUrl?: string;
}

/** One GET through the local mixed inbound. Never rejects: reports what flowed. */
function sampleHttpDownloadThroughProxy(
  localPort: number,
  absoluteUrl: string,
  options: {
    maxBytes: number;
    /** Absolute epoch ms after which the sample stops, keeping the bytes already received. */
    deadline: number;
    signal?: AbortSignal;
  },
): Promise<{ bytes: number; firstByteAt: number | null; endedAt: number }> {
  const { maxBytes, deadline, signal } = options;
  return new Promise((resolve) => {
    let settled = false;
    let receivedBytes = 0;
    let firstByteAt: number | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ bytes: receivedBytes, firstByteAt, endedAt: Date.now() });
    };

    const onAbort = (): void => {
      request?.destroy();
      finish();
    };

    if (signal?.aborted) {
      resolve({ bytes: 0, firstByteAt: null, endedAt: Date.now() });
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    let hostHeader = 'localhost';
    try {
      hostHeader = new URL(absoluteUrl).host;
    } catch {
      // let http.request handle the invalid URL and fail the sample
    }

    const headers: Record<string, string | number> = {
      Host: hostHeader,
      Accept: '*/*',
      'User-Agent': USER_AGENT,
      Connection: 'close',
    };

    const remainingMs = Math.max(250, deadline - Date.now());
    const request = http.request(
      {
        host: '127.0.0.1',
        port: localPort,
        method: 'GET',
        path: absoluteUrl,
        agent: false,
        timeout: remainingMs,
        headers,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 400) {
          response.resume();
          finish();
          return;
        }
        response.on('data', (chunk: Buffer) => {
          if (firstByteAt === null) firstByteAt = Date.now();
          receivedBytes += chunk.length;
          if (receivedBytes >= maxBytes) {
            request?.destroy();
            finish();
          }
        });
        response.on('end', finish);
        response.on('error', finish);
      },
    );

    request.on('error', finish);
    // A stalled-but-alive transfer still counts: keep the bytes we already received
    // instead of reporting the node as unreachable.
    request.on('timeout', () => {
      request?.destroy();
      finish();
    });
    const timer = setTimeout(() => {
      request?.destroy();
      finish();
    }, remainingMs + 100);
    timer.unref?.();

    request.end();
  });
}

/**
 * Aggregate throughput of `streams` parallel downloads, in MB/s.
 *
 * Every stream requests the same URL and is cut off after `maxBytes / streams`; sending
 * `Range` headers instead would break on mirrors that only serve a fixed number of bytes
 * (they answer 416 and the stream contributes nothing), silently collapsing the sample
 * back to a single connection. Returns `null` when no stream produced data.
 */
async function measureMultiStreamDownload(
  localPort: number,
  absoluteUrl: string,
  timeoutMs: number,
  totalBytes: number,
  streams: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const count = Math.max(1, Math.min(8, Math.floor(streams)));
  const perStreamBytes = Math.max(MIN_SPEED_STREAM_BYTES, Math.ceil(totalBytes / count));
  const deadline = Date.now() + Math.max(1000, timeoutMs);

  const samples = await Promise.all(
    Array.from({ length: count }, () =>
      sampleHttpDownloadThroughProxy(localPort, absoluteUrl, {
        maxBytes: perStreamBytes,
        deadline,
        signal,
      }),
    ),
  );

  // Only streams that actually delivered data may define the measurement
  // window. A stalled stream that contributes 0 bytes and only settles on the
  // 8s timeout must not stretch `endedAt` (and therefore cut the reported
  // throughput by roughly the stream count).
  const validSamples = samples.filter(
    (sample) => sample.bytes > 0 && sample.firstByteAt !== null,
  );
  if (validSamples.length === 0) return null;

  const bytes = validSamples.reduce((sum, sample) => sum + sample.bytes, 0);
  const firstByteAt = validSamples.reduce(
    (earliest, sample) =>
      sample.firstByteAt !== null && sample.firstByteAt < earliest ? sample.firstByteAt : earliest,
    Number.POSITIVE_INFINITY,
  );
  const endedAt = validSamples.reduce((latest, sample) => Math.max(latest, sample.endedAt), 0);
  if (bytes <= 0 || !Number.isFinite(firstByteAt) || endedAt <= firstByteAt) return null;

  const seconds = Math.max(0.05, (endedAt - firstByteAt) / 1000);
  return Number((bytes / (1024 * 1024) / seconds).toFixed(2));
}

/**
 * Multi-stream download throughput check (in MB/s, 8 MB total across 4 connections).
 * Never throws: updates `speedMbps` while preserving existing `latencyMs`.
 */
export async function measureNodeDownloadSpeed(
  node: ProxyNode,
  options: SpeedTestOptions = {}
): Promise<ProxyNode> {
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
      ? (options.timeoutMs as number)
      : 8000;
  const maxBytes =
    Number.isFinite(options.maxBytes) && (options.maxBytes ?? 0) > 0
      ? (options.maxBytes as number)
      : DEFAULT_SPEED_MAX_BYTES;
  const streams =
    Number.isFinite(options.streams) && (options.streams ?? 0) > 0
      ? Math.floor(options.streams as number)
      : DEFAULT_SPEED_STREAMS;

  if (!node || typeof node.localPort !== 'number' || !Number.isFinite(node.localPort) || node.localPort <= 0) {
    return { ...node, speedMbps: null };
  }

  const urls = options.testUrl ? [options.testUrl] : SPEED_TEST_URLS;
  for (const url of urls) {
    if (options.signal?.aborted) break;
    const speedMbps = await measureMultiStreamDownload(
      node.localPort,
      url,
      timeoutMs,
      maxBytes,
      streams,
      options.signal
    );
    if (speedMbps === null) {
      // Nothing came back from this mirror; try the next one.
      continue;
    }
    return {
      ...node,
      speedMbps,
      lastTestedAt: Date.now(),
      testError: undefined,
    };
  }

  return { ...node, speedMbps: null };
}

async function probeProxyWarmLatency(
  localPort: number,
  probeUrl: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<number> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const deadline = Date.now() + timeoutMs;
  try {
    const first = await proxyHttpGet(localPort, probeUrl, timeoutMs, signal, {
      agent,
      keepAlive: true,
    });
    if (first.statusCode >= 400) {
      throw new Error(`HTTP ${first.statusCode}`);
    }
    if (signal?.aborted) return first.latencyMs;

    // Never let the warm-up probe outlive the caller's deadline: the old
    // `Math.max(1500, ...)` floor exceeded `timeoutMs` for short probes and
    // made a slow node look healthy long after the caller gave up.
    const remaining = deadline - Date.now();
    if (remaining < 250) return first.latencyMs;
    try {
      const second = await proxyHttpGet(localPort, probeUrl, remaining, signal, {
        agent,
        keepAlive: false,
      });
      if (second.statusCode < 400) {
        return second.latencyMs;
      }
    } catch {
      // Fall back to the initial response RTT if the server closed keep-alive early.
    }
    return first.latencyMs;
  } finally {
    agent.destroy();
  }
}

const EWMA_ALPHA = 0.35;
const PROBE_WINDOW_MAX = 20;

export function updateNodeProbeTelemetry(
  node: ProxyNode,
  latencyMs: number | null
): Pick<
  ProxyNode,
  'ewmaLatencyMs' | 'probeSuccessCount' | 'probeTotalCount' | 'consecutiveFailures'
> {
  let prevTotal = Math.max(0, node.probeTotalCount ?? 0);
  let prevSuccess = Math.min(prevTotal, Math.max(0, node.probeSuccessCount ?? 0));
  if (prevTotal >= PROBE_WINDOW_MAX) {
    prevTotal = prevTotal * 0.85;
    prevSuccess = prevSuccess * 0.85;
  }

  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0) {
    const prevEwma =
      typeof node.ewmaLatencyMs === 'number' && node.ewmaLatencyMs > 0
        ? node.ewmaLatencyMs
        : typeof node.latencyMs === 'number' && node.latencyMs > 0
          ? node.latencyMs
          : null;
    const ewmaLatencyMs =
      prevEwma !== null
        ? Math.round(EWMA_ALPHA * latencyMs + (1 - EWMA_ALPHA) * prevEwma)
        : Math.round(latencyMs);
    return {
      ewmaLatencyMs,
      probeSuccessCount: Number((prevSuccess + 1).toFixed(4)),
      probeTotalCount: Number((prevTotal + 1).toFixed(4)),
      consecutiveFailures: 0,
    };
  }

  return {
    ewmaLatencyMs: node.ewmaLatencyMs,
    probeSuccessCount: Number(prevSuccess.toFixed(4)),
    probeTotalCount: Number((prevTotal + 1).toFixed(4)),
    consecutiveFailures: (node.consecutiveFailures ?? 0) + 1,
  };
}

/**
 * Probe a single node: latency first, then optional exit IP / location lookup.
 * Never throws — failures are reported through `latencyMs: null` + `testError`.
 */
export async function testProxyNode(
  node: ProxyNode,
  optionsOrTimeout: number | TestNodeOptions = 8000
): Promise<ProxyNode> {
  const opts: TestNodeOptions =
    typeof optionsOrTimeout === 'number' ? { timeoutMs: optionsOrTimeout } : optionsOrTimeout;
  const timeout = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs ?? 0) > 0 ? (opts.timeoutMs as number) : 8000;
  const exitIpTimeout = opts.exitIpTimeoutMs ?? Math.min(timeout, 3000);
  const lookupExitIp = opts.lookupExitIp !== false;
  const testedAt = Date.now();

  if (!node || typeof node.localPort !== 'number' || !Number.isFinite(node.localPort) || node.localPort <= 0) {
    return {
      ...node,
      latencyMs: null,
      lastTestedAt: testedAt,
      testError: '节点没有本地监听端口 (localPort)',
    };
  }

  let latencyMs: number | null = null;
  let lastError = '连接失败';

  for (const probeUrl of PROBE_URLS) {
    if (opts.signal?.aborted) {
      lastError = '测速已取消';
      break;
    }
    try {
      latencyMs = await probeProxyWarmLatency(node.localPort, probeUrl, timeout, opts.signal);
      break;
    } catch (error) {
      lastError = errorMessage(error);
    }
  }

  if (latencyMs === null) {
    return {
      ...node,
      ...updateNodeProbeTelemetry(node, null),
      latencyMs: null,
      lastTestedAt: testedAt,
      testError: lastError,
    };
  }

  const result: ProxyNode = {
    ...node,
    ...updateNodeProbeTelemetry(node, latencyMs),
    latencyMs,
    lastTestedAt: testedAt,
    testError: undefined,
  };

  if (lookupExitIp && !opts.signal?.aborted) {
    const exitInfo = await lookupExitInfo(node.localPort, exitIpTimeout, opts.signal);
    if (exitInfo) {
      result.exitIp = exitInfo.ip;
      if (exitInfo.location) result.exitLocation = exitInfo.location;
    }
  }

  return result;
}

/**
 * Probe many nodes in parallel with a bounded worker pool (default 8 concurrent),
 * capturing both latency and exit IP and streaming progress callbacks.
 */
export async function testProxyNodes(
  nodes: ProxyNode[],
  optionsOrConcurrency: number | BatchTestOptions = 8
): Promise<ProxyNode[]> {
  const list = Array.isArray(nodes) ? nodes : [];
  if (list.length === 0) return [];

  const opts: BatchTestOptions =
    typeof optionsOrConcurrency === 'number'
      ? { concurrency: optionsOrConcurrency }
      : optionsOrConcurrency;

  const concurrency = opts.concurrency ?? 8;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const exitIpTimeoutMs = opts.exitIpTimeoutMs ?? 2800;
  const lookupExitIp = opts.lookupExitIp ?? true;

  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, list.length));
  const results: ProxyNode[] = [...list];
  let cursor = 0;
  let completed = 0;

  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      const node = list[index];
      let updated: ProxyNode;
      try {
        updated = await testProxyNode(node, {
          timeoutMs,
          exitIpTimeoutMs,
          lookupExitIp,
          signal: opts.signal,
        });
      } catch (error) {
        updated = {
          ...node,
          latencyMs: null,
          lastTestedAt: Date.now(),
          testError: errorMessage(error),
        };
      }
      results[index] = updated;
      completed += 1;
      opts.onProgress?.(updated, completed, list.length);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
