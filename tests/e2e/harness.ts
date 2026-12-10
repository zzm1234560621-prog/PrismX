/**
 * Shared PrismX E2E harness.
 *
 * Why this file exists instead of using Playwright's normal page fixture:
 *
 * 1. PrismX tabs are Electron `WebContentsView`s owned by `TabManager`, not
 *    `BrowserWindow`s. `_electron.launch()` + `firstWindow()` only ever exposes
 *    the React shell window (`dist/renderer/index.html`); it cannot see a tab.
 *    The app already exposes Chromium CDP on `127.0.0.1:<ai.cdpPort>`, and on
 *    Electron 35 every `WebContentsView` shows up there as a real `Page`, so
 *    `chromium.connectOverCDP()` is the supported way to inspect tabs.
 *
 * 2. The `--smoke-test` flag cannot be reused as an E2E launch mode. In
 *    `src/main/index.ts` it (a) calls `runSmokeTest()` and then `app.exit()`
 *    after the self-test, and (b) skips the `remote-debugging-port` switch
 *    entirely (that appendSwitch is guarded by `!isSmokeTest`), so CDP is
 *    never enabled. Verified here: a `--smoke-test` run stayed alive for
 *    >150s without printing `SMOKE_TEST_OK`/`SMOKE_TEST_FAILED` and was
 *    killed. It also writes Chromium cache/partition data into the real
 *    `%APPDATA%\prismx` profile because `runSmokeTest()` never redirects
 *    `app.getPath('userData')` (it only passes a temp dir to
 *    StateStore/SingboxManager), which collides with an already-running
 *    installed PrismX.
 *    Instead we launch the normal app with an isolated `--user-data-dir`
 *    (`app.getPath('userData')` follows that switch, verified with
 *    `electronApp.evaluate`), which also avoids the single-instance lock and
 *    the real user's `%APPDATA%\prismx` settings.
 *
 * 3. The machine may already run an installed PrismX on the default ports
 *    (9222 / 19222). We therefore seed a fresh `state.json` inside the temp
 *    profile with free CDP/API ports and a known Bearer token, and read the
 *    resulting `agent-endpoint.json` back. That also proves the app's own boot
 *    settings path works.
 *
 * 4. Electron in this environment refuses to start its Chromium sandbox
 *    (`EXCEPTION_BREAKPOINT` inside `IsSandboxedProcess`) unless `--no-sandbox`
 *    is passed; `--no-sandbox` is therefore part of the launch args. The
 *    parent environment also exports `ELECTRON_RUN_AS_NODE=1` (the DSH host is
 *    an Electron app), which would make `electron.exe` behave like plain Node
 *    and crash on `require('electron').app`; the child env is scrubbed below.
 */
import { _electron as electron, chromium } from '@playwright/test';
import type { Browser, ElectronApplication, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface PrismXProfile {
  /** Temp root that holds the Chromium profile; removed during teardown. */
  dir: string;
  userDataDir: string;
  cdpPort: number;
  apiPort: number;
  token: string;
}

export interface AgentEndpoint {
  url: string;
  port: number;
  token: string;
}

export interface TabState {
  id: string;
  url: string;
  title: string;
  isLoading: boolean;
  nodeId: string;
  partition: string;
  incognito?: boolean;
  windowId?: number;
  active?: boolean;
}

export interface TabsPayload {
  tabs: TabState[];
  activeTabId: string | null;
}

export interface TabPayload {
  tab: TabState;
}

export interface NavigatePayload extends TabPayload {
  ok: boolean;
}

export interface ClosePayload {
  ok: boolean;
  tabId: string;
}

export interface HealthPayload {
  ok: boolean;
  tabCount: number;
  activeTabId: string | null;
  status: {
    running: boolean;
    url: string;
    cdpEnabled: boolean;
    cdpPort: number;
    cdpActive: boolean;
  };
}

export interface PrismXSession {
  app: ElectronApplication;
  browser: Browser;
  api: AgentApi;
  profile: PrismXProfile;
}

export interface LocalSite {
  url: string;
  /** Request paths received by the server, e.g. `/`. */
  requests: string[];
  close: () => Promise<void>;
}

const delay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate a free 127.0.0.1 port'));
        return;
      }
      const port = (address as AddressInfo).port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  // The host process that runs these tests can itself be Electron-based.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_OPTIONS;
  return env;
}

