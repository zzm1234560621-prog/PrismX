import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type {
  AgentActionLogEntry,
  AgentPageSnapshot,
  AgentServerStatus,
  AiAgentSettings,
  AiSkill,
  AiSkillStep,
  AiTaskRecord,
  AiUsageStats,
  BrowserTabState,
  ConnectedAgentInfo,
  InstalledExtension,
  ProxyNode,
  SkillRunResult,
  TabConsoleEntry,
} from '../../shared/types';

export interface AgentTabInfo extends BrowserTabState {
  windowId: number;
  active: boolean;
}

export interface AgentWindowInfo {
  windowId: number;
  focused: boolean;
  tabCount: number;
  activeTabId: string | null;
}

export interface AgentScreenshotResult {
  format: 'png' | 'jpeg';
  mimeType: string;
  base64: string;
  width: number;
  height: number;
}

export interface AgentHostAdapter {
  getWindows: () => AgentWindowInfo[];
  listTabs: (windowId?: number) => AgentTabInfo[];
  getTab: (tabId: string) => AgentTabInfo | undefined;
  getActiveTabId: () => string | null;
  createTab: (opts?: {
    url?: string;
    nodeId?: string;
    incognito?: boolean;
    windowId?: number;
  }) => Promise<BrowserTabState>;
  closeTab: (tabId: string) => Promise<boolean>;
  activateTab: (tabId: string) => Promise<boolean>;
  detachTab: (
    tabId: string,
    opts?: { x?: number; y?: number }
  ) => Promise<{ windowId: number; tab: BrowserTabState } | null>;
  setTabNode: (
    tabId: string,
    nodeId: string,
    reloadAfter?: boolean
  ) => Promise<BrowserTabState | null>;
  clearTabData: (tabId: string) => Promise<boolean>;
  navigateTab: (
    tabId: string,
    urlOrQuery: string,
    waitUntilLoad?: boolean
  ) => Promise<BrowserTabState | null>;
  goBack: (tabId: string) => Promise<boolean>;
  goForward: (tabId: string) => Promise<boolean>;
  reloadTab: (tabId: string) => Promise<boolean>;
  stopTab: (tabId: string) => Promise<boolean>;
  getSnapshot: (
    tabId: string,
    opts?: {
      maxElements?: number;
      maxTextChars?: number;
      annotate?: boolean;
      onlyVisible?: boolean;
    }
  ) => Promise<AgentPageSnapshot>;
  getText: (tabId: string, maxChars?: number) => Promise<string>;
  getScreenshot: (
    tabId: string,
    opts?: { annotate?: boolean; format?: 'png' | 'jpeg'; quality?: number }
  ) => Promise<AgentScreenshotResult>;
  getConsoleLogs: (tabId: string) => TabConsoleEntry[];
  click: (
    tabId: string,
    params: {
      ref?: string;
      selector?: string;
      text?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right';
      doubleClick?: boolean;
      highlight?: boolean;
    }
  ) => Promise<unknown>;
  type: (
    tabId: string,
    params: {
      ref?: string;
      selector?: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
      highlight?: boolean;
    }
  ) => Promise<unknown>;
  press: (tabId: string, params: { key: string; modifiers?: string[] }) => Promise<unknown>;
  select: (
    tabId: string,
    params: { ref?: string; selector?: string; value?: string; label?: string }
  ) => Promise<unknown>;
  scroll: (
    tabId: string,
    params: {
      direction?: 'up' | 'down' | 'top' | 'bottom';
      amount?: number;
      x?: number;
      y?: number;
      ref?: string;
      selector?: string;
    }
  ) => Promise<unknown>;
  wait: (
    tabId: string,
    params: {
      selector?: string;
      text?: string;
      urlIncludes?: string;
      load?: boolean;
      timeoutMs?: number;
    }
  ) => Promise<unknown>;
  eval: (tabId: string, script: string) => Promise<unknown>;
  listNodes: () => ProxyNode[];
  testNode: (nodeId: string) => Promise<ProxyNode | null>;
  listExtensions: () => InstalledExtension[];
  installExtensionZip: (zipPath: string) => Promise<InstalledExtension>;
  listSkills?: () => AiSkill[];
  saveSkill?: (skill: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }) => AiSkill;
  deleteSkill?: (skillId: string) => boolean;
  runSkill?: (
    skillId: string,
    targets: string[],
    vars?: Record<string, string>,
    clientName?: string
  ) => Promise<SkillRunResult>;
  listTasks?: () => AiTaskRecord[];
  getStats?: () => AiUsageStats;
  recordSnapshotUsage?: (rawHtmlChars: number, markdownChars: number) => void;
  recordAgentTask?: (task: Omit<AiTaskRecord, 'id'>) => AiTaskRecord;
}