export interface CreateProfileOptions {
  /**
   * Seed `browserSettings.ultimateStealthMode`. With it on, every tab resolves a
   * fingerprint profile and gets `buildFingerprintInjectionScript()` instead of
   * the lightweight Chrome baseline -- i.e. the "伪装 / Ultimate Stealth" path
   * the product actually sells, as opposed to the default-browsing path.
   */
  ultimateStealth?: boolean;
}

/** Creates an isolated profile whose boot AI settings use free ports + a known token. */
export async function createProfile(options: CreateProfileOptions = {}): Promise<PrismXProfile> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-e2e-'));
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });

  const cdpPort = await getFreePort();
  let apiPort = await getFreePort();
  // The OS may hand back the same ephemeral port for both probes.
  while (apiPort === cdpPort) {
    apiPort = await getFreePort();
  }
  const token = `e2e-${crypto.randomUUID()}`;

  // `readBootAiSettings()` in src/main/index.ts reads this before Chromium/CDP
  // and before the agent server starts, so both listen on our chosen ports.
  fs.writeFileSync(
    path.join(userDataDir, 'state.json'),
    JSON.stringify(
      {
        aiSettings: {
          apiEnabled: true,
          apiPort,
          requireAuth: true,
          authToken: token,
          cdpEnabled: true,
          cdpPort,
          highlightActions: true,
        },
        ...(options.ultimateStealth ? { browserSettings: { ultimateStealthMode: true } } : {}),
      },
      null,
      2
    ),
    'utf8'
  );

  return { dir, userDataDir, cdpPort, apiPort, token };
}

async function probeAgentHealth(port: number, token: string): Promise<number> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.status;
  } catch (err) {
    void err;
    return 0;
  }
}

async function probeCdpVersion(port: number): Promise<number> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.status;
  } catch (err) {
    void err;
    return 0;
  }
}

export async function waitForEndpoint(
  profile: PrismXProfile,
  timeoutMs = 60_000
): Promise<AgentEndpoint> {
  const endpointPath = path.join(profile.userDataDir, 'agent-endpoint.json');
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'agent-endpoint.json was never written';
  while (Date.now() < deadline) {
    if (fs.existsSync(endpointPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(endpointPath, 'utf8')) as Partial<AgentEndpoint>;
        if (typeof parsed.port === 'number' && typeof parsed.token === 'string') {
          const status = await probeAgentHealth(parsed.port, parsed.token);
          if (status === 200) {
            return {
              url: `http://127.0.0.1:${parsed.port}`,
              port: parsed.port,
              token: parsed.token,
            };
          }
          lastReason = `GET /api/v1/health returned ${status}`;
        } else {
          lastReason = 'agent-endpoint.json lacks port/token';
        }
      } catch (err) {
        lastReason = `agent-endpoint.json unreadable: ${String(err)}`;
      }
    }
    await delay(250);
  }
  throw new Error(`PrismX agent API not ready after ${timeoutMs}ms (${endpointPath}): ${lastReason}`);
}

export async function waitForCdp(port: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    lastStatus = await probeCdpVersion(port);
    if (lastStatus === 200) return;
    await delay(200);
  }
  throw new Error(
    `CDP endpoint http://127.0.0.1:${port}/json/version never returned 200 (last: ${lastStatus})`
  );
}

/**
 * Boots PrismX against a temp profile, waits for the agent API and CDP, then
 * attaches Playwright over CDP so real tab pages can be inspected.
 */
export async function launchPrismX(options: CreateProfileOptions = {}): Promise<PrismXSession> {
  const profile = await createProfile(options);
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;

  try {
    app = await electron.launch({
      // `--no-sandbox` is required in this environment: without it Electron
      // aborts at startup (EXCEPTION_BREAKPOINT in IsSandboxedProcess).
      args: ['.', '--no-sandbox', `--user-data-dir=${profile.userDataDir}`],
      cwd: process.cwd(),
      env: buildChildEnv(),
      timeout: 90_000,
    });

    const endpoint = await waitForEndpoint(profile);
    await waitForCdp(profile.cdpPort);

    const api = new AgentApi(endpoint);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${profile.cdpPort}`, {
      timeout: 30_000,
    });

    return { app, browser, api, profile };
  } catch (err) {
    if (browser) {
      try {
        await browser.close();
      } catch (closeErr) {
        console.warn('[e2e] cleanup after failed launch: browser.close failed:', String(closeErr));
      }
    }
    if (app) {
      await closeElectronApp(app);
    }
    removeProfile(profile.dir);
    throw err;
  }
}

function removeProfile(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.warn(`[e2e] could not remove temp profile ${dir}: ${String(err)}`);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function closeElectronApp(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  const pid = typeof proc.pid === 'number' ? proc.pid : null;

  try {
    // ElectronApplication.close() asks the main process to quit; PrismX's
    // before-quit handler then tears down sing-box/tabs before app.exit(0).
    await withTimeout(app.close(), 20_000);
  } catch (err) {
    console.warn('[e2e] electronApp.close() failed:', String(err));
  }

  if (pid !== null && proc.exitCode === null) {
    if (process.platform === 'win32') {
      try {
        // Windows: kill the whole process tree so GPU/utility processes and any
        // sing-box.exe child cannot survive the test run.
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      } catch (err) {
        // Already gone: taskkill exits non-zero when the PID no longer exists.
        void err;
      }
    } else {
      try {
        proc.kill('SIGKILL');
      } catch (err) {
        // Already gone.
        void err;
      }
    }
  }

  // Let Windows release the profile file handles before rmSync.
  await delay(250);
}

/** Closes CDP, quits Electron (force-killing the tree if needed) and removes the profile. */
export async function closePrismX(session: PrismXSession | null | undefined): Promise<void> {
  if (!session) return;
  const { app, browser, profile } = session;

  if (browser) {
    try {
      await withTimeout(browser.close(), 10_000);
    } catch (err) {
      console.warn('[e2e] browser.close() failed:', String(err));
    }
  }

  await closeElectronApp(app);
  removeProfile(profile.dir);
}

/**
 * Polls the CDP page list until a page URL matches. Tab pages appear in the
 * default browser context, alongside the React shell (`file://.../index.html`).
 *
 * `cdpPort` is optional but should be passed. Chromium can hold a tab target
 * that the Playwright connection created by `connectOverCDP()` never surfaced
 * (the target appears in `/json/list` while `browser.contexts()` stays unaware
 * of it -- observed on the macOS Intel CI runner, where the tab was created
 * right as the CDP handshake finished). When that happens a second connection
 * enumerates the targets again and sees the page. The reconnection is attempted
 * after a short grace period, not only at the end of the timeout, so the
 * affected runner pays ~4s instead of the full 30s.
 *
 * The fresh connection is deliberately kept open when a page is found: closing
 * it detaches every page it owns ("Target page, context or browser has been
 * closed"), which is a bug this fallback had in its first version.
 */
export async function findPage(
  browser: Browser,
  match: (url: string) => boolean,
  timeoutMs = 30_000,
  options: { cdpPort?: number; reconnectAfterMs?: number } = {}
): Promise<Page> {
  const cdpPort = options.cdpPort;
  const reconnectAfterMs = options.reconnectAfterMs ?? 4_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const seen = new Set<string>();
  let fresh: Browser | null = null;
  let lastProbeAt = startedAt;

  while (Date.now() < deadline) {
    const hit = findInBrowser(browser, match, seen) ?? (fresh ? findInBrowser(fresh, match, seen) : null);
    if (hit) return hit;

    if (cdpPort && !fresh && Date.now() - startedAt >= reconnectAfterMs && Date.now() - lastProbeAt >= reconnectAfterMs) {
      lastProbeAt = Date.now();
      const targetUrls = await listCdpTargetUrls(cdpPort);
      if (targetUrls.some((url) => match(url))) {
        // The page exists in Chromium; this connection just never learned about
        // it. Enumerate again over a fresh connection and keep it alive.
        fresh = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 15_000 });
        const hitAfterReconnect = findInBrowser(fresh, match, seen);
        if (hitAfterReconnect) return hitAfterReconnect;
      }
    }
    await delay(250);
  }

  if (fresh) await fresh.close().catch(() => {});
  const seenList = [...seen].map((url) => url.slice(0, 120)).join(' | ') || '(none)';
  const targetList = cdpPort
    ? (await listCdpTargetUrls(cdpPort)).map((url) => url.slice(0, 120)).join(' | ') || '(none)'
    : '(not queried)';
  throw new Error(
    `No CDP page matched after ${timeoutMs}ms. Pages seen: ${seenList}. Raw CDP targets: ${targetList}`
  );
}

function findInBrowser(
  browser: Browser,
  match: (url: string) => boolean,
  seen: Set<string>
): Page | null {
  try {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        const url = page.url();
        seen.add(url);
        if (match(url)) return page;
      }
    }
  } catch (err) {
    // A connection can die mid-scan (app teardown, crashed renderer). Treat it
    // as "nothing found yet" and let the next poll decide.
    void err;
  }
  return null;
}