export interface AgentControlServerOptions {
  userDataDir?: string;
  settings: AiAgentSettings;
  adapter: AgentHostAdapter;
  getCdpState?: () => { enabled: boolean; port: number; active: boolean };
  onActionLog?: (entry: AgentActionLogEntry) => void;
  onStatusChange?: (status: AgentServerStatus) => void;
}

class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const MAX_ACTION_LOGS = 200;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new HttpError(413, 'Request body exceeds 2MB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function parseBoolParam(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

function parseIntParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AgentControlServer {
  private readonly userDataDir?: string;
  private readonly adapter: AgentHostAdapter;
  private readonly getCdpState?: () => { enabled: boolean; port: number; active: boolean };
  private readonly onActionLog?: (entry: AgentActionLogEntry) => void;
  private readonly onStatusChange?: (status: AgentServerStatus) => void;

  private settings: AiAgentSettings;
  private server: http.Server | null = null;
  private actualPort: number;
  private paused = false;
  private lastError: string | undefined;
  private activeAgentTabId: string | null = null;
  private activeAgentAt: number | undefined;
  private logs: AgentActionLogEntry[] = [];
  private logSeq = 0;
  private connectedAgents = new Map<string, ConnectedAgentInfo>();

  constructor(options: AgentControlServerOptions) {
    this.userDataDir = options.userDataDir;
    this.settings = { ...options.settings };
    this.adapter = options.adapter;
    this.getCdpState = options.getCdpState;
    this.onActionLog = options.onActionLog;
    this.onStatusChange = options.onStatusChange;
    this.actualPort = options.settings.apiPort;
  }

  getStatus(): AgentServerStatus {
    const cdp = this.getCdpState?.() ?? {
      enabled: this.settings.cdpEnabled,
      port: this.settings.cdpPort,
      active: false,
    };
    const running = Boolean(this.server?.listening);
    const port = running ? this.actualPort : this.settings.apiPort;
    return {
      running,
      url: `http://127.0.0.1:${port}`,
      port,
      requireAuth: this.settings.requireAuth,
      paused: this.paused,
      cdpEnabled: cdp.enabled,
      cdpPort: cdp.port,
      cdpUrl: `http://127.0.0.1:${cdp.port}`,
      cdpActive: cdp.active,
      lastError: this.lastError,
      activeAgentTabId: this.activeAgentTabId,
      activeAgentAt: this.activeAgentAt,
    };
  }

  getLogs(): AgentActionLogEntry[] {
    return [...this.logs];
  }

  clearLogs(): void {
    this.logs = [];
  }

  getConnectedAgents(): ConnectedAgentInfo[] {
    return [...this.connectedAgents.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  setPaused(paused: boolean): AgentServerStatus {
    this.paused = paused;
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  async start(): Promise<AgentServerStatus> {
    if (this.server?.listening) {
      return this.getStatus();
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.settings.apiPort, '127.0.0.1');
      });

      this.server = server;
      const addr = server.address() as AddressInfo | null;
      this.actualPort = addr?.port ?? this.settings.apiPort;
      this.lastError = undefined;
      this.writeEndpointFile();
      const status = this.getStatus();
      this.onStatusChange?.(status);
      return status;
    } catch (err) {
      this.lastError = errorMessage(err);
      try {
        server.close();
      } catch { /* error path is already recorded; close failure changes nothing */ }
      this.server = null;
      const status = this.getStatus();
      this.onStatusChange?.(status);
      return status;
    }
  }

  async stop(): Promise<void> {
    this.removeEndpointFile();
    const srv = this.server;
    this.server = null;
    if (!srv) {
      this.onStatusChange?.(this.getStatus());
      return;
    }
    try {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    } catch { /* shutdown is best-effort; sockets die with the process */ }
    this.onStatusChange?.(this.getStatus());
  }

  async reconfigure(nextSettings: AiAgentSettings): Promise<AgentServerStatus> {
    const effectiveCurrentPort = this.server?.listening ? this.actualPort : this.settings.apiPort;
    const portChanged =
      nextSettings.apiPort !== 0 && nextSettings.apiPort !== effectiveCurrentPort;
    const enabledChanged = nextSettings.apiEnabled !== this.settings.apiEnabled;
    this.settings = { ...nextSettings };

    if (!nextSettings.apiEnabled) {
      await this.stop();
      return this.getStatus();
    }

    if (enabledChanged || portChanged || !this.server?.listening) {
      await this.stop();
      return await this.start();
    }

    this.writeEndpointFile();
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  private get endpointFilePath(): string | null {
    return this.userDataDir ? path.join(this.userDataDir, 'agent-endpoint.json') : null;
  }

  private writeEndpointFile(): void {
    const file = this.endpointFilePath;
    if (!file) return;
    const payload = JSON.stringify(
      {
        url: `http://127.0.0.1:${this.actualPort}`,
        port: this.actualPort,
        requireAuth: this.settings.requireAuth,
        token: this.settings.requireAuth ? this.settings.authToken : undefined,
        cdpPort: this.settings.cdpPort,
        pid: process.pid,
        updatedAt: Date.now(),
      },
      null,
      2
    );
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // The file carries the API token, so it must never be group/other
      // readable. `mode` is only honoured when a file is *created*, so a
      // leftover endpoint file from an older install keeps whatever permissions
      // it already had -- deleting it first is what actually fixes upgrades
      // (a plain chmod could fail silently, leaving the token exposed).
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o777) !== 0o600) {
        // An unusual umask or filesystem can still widen the mode. Fail closed:
        // a discovered-endpoint convenience file is not worth a readable bearer
        // token, and the UI's "Copy MCP JSON" still hands the exact config over.
        fs.rmSync(file, { force: true });
        console.warn(
          '[agent] agent-endpoint.json could not be restricted to 0600; removed it. Use "Copy MCP JSON" for the MCP configuration.'
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[agent] could not write agent-endpoint.json (${reason}); MCP clients must use the config from "Copy MCP JSON".`
      );
      try {
        fs.rmSync(file, { force: true });
      } catch { /* the file may not exist, or the directory is not writable */ }
    }
  }

  private removeEndpointFile(): void {
    const file = this.endpointFilePath;
    if (!file) return;
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch { /* stale endpoint-file cleanup is best-effort */ }
  }

  private resolveTabIdOrThrow(rawTabId: string): string {
    const decoded = decodeURIComponent(rawTabId);
    if (decoded === 'active') {
      const activeId = this.adapter.getActiveTabId();
      if (!activeId) throw new HttpError(404, 'No active tab available');
      return activeId;
    }
    const tab = this.adapter.getTab(decoded);
    if (!tab) throw new HttpError(404, `Tab not found: ${decoded}`);
    return decoded;
  }

  private checkAuth(req: http.IncomingMessage): void {
    if (!this.settings.requireAuth || !this.settings.authToken) return;
    const authHeader = req.headers['authorization'];
    const bearer =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';
    const customHeader =
      typeof req.headers['x-agent-token'] === 'string' ? req.headers['x-agent-token'].trim() : '';
    const supplied = bearer || customHeader;
    if (!supplied) {
      throw new HttpError(401, 'Missing Authorization Bearer token');
    }
    const expected = Buffer.from(this.settings.authToken, 'utf8');
    const actual = Buffer.from(supplied, 'utf8');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      throw new HttpError(401, 'Invalid Agent API token');
    }
  }

  private recordLog(entry: Omit<AgentActionLogEntry, 'id' | 'timestamp'>): void {
    this.logSeq += 1;
    const item: AgentActionLogEntry = {
      id: this.logSeq,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.logs = [item, ...this.logs].slice(0, MAX_ACTION_LOGS);
    this.onActionLog?.(item);
  }

  private trackConnectedClient(req: http.IncomingMessage): { name: string; protocol: 'mcp' | 'http' } {
    const rawName =
      (typeof req.headers['x-agent-client'] === 'string' && req.headers['x-agent-client'].trim()) ||
      (typeof req.headers['user-agent'] === 'string' && req.headers['user-agent'].split(/[\s/]+/)[0]?.trim()) ||
      'HTTP Agent';
    const rawProto =
      typeof req.headers['x-agent-protocol'] === 'string'
        ? req.headers['x-agent-protocol'].trim().toLowerCase()
        : '';
    const protocol: 'mcp' | 'http' = rawProto === 'mcp' ? 'mcp' : 'http';
    const id = `${protocol}:${rawName.toLowerCase()}`;
    const existing = this.connectedAgents.get(id);
    this.connectedAgents.set(id, {
      id,
      name: rawName.slice(0, 48),
      protocol,
      lastSeenAt: Date.now(),
      requestCount: (existing?.requestCount ?? 0) + 1,
    });
    return { name: rawName.slice(0, 48), protocol };
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const started = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    let actionLabel = `${method} ${pathname}`;
    let targetTabId: string | undefined;
    let summary = pathname;
    let recordedSteps: AiSkillStep[] = [];

    try {
      const origin = req.headers['origin'];
      if (typeof origin === 'string' && origin.trim().length > 0) {
        throw new HttpError(403, 'Cross-origin requests are forbidden');
      }

      this.checkAuth(req);
      const client = this.trackConnectedClient(req);

      const isMutating = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
      if (this.paused && isMutating && pathname !== '/api/v1/resume') {
        throw new HttpError(423, 'Agent control is paused by user');
      }

      const result = await this.dispatchRoute(
        method,
        pathname,
        parsedUrl.searchParams,
        req,
        client.name,
        (meta) => {
          if (meta.action) actionLabel = meta.action;
          if (meta.tabId) targetTabId = meta.tabId;
          if (meta.summary) summary = meta.summary;
          if (meta.steps) recordedSteps = meta.steps;
        }
      );

      if (targetTabId && isMutating) {
        this.activeAgentTabId = targetTabId;
        this.activeAgentAt = Date.now();
        this.onStatusChange?.(this.getStatus());
      }

      if (recordedSteps.length > 0 && targetTabId && this.adapter.recordAgentTask) {
        const tab = this.adapter.getTab(targetTabId);
        const nodes = this.adapter.listNodes();
        const resolved = tab ? nodes.find((n) => n.id === tab.nodeId) : undefined;
        const estimatedTokensUsed = Math.max(
          25,
          Math.ceil((summary.length + JSON.stringify(recordedSteps).length) / 4)
        );
        this.adapter.recordAgentTask({
          title: summary.slice(0, 80),
          clientName: client.name,
          tabId: targetTabId,
          url: tab?.url,
          nodeId: tab?.nodeId,
          exitIp: resolved?.exitIp,
          targets: tab ? [tab.nodeId] : undefined,
          status: 'done',
          startedAt: started,
          durationMs: Date.now() - started,
          tokensSaved: 0,
          tokensUsed: estimatedTokensUsed,
          steps: recordedSteps,
          summary,
        });
      }

      sendJson(res, 200, result);
      if (pathname !== '/api/v1/health' && pathname !== '/api/v1/logs') {
        this.recordLog({
          method,
          path: pathname,
          action: actionLabel,
          tabId: targetTabId,
          summary,
          ok: true,
          durationMs: Date.now() - started,
        });
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.statusCode : 500;
      const msg = errorMessage(err);
      sendJson(res, status, { error: msg });
      this.recordLog({
        method,
        path: pathname,
        action: actionLabel,
        tabId: targetTabId,
        summary,
        ok: false,
        durationMs: Date.now() - started,
        error: msg,
      });
    }
  }

  private async dispatchRoute(
    method: string,
    pathname: string,
    search: URLSearchParams,
    req: http.IncomingMessage,
    clientName: string,
    setMeta: (meta: { action?: string; tabId?: string; summary?: string; steps?: AiSkillStep[] }) => void
  ): Promise<unknown> {
    if (method === 'GET' && pathname === '/api/v1/health') {
      const st = this.getStatus();
      return {
        ok: true,
        status: st,
        tabCount: this.adapter.listTabs().length,
        activeTabId: this.adapter.getActiveTabId(),
      };
    }

    if (method === 'GET' && pathname === '/api/v1/capabilities') {
      return {
        apiVersion: '1.0',
        cdp: this.getStatus().cdpUrl,
        endpoints: [
          'GET /api/v1/health',
          'GET /api/v1/windows',
          'GET /api/v1/tabs',
          'POST /api/v1/tabs',
          'GET /api/v1/tabs/:tabId',
          'DELETE /api/v1/tabs/:tabId',
          'POST /api/v1/tabs/:tabId/activate',
          'POST /api/v1/tabs/:tabId/detach',
          'POST /api/v1/tabs/:tabId/route',
          'POST /api/v1/tabs/:tabId/clear-data',
          'POST /api/v1/tabs/:tabId/navigate',
          'POST /api/v1/tabs/:tabId/back',
          'POST /api/v1/tabs/:tabId/forward',
          'POST /api/v1/tabs/:tabId/reload',
          'POST /api/v1/tabs/:tabId/stop',
          'GET /api/v1/tabs/:tabId/snapshot',
          'GET /api/v1/tabs/:tabId/text',
          'GET /api/v1/tabs/:tabId/screenshot',
          'GET /api/v1/tabs/:tabId/console',
          'POST /api/v1/tabs/:tabId/click',
          'POST /api/v1/tabs/:tabId/type',
          'POST /api/v1/tabs/:tabId/press',
          'POST /api/v1/tabs/:tabId/select',
          'POST /api/v1/tabs/:tabId/scroll',
          'POST /api/v1/tabs/:tabId/wait',
          'POST /api/v1/tabs/:tabId/eval',
          'POST /api/v1/tabs/:tabId/actions',
          'GET /api/v1/nodes',
          'POST /api/v1/nodes/:nodeId/test',
          'GET /api/v1/extensions',
          'POST /api/v1/extensions/install-zip',
          'GET /api/v1/skills',
          'POST /api/v1/skills',
          'DELETE /api/v1/skills/:skillId',
          'POST /api/v1/skills/:skillId/run',
          'GET /api/v1/history',
          'GET /api/v1/agents',
          'GET /api/v1/logs',
          'POST /api/v1/pause',
          'POST /api/v1/resume',
        ],
      };
    }

    if (method === 'GET' && pathname === '/api/v1/agents') {
      return { agents: this.getConnectedAgents() };
    }

    if (method === 'GET' && pathname === '/api/v1/history') {
      return {
        tasks: this.adapter.listTasks?.() ?? [],
        stats: this.adapter.getStats?.() ?? {
          totalTasks: 0,
          totalActions: 0,
          tokensSaved: 0,
          tokensUsed: 0,
          secondsSaved: 0,
        },
      };
    }

    if (method === 'GET' && pathname === '/api/v1/skills') {
      return { skills: this.adapter.listSkills?.() ?? [] };
    }

    if (method === 'POST' && pathname === '/api/v1/skills') {
      if (!this.adapter.saveSkill) throw new HttpError(501, 'Skills not enabled');
      const body = await readJsonBody(req);
      if (typeof body.name !== 'string' || !body.name.trim()) {
        throw new HttpError(400, 'name is required');
      }
      const steps = Array.isArray(body.steps) ? (body.steps as AiSkillStep[]) : [];
      const skill = this.adapter.saveSkill({
        id: typeof body.id === 'string' ? body.id : undefined,
        name: body.name.trim(),
        description: typeof body.description === 'string' ? body.description : '',
        defaultTargets: Array.isArray(body.defaultTargets) ? body.defaultTargets.map(String) : ['direct'],
        variables: Array.isArray(body.variables)
          ? (body.variables as AiSkill['variables'])
          : undefined,
        steps,
      });
      setMeta({ action: 'save_skill', summary: `保存技能 ${skill.name}` });
      return { skill };
    }

    const skillDeleteMatch = /^\/api\/v1\/skills\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && skillDeleteMatch) {
      if (!this.adapter.deleteSkill) throw new HttpError(501, 'Skills not enabled');
      const skillId = decodeURIComponent(skillDeleteMatch[1]);
      setMeta({ action: 'delete_skill', summary: `删除技能 ${skillId}` });
      return { ok: this.adapter.deleteSkill(skillId), skillId };
    }

    const skillRunMatch = /^\/api\/v1\/skills\/([^/]+)\/run$/.exec(pathname);
    if (method === 'POST' && skillRunMatch) {
      if (!this.adapter.runSkill) throw new HttpError(501, 'Skills not enabled');
      const skillId = decodeURIComponent(skillRunMatch[1]);
      const body = await readJsonBody(req);
      const targets = Array.isArray(body.targets) ? body.targets.map(String) : ['direct'];
      const vars =
        body.vars && typeof body.vars === 'object' && !Array.isArray(body.vars)
          ? (body.vars as Record<string, string>)
          : undefined;
      setMeta({
        action: 'run_skill',
        summary: `多 IP 并发运行技能 ${skillId} (${targets.length} 路)`,
      });
      return await this.adapter.runSkill(skillId, targets, vars, clientName);
    }

    if (method === 'GET' && pathname === '/api/v1/windows') {
      return { windows: this.adapter.getWindows() };
    }

    if (method === 'GET' && pathname === '/api/v1/logs') {
      return { logs: this.getLogs() };
    }

    if (method === 'POST' && pathname === '/api/v1/pause') {
      setMeta({ action: 'pause', summary: '暂停 AI 控制' });
      return { status: this.setPaused(true) };
    }

    if (method === 'POST' && pathname === '/api/v1/resume') {
      setMeta({ action: 'resume', summary: '恢复 AI 控制' });
      return { status: this.setPaused(false) };
    }

    if (method === 'GET' && pathname === '/api/v1/tabs') {
      const windowId = parseIntParam(search.get('windowId'));
      const tabs = this.adapter.listTabs(windowId);
      return { tabs, activeTabId: this.adapter.getActiveTabId() };
    }

    if (method === 'POST' && pathname === '/api/v1/tabs') {
      const body = await readJsonBody(req);
      const tab = await this.adapter.createTab({
        url: typeof body.url === 'string' ? body.url : undefined,
        nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
        incognito: typeof body.incognito === 'boolean' ? body.incognito : undefined,
        windowId: typeof body.windowId === 'number' ? body.windowId : undefined,
      });
      setMeta({ action: 'create_tab', tabId: tab.id, summary: `新建标签页 ${tab.url}` });
      return { tab };
    }

    if (method === 'GET' && pathname === '/api/v1/nodes') {
      return { nodes: this.adapter.listNodes() };
    }

    const nodeTestMatch = /^\/api\/v1\/nodes\/([^/]+)\/test$/.exec(pathname);
    if (method === 'POST' && nodeTestMatch) {
      const nodeId = decodeURIComponent(nodeTestMatch[1]);
      setMeta({ action: 'test_node', summary: `测速节点 ${nodeId}` });
      const node = await this.adapter.testNode(nodeId);
      if (!node) throw new HttpError(404, `Node not found: ${nodeId}`);
      return { node };
    }

    if (method === 'GET' && pathname === '/api/v1/extensions') {
      return { extensions: this.adapter.listExtensions() };
    }

    if (method === 'POST' && pathname === '/api/v1/extensions/install-zip') {
      const body = await readJsonBody(req);
      if (typeof body.zipPath !== 'string' || !body.zipPath.trim()) {
        throw new HttpError(400, 'zipPath is required');
      }
      setMeta({ action: 'install_extension', summary: `安装扩展 ${body.zipPath}` });
      const extension = await this.adapter.installExtensionZip(body.zipPath.trim());
      return { extension };
    }

    const tabMatch = /^\/api\/v1\/tabs\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
    if (!tabMatch) {
      throw new HttpError(404, `Unknown endpoint: ${method} ${pathname}`);
    }

    const tabId = this.resolveTabIdOrThrow(tabMatch[1]);
    const sub = tabMatch[2] ?? '';

    if (!sub) {
      if (method === 'GET') {
        return { tab: this.adapter.getTab(tabId) };
      }
      if (method === 'DELETE') {
        setMeta({ action: 'close_tab', tabId, summary: `关闭标签页 ${tabId}` });
        const closed = await this.adapter.closeTab(tabId);
        return { ok: closed, tabId };
      }
      throw new HttpError(405, `Method ${method} not allowed`);
    }

    if (method === 'GET') {
      switch (sub) {
        case 'snapshot': {
          setMeta({ action: 'snapshot', tabId, summary: '读取页面结构化快照' });
          const snapshot = await this.adapter.getSnapshot(tabId, {
            maxElements: parseIntParam(search.get('maxElements')),
            maxTextChars: parseIntParam(search.get('maxTextChars')),
            annotate: parseBoolParam(search.get('annotate')),
            onlyVisible: parseBoolParam(search.get('onlyVisible')),
          });
          this.adapter.recordSnapshotUsage?.(
            snapshot.rawHtmlChars ?? snapshot.markdown.length * 4,
            snapshot.markdown.length
          );
          return { snapshot };
        }
        case 'text': {
          setMeta({ action: 'text', tabId, summary: '读取页面正文文本' });
          const text = await this.adapter.getText(tabId, parseIntParam(search.get('maxChars')));
          return { tabId, text };
        }
        case 'screenshot': {
          setMeta({ action: 'screenshot', tabId, summary: '截取当前标签页画面' });
          const fmt = search.get('format') === 'jpeg' ? 'jpeg' : 'png';
          const shot = await this.adapter.getScreenshot(tabId, {
            annotate: parseBoolParam(search.get('annotate')),
            format: fmt,
            quality: parseIntParam(search.get('quality')),
          });
          return { tabId, ...shot };
        }
        case 'console': {
          setMeta({ action: 'console', tabId, summary: '读取页面控制台日志' });
          return { tabId, logs: this.adapter.getConsoleLogs(tabId) };
        }
        default:
          throw new HttpError(404, `Unknown GET tab route: ${sub}`);
      }
    }

    if (method === 'POST') {
      const body = await readJsonBody(req);
      switch (sub) {
        case 'activate': {
          setMeta({ action: 'activate', tabId, summary: `切换激活标签页 ${tabId}` });
          await this.adapter.activateTab(tabId);
          return { ok: true, tabId };
        }
        case 'detach': {
          setMeta({ action: 'detach', tabId, summary: `弹出标签页到新窗口` });
          const detached = await this.adapter.detachTab(tabId, {
            x: typeof body.x === 'number' ? body.x : undefined,
            y: typeof body.y === 'number' ? body.y : undefined,
          });
          if (!detached) throw new HttpError(400, 'Unable to detach tab');
          return detached;
        }
        case 'route': {
          if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
            throw new HttpError(400, 'nodeId is required');
          }
          setMeta({ action: 'route', tabId, summary: `切换代理出口 -> ${body.nodeId}` });
          const tab = await this.adapter.setTabNode(
            tabId,
            body.nodeId.trim(),
            typeof body.reloadAfter === 'boolean' ? body.reloadAfter : false
          );
          return { ok: true, tab };
        }
        case 'clear-data': {
          setMeta({ action: 'clear_data', tabId, summary: '清空标签页 Cookie 与存储' });
          await this.adapter.clearTabData(tabId);
          return { ok: true, tabId };
        }
        case 'navigate': {
          if (typeof body.url !== 'string' || !body.url.trim()) {
            throw new HttpError(400, 'url is required');
          }
          setMeta({
            action: 'navigate',
            tabId,
            summary: `导航到 ${body.url.trim()}`,
            steps: [{ type: 'navigate', url: body.url.trim() }],
          });
          const tab = await this.adapter.navigateTab(
            tabId,
            body.url.trim(),
            Boolean(body.waitUntilLoad)
          );
          return { ok: true, tab };
        }
        case 'back':
          setMeta({ action: 'back', tabId, summary: '后退' });
          await this.adapter.goBack(tabId);
          return { ok: true, tabId };
        case 'forward':
          setMeta({ action: 'forward', tabId, summary: '前进' });
          await this.adapter.goForward(tabId);
          return { ok: true, tabId };
        case 'reload':
          setMeta({ action: 'reload', tabId, summary: '刷新页面' });
          await this.adapter.reloadTab(tabId);
          return { ok: true, tabId };
        case 'stop':
          setMeta({ action: 'stop', tabId, summary: '停止加载' });
          await this.adapter.stopTab(tabId);
          return { ok: true, tabId };
        case 'click':
          setMeta({
            action: 'click',
            tabId,
            summary: `点击 ${String(body.ref ?? body.selector ?? body.text ?? `${body.x},${body.y}`)}`,
            steps: [
              {
                type: 'click',
                ref: typeof body.ref === 'string' ? body.ref : undefined,
                selector: typeof body.selector === 'string' ? body.selector : undefined,
                text: typeof body.text === 'string' ? body.text : undefined,
              },
            ],
          });
          return await this.adapter.click(tabId, {
            ref: typeof body.ref === 'string' ? body.ref : undefined,
            selector: typeof body.selector === 'string' ? body.selector : undefined,
            text: typeof body.text === 'string' ? body.text : undefined,
            x: typeof body.x === 'number' ? body.x : undefined,
            y: typeof body.y === 'number' ? body.y : undefined,
            button: body.button === 'right' ? 'right' : 'left',
            doubleClick: Boolean(body.doubleClick),
            highlight: this.settings.highlightActions,
          });
        case 'type':
          if (typeof body.text !== 'string') throw new HttpError(400, 'text is required');
          setMeta({
            action: 'type',
            tabId,
            summary: `输入文本 (${body.text.length} 字符) -> ${String(body.ref ?? body.selector ?? 'activeElement')}`,
            steps: [
              {
                type: 'type',
                ref: typeof body.ref === 'string' ? body.ref : undefined,
                selector: typeof body.selector === 'string' ? body.selector : undefined,
                text: body.text,
              },
            ],
          });
          return await this.adapter.type(tabId, {
            ref: typeof body.ref === 'string' ? body.ref : undefined,
            selector: typeof body.selector === 'string' ? body.selector : undefined,
            text: body.text,
            clear: Boolean(body.clear),
            submit: Boolean(body.submit),
            highlight: this.settings.highlightActions,
          });
        case 'press':
          if (typeof body.key !== 'string' || !body.key) throw new HttpError(400, 'key is required');
          setMeta({ action: 'press', tabId, summary: `按键 ${body.key}` });
          return await this.adapter.press(tabId, {
            key: body.key,
            modifiers: Array.isArray(body.modifiers) ? body.modifiers.map(String) : undefined,
          });
        case 'select':
          setMeta({
            action: 'select',
            tabId,
            summary: `下拉选择 ${String(body.value ?? body.label ?? '')}`,
          });
          return await this.adapter.select(tabId, {
            ref: typeof body.ref === 'string' ? body.ref : undefined,
            selector: typeof body.selector === 'string' ? body.selector : undefined,
            value: typeof body.value === 'string' ? body.value : undefined,
            label: typeof body.label === 'string' ? body.label : undefined,
          });
        case 'scroll':
          setMeta({
            action: 'scroll',
            tabId,
            summary: `滚动 ${String(body.direction ?? 'down')}`,
          });
          return await this.adapter.scroll(tabId, {
            direction:
              body.direction === 'up' ||
              body.direction === 'down' ||
              body.direction === 'top' ||
              body.direction === 'bottom'
                ? body.direction
                : undefined,
            amount: typeof body.amount === 'number' ? body.amount : undefined,
            x: typeof body.x === 'number' ? body.x : undefined,
            y: typeof body.y === 'number' ? body.y : undefined,
            ref: typeof body.ref === 'string' ? body.ref : undefined,
            selector: typeof body.selector === 'string' ? body.selector : undefined,
          });
        case 'wait':
          setMeta({ action: 'wait', tabId, summary: '等待页面条件满足' });
          return await this.adapter.wait(tabId, {
            selector: typeof body.selector === 'string' ? body.selector : undefined,
            text: typeof body.text === 'string' ? body.text : undefined,
            urlIncludes: typeof body.urlIncludes === 'string' ? body.urlIncludes : undefined,
            load: Boolean(body.load),
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
          });
        case 'eval':
          if (typeof body.script !== 'string') throw new HttpError(400, 'script is required');
          setMeta({ action: 'eval', tabId, summary: `执行 JS (${body.script.length} 字符)` });
          return { ok: true, result: await this.adapter.eval(tabId, body.script) };
        case 'actions': {
          const steps = Array.isArray(body.actions) ? body.actions : [];
          if (steps.length === 0) throw new HttpError(400, 'actions array is required');
          setMeta({
            action: 'actions',
            tabId,
            summary: `批量执行 ${steps.length} 步操作`,
            steps: steps as AiSkillStep[],
          });
          const results: Array<{ index: number; type: string; ok: boolean; result?: unknown }> = [];
          for (let i = 0; i < steps.length; i += 1) {
            const step = steps[i] as Record<string, unknown>;
            const kind = typeof step?.type === 'string' ? step.type : '';
            let out: unknown;
            if (kind === 'navigate' && typeof step.url === 'string') {
              out = await this.adapter.navigateTab(tabId, step.url, Boolean(step.waitUntilLoad));
            } else if (kind === 'click') {
              out = await this.adapter.click(tabId, {
                ref: typeof step.ref === 'string' ? step.ref : undefined,
                selector: typeof step.selector === 'string' ? step.selector : undefined,
                text: typeof step.text === 'string' ? step.text : undefined,
                x: typeof step.x === 'number' ? step.x : undefined,
                y: typeof step.y === 'number' ? step.y : undefined,
                highlight: this.settings.highlightActions,
              });
            } else if (kind === 'type' && typeof step.text === 'string') {
              out = await this.adapter.type(tabId, {
                ref: typeof step.ref === 'string' ? step.ref : undefined,
                selector: typeof step.selector === 'string' ? step.selector : undefined,
                text: step.text,
                clear: Boolean(step.clear),
                submit: Boolean(step.submit),
                highlight: this.settings.highlightActions,
              });
            } else if (kind === 'press' && typeof step.key === 'string') {
              out = await this.adapter.press(tabId, {
                key: step.key,
                modifiers: Array.isArray(step.modifiers) ? step.modifiers.map(String) : undefined,
              });
            } else if (kind === 'select') {
              out = await this.adapter.select(tabId, {
                ref: typeof step.ref === 'string' ? step.ref : undefined,
                selector: typeof step.selector === 'string' ? step.selector : undefined,
                value: typeof step.value === 'string' ? step.value : undefined,
                label: typeof step.label === 'string' ? step.label : undefined,
              });
            } else if (kind === 'scroll') {
              out = await this.adapter.scroll(tabId, {
                direction:
                  step.direction === 'up' ||
                  step.direction === 'down' ||
                  step.direction === 'top' ||
                  step.direction === 'bottom'
                    ? step.direction
                    : undefined,
                amount: typeof step.amount === 'number' ? step.amount : undefined,
              });
            } else if (kind === 'wait') {
              out = await this.adapter.wait(tabId, {
                selector: typeof step.selector === 'string' ? step.selector : undefined,
                text: typeof step.text === 'string' ? step.text : undefined,
                urlIncludes: typeof step.urlIncludes === 'string' ? step.urlIncludes : undefined,
                load: Boolean(step.load),
                timeoutMs: typeof step.timeoutMs === 'number' ? step.timeoutMs : undefined,
              });
            } else if (kind === 'sleep') {
              const ms = Math.max(0, Math.min(10000, Number(step.ms) || 300));
              await delay(ms);
              out = { sleptMs: ms };
            } else {
              throw new HttpError(400, `Unsupported action step at index ${i}: ${kind}`);
            }
            results.push({ index: i, type: kind, ok: true, result: out });
          }
          const response: Record<string, unknown> = { ok: true, results };
          if (body.snapshotAfter) {
            response.snapshot = await this.adapter.getSnapshot(tabId, { onlyVisible: false });
          }
          return response;
        }
        default:
          throw new HttpError(404, `Unknown POST tab route: ${sub}`);
      }
    }

    throw new HttpError(405, `Method ${method} not allowed`);
  }
}