interface CdpJsonTarget {
  type?: string;
  url?: string;
  title?: string;
}

async function listCdpTargetUrls(port: number): Promise<string[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return [];
    const parsed = (await res.json()) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as CdpJsonTarget[])
      .map((target) => (typeof target.url === 'string' ? target.url : ''))
      .filter(Boolean);
  } catch (err) {
    void err;
    return [];
  }
}

export class AgentApi {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(endpoint: AgentEndpoint) {
    this.baseUrl = endpoint.url;
    this.token = endpoint.token;
  }

  private async request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    allowedStatuses: number[] = []
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'X-Agent-Client': 'playwright-e2e',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok && !allowedStatuses.includes(res.status)) {
      throw new Error(`${method} ${pathname} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  async health(): Promise<HealthPayload> {
    return await this.request<HealthPayload>('GET', '/api/v1/health');
  }

  async listTabs(): Promise<TabsPayload> {
    return await this.request<TabsPayload>('GET', '/api/v1/tabs');
  }

  async createTab(options: { url?: string; nodeId?: string; incognito?: boolean } = {}): Promise<TabPayload> {
    return await this.request<TabPayload>('POST', '/api/v1/tabs', options);
  }

  async getTab(tabId: string): Promise<TabPayload> {
    return await this.request<TabPayload>('GET', `/api/v1/tabs/${encodeURIComponent(tabId)}`);
  }

  async getTabStatus(tabId: string): Promise<{ status: number; body: string }> {
    const res = await fetch(`${this.baseUrl}/api/v1/tabs/${encodeURIComponent(tabId)}`, {
      headers: { Authorization: `Bearer ${this.token}`, 'X-Agent-Client': 'playwright-e2e' },
    });
    return { status: res.status, body: await res.text() };
  }

  async closeTab(tabId: string): Promise<ClosePayload> {
    return await this.request<ClosePayload>('DELETE', `/api/v1/tabs/${encodeURIComponent(tabId)}`);
  }

  async navigate(tabId: string, url: string, waitUntilLoad = true): Promise<NavigatePayload> {
    return await this.request<NavigatePayload>(
      'POST',
      `/api/v1/tabs/${encodeURIComponent(tabId)}/navigate`,
      { url, waitUntilLoad }
    );
  }
}

/**
 * Starts a loopback-only HTTP site so tests never depend on the public
 * internet. Each request is recorded so a test can prove the tab really hit
 * the network instead of faking a title in the DOM.
 */
export async function startLocalSite(title = 'PrismX E2E OK'): Promise<LocalSite> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
        `<body><h1 id="e2e-ok">${title}</h1></body></html>`
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('local E2E server did not bind to a 127.0.0.1 port');
  }
  const port = (address as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
