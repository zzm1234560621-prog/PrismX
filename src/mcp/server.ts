/**
 * PrismX (棱镜工作台) MCP server.
 *
 * A dependency-free Node.js stdio JSON-RPC 2.0 server that exposes the
 * PrismX agent HTTP API (`/api/v1/...`) as MCP tools.
 *
 * The request handler is exported separately from the stdio loop so it can be
 * unit-tested without spawning a child process.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

// `require`/`module` only exist when this file runs as CommonJS (the bundled
// dist/mcp/server.cjs entrypoint). Declaring them keeps TypeScript happy under
// the repo's ESNext module setting while remaining a no-op at runtime.
declare const require: NodeRequire | undefined;
declare const module: NodeModule | undefined;

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_NAME = 'prismx-mcp';
export const MCP_SERVER_VERSION = '1.0.0';
export const DEFAULT_API_URL = 'http://127.0.0.1:19222';

/** Default per-request budget for the agent HTTP API. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** browser_run_skill fans out across targets and routinely outlives a normal request. */
const DEFAULT_SKILL_RUN_TIMEOUT_MS = 120_000;
/** Upper bound on concurrently dispatched stdio JSON-RPC requests. */
const DEFAULT_STDIO_CONCURRENCY = 16;

type JsonObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorResult(message: string): JsonObject {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function textResult(value: unknown): JsonObject {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (value === undefined) {
    text = 'OK';
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  return { content: [{ type: 'text', text }] };
}

// ---------------------------------------------------------------------------
// Tool catalog
// ---------------------------------------------------------------------------

const TAB_ID_DESCRIPTION =
  'Tab id from browser_list_tabs, or "active" (the default) for the currently active tab.';

function property(type: string, description: string, extra?: JsonObject): JsonObject {
  return { type, description, ...(extra ?? {}) };
}

const tabIdProperty = (required = false): JsonObject =>
  property('string', required ? 'Target tab id.' : TAB_ID_DESCRIPTION);

function objectSchema(properties: JsonObject, required?: string[]): JsonObject {
  const schema: JsonObject = {
    type: 'object',
    properties,
    additionalProperties: false,
  };
  if (required && required.length > 0) schema['required'] = required;
  return schema;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'browser_health',
    description:
      'Check that the PrismX agent API is reachable and return its status, version, CDP state, paused flag and tab count.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'browser_list_tabs',
    description:
      'List every open browser tab with its id, title, URL, proxy route/node, active flag and window id.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'browser_create_tab',
    description:
      'Open a new browser tab, optionally navigating to a URL, routing it through a proxy node and/or using an incognito partition.',
    inputSchema: objectSchema({
      url: property('string', 'Optional URL to open immediately (URLs without a scheme are treated as search queries).'),
      nodeId: property('string', 'Optional proxy node id, country id ("country:US") or "direct" for the new tab.'),
      incognito: property('boolean', 'Open the tab in an incognito (temporary, non-persisted) session.'),
    }),
  },
  {
    name: 'browser_close_tab',
    description: 'Close a browser tab by id.',
    inputSchema: objectSchema({ tabId: tabIdProperty(true) }, ['tabId']),
  },
  {
    name: 'browser_activate_tab',
    description: 'Activate (bring to the foreground and focus) a browser tab by id.',
    inputSchema: objectSchema({ tabId: tabIdProperty(true) }, ['tabId']),
  },
  {
    name: 'browser_detach_tab',
    description: 'Detach a browser tab into its own window, optionally at the given screen coordinates.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(true),
      x: property('number', 'Optional screen X coordinate for the new window.'),
      y: property('number', 'Optional screen Y coordinate for the new window.'),
    }, ['tabId']),
  },
  {
    name: 'browser_navigate',
    description:
      'Navigate a tab to a URL (or search query) and optionally wait for the page load to finish before returning.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      url: property('string', 'URL or search query to navigate to.'),
      waitUntilLoad: property('boolean', 'Wait for the page load to finish before returning.'),
    }, ['url']),
  },
  {
    name: 'browser_snapshot',
    description:
      'Capture an LLM-friendly snapshot of the page: compact markdown with interactive element refs, plus a JSON summary containing the URL, title, viewport and element metadata.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      maxElements: property('integer', 'Maximum number of interactive elements to capture (API default 120).', {
        minimum: 1,
      }),
      maxTextChars: property('integer', 'Maximum number of readable text characters to include (API default 12000).', {
        minimum: 0,
      }),
      annotate: property('boolean', 'Draw Set-of-Marks [eN] badges over interactive elements before capturing.'),
      onlyVisible: property('boolean', 'Only include elements currently inside the viewport.'),
    }),
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a screenshot of the tab. Returns an MCP image content block (base64) plus a metadata text block.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      annotate: property('boolean', 'Draw Set-of-Marks [eN] badges over interactive elements before capturing.'),
      format: property('string', 'Image format (default png).', { enum: ['png', 'jpeg'] }),
      quality: property('integer', 'JPEG quality from 1 to 100 (only used for jpeg).', {
        minimum: 1,
        maximum: 100,
      }),
    }),
  },
  {
    name: 'browser_click',
    description:
      'Click an element resolved by snapshot ref, CSS selector or visible text, or click explicit viewport coordinates.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      ref: property('string', 'Element ref from browser_snapshot (for example "e12").'),
      selector: property('string', 'CSS selector for the element to click.'),
      text: property('string', 'Visible text used to find the element to click.'),
      x: property('number', 'Viewport X coordinate to click.'),
      y: property('number', 'Viewport Y coordinate to click.'),
      button: property('string', 'Mouse button to use (default left).', { enum: ['left', 'right'] }),
      doubleClick: property('boolean', 'Perform a double click.'),
    }),
  },
  {
    name: 'browser_type',
    description:
      'Type text into an input, textarea or contenteditable element resolved by ref or CSS selector (or the currently focused element when omitted), optionally clearing it first and pressing Enter afterwards.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      ref: property('string', 'Element ref from browser_snapshot.'),
      selector: property('string', 'CSS selector for the target field.'),
      text: property('string', 'Text to type.'),
      clear: property('boolean', 'Clear the existing value before typing.'),
      submit: property('boolean', 'Press Enter after typing.'),
    }, ['text']),
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key in the page, optionally with modifier keys (Control, Shift, Alt, Meta).',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      key: property('string', 'Key name (for example "Enter", "Escape", "Tab" or "a").'),
      modifiers: property('array', 'Modifier keys held while pressing.', {
        items: { type: 'string', enum: ['Control', 'Shift', 'Alt', 'Meta'] },
      }),
    }, ['key']),
  },
  {
    name: 'browser_select',
    description: 'Select an option in a <select> element by option value or visible label.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      ref: property('string', 'Element ref from browser_snapshot.'),
      selector: property('string', 'CSS selector for the <select> element.'),
      value: property('string', 'Option value to select.'),
      label: property('string', 'Option visible label to select.'),
    }),
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll the page (or a specific element) up, down, to the top or to the bottom.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      direction: property('string', 'Scroll direction (default down).', {
        enum: ['up', 'down', 'top', 'bottom'],
      }),
      amount: property('number', 'Number of pixels to scroll for up/down (default 600).'),
      x: property('number', 'Optional viewport X coordinate to scroll at.'),
      y: property('number', 'Optional viewport Y coordinate to scroll at.'),
      ref: property('string', 'Element ref to scroll instead of the page.'),
      selector: property('string', 'CSS selector for the element to scroll instead of the page.'),
    }),
  },
  {
    name: 'browser_wait',
    description:
      'Wait until a CSS selector matches, visible text appears, the URL contains a substring, or the page finishes loading.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      selector: property('string', 'CSS selector to wait for.'),
      text: property('string', 'Visible text to wait for.'),
      urlIncludes: property('string', 'Substring that the page URL must contain.'),
      load: property('boolean', 'Wait for the page load to finish.'),
      timeoutMs: property('integer', 'Maximum time to wait in milliseconds (API default 15000).', {
        minimum: 0,
      }),
    }),
  },
  {
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the page and return its JSON-serializable result.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      script: property('string', 'JavaScript expression or statements to evaluate in the page.'),
    }, ['script']),
  },
  {
    name: 'browser_list_nodes',
    description: 'List configured proxy nodes with their ids, names, protocols, latency and exit information.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'browser_set_tab_proxy',
    description:
      'Route a tab through a proxy node (or "direct"), optionally reloading the page so the new route takes effect.',
    inputSchema: objectSchema({
      tabId: tabIdProperty(false),
      nodeId: property('string', 'Proxy node id, country id ("country:US") or "direct".'),
      reloadAfter: property('boolean', 'Reload the tab after switching its route.'),
    }, ['nodeId']),
  },
  {
    name: 'browser_install_extension_zip',
    description: 'Install a Chrome/Edge extension from a local .zip (or .crx) file path.',
    inputSchema: objectSchema({
      zipPath: property('string', 'Absolute or relative path to the extension .zip/.crx file.'),
    }, ['zipPath']),
  },
  {
    name: 'browser_list_skills',
    description: 'List saved Multi-IP automation skills that can run concurrently across multiple proxy IPs.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'browser_run_skill',
    description:
      'Execute a saved Multi-IP skill concurrently across one or more proxy targets (e.g. ["country:JP","country:US","direct"]).',
    inputSchema: objectSchema(
      {
        skillId: property('string', 'Skill id from browser_list_skills.'),
        targets: property('array', 'Target proxy node ids, country ids ("country:JP"), or "direct".', {
          items: { type: 'string' },
        }),
        vars: property('object', 'Optional template variable map (e.g. {"query":"test"}).'),
      },
      ['skillId'],
    ),
  },
];

// ---------------------------------------------------------------------------
// HTTP client for the agent API
// ---------------------------------------------------------------------------

interface RequestOptions {
  query?: JsonObject;
  body?: JsonObject;
  timeoutMs?: number;
}

type HttpMethod = 'GET' | 'POST' | 'DELETE';

interface AgentApiClientOptions {
  source: McpRuntimeConfig['source'];
  refresh?: () => McpRuntimeConfig;
}

class AgentApiRequestError extends Error {
  readonly status?: number;
  readonly connectionRefused: boolean;

  constructor(message: string, details: { status?: number; connectionRefused?: boolean } = {}) {
    super(message);
    this.name = 'AgentApiRequestError';
    this.status = details.status;
    this.connectionRefused = details.connectionRefused === true;
  }
}

/** Walk `cause`/`AggregateError.errors` chains for a stable transport error code. */
function collectErrorCodes(error: unknown, depth = 0): string[] {
  if (depth > 4 || !isObject(error)) return [];
  const codes: string[] = [];
  if (typeof error['code'] === 'string') codes.push(error['code']);
  const nested = error['errors'];
  if (Array.isArray(nested)) {
    for (const entry of nested) codes.push(...collectErrorCodes(entry, depth + 1));
  }
  const cause = error['cause'];
  if (cause !== undefined && cause !== error) codes.push(...collectErrorCodes(cause, depth + 1));
  return codes;
}

function isConnectionRefused(error: unknown): boolean {
  if (error instanceof AgentApiRequestError) return error.connectionRefused;
  if (collectErrorCodes(error).includes('ECONNREFUSED')) return true;
  return /ECONNREFUSED/i.test(errorMessage(error));
}

function createRequestSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal.timeout !== 'function') return undefined;
  try {
    return AbortSignal.timeout(timeoutMs);
  } catch {
    return undefined;
  }
}

class AgentApiClient {
  private baseUrl: string;
  private token?: string;
  private clientName = 'MCP Agent';
  private configSource: McpRuntimeConfig['source'];
  private readonly refresh: (() => McpRuntimeConfig) | undefined;

  constructor(baseUrl: string, token?: string, options: AgentApiClientOptions = { source: 'default' }) {
    this.baseUrl = normalizeApiBaseUrl(baseUrl);
    this.token = token && token.trim().length > 0 ? token.trim() : undefined;
    this.configSource = options.source;
    this.refresh = options.refresh;
  }

  setClientName(name: string): void {
    const clean = name.trim();
    if (clean) this.clientName = clean.slice(0, 48);
  }

  get(pathname: string, query?: JsonObject, timeoutMs?: number): Promise<unknown> {
    return this.request('GET', pathname, { query, timeoutMs });
  }

  post(pathname: string, body?: JsonObject, timeoutMs?: number): Promise<unknown> {
    return this.request('POST', pathname, { body: body ?? {}, timeoutMs });
  }

  delete(pathname: string): Promise<unknown> {
    return this.request('DELETE', pathname);
  }

  private buildUrl(pathname: string, query?: JsonObject): string {
    const suffix = pathname.startsWith('/') ? pathname : `/${pathname}`;
    const url = new URL(`${this.baseUrl}${suffix}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private resolveTimeout(timeoutMs?: number): number {
    return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async request(method: HttpMethod, pathname: string, options: RequestOptions = {}): Promise<unknown> {
    const timeoutMs = this.resolveTimeout(options.timeoutMs);
    try {
      return await this.performRequest(method, pathname, options, timeoutMs);
    } catch (error) {
      if (!this.shouldRefreshConfig(error)) throw error;
      // The desktop app may have restarted on a new port (or rotated its
      // token) since this handler was created. Re-read the endpoint descriptor
      // once and retry the exact same request.
      this.refreshRuntimeConfig();
      return this.performRequest(method, pathname, options, timeoutMs);
    }
  }

  private shouldRefreshConfig(error: unknown): boolean {
    if (this.configSource === 'env' || typeof this.refresh !== 'function') return false;
    if (error instanceof AgentApiRequestError) {
      return error.status === 401 || error.connectionRefused;
    }
    return isConnectionRefused(error);
  }

  /** Refresh port/token from disk; on failure keep the current endpoint so the retry surfaces the real error. */
  private refreshRuntimeConfig(): void {
    if (!this.refresh) return;
    try {
      const next = this.refresh();
      this.baseUrl = normalizeApiBaseUrl(next.apiUrl);
      this.token =
        next.apiToken && next.apiToken.trim().length > 0 ? next.apiToken.trim() : undefined;
      this.configSource = next.source;
    } catch {
      // Keep the previous endpoint; the retry will surface the original error.
    }
  }

  private async performRequest(
    method: HttpMethod,
    pathname: string,
    options: RequestOptions,
    timeoutMs: number,
  ): Promise<unknown> {
    const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;
    if (!fetchImpl) {
      throw new Error('This Node.js runtime does not provide fetch(); Node.js 18 or newer is required.');
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Agent-Client': this.clientName,
      'X-Agent-Protocol': 'mcp',
    };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;

    const init: RequestInit = { method, headers };
    const signal = createRequestSignal(timeoutMs);
    if (signal) init.signal = signal;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await fetchImpl(this.buildUrl(pathname, options.query), init);
    } catch (error) {
      const timedOut = isTimeoutError(error);
      throw new AgentApiRequestError(
        timedOut
          ? `PrismX agent API request to ${this.baseUrl} timed out after ${timeoutMs}ms.`
          : `Unable to reach the PrismX agent API at ${this.baseUrl}: ${errorMessage(error)}`,
        { connectionRefused: isConnectionRefused(error) },
      );
    }

    const raw = await readResponseText(response);
    const payload = parseResponsePayload(raw);

    if (response.ok === false) {
      const status = response.status ? `${response.status}${response.statusText ? ` ${response.statusText}` : ''}` : 'error';
      throw new AgentApiRequestError(
        `PrismX API request failed (${status}): ${describeApiError(payload)}`,
        { status: response.status },
      );
    }

    return payload;
  }
}

function isTimeoutError(error: unknown, depth = 0): boolean {
  if (depth > 4 || !isObject(error)) return false;
  if (error['name'] === 'TimeoutError' || error['code'] === 'ABORT_ERR') return true;
  const cause = error['cause'];
  return cause !== undefined && cause !== error ? isTimeoutError(cause, depth + 1) : false;
}

async function readResponseText(response: Response): Promise<string> {
  const textMethod = (response as unknown as { text?: () => Promise<string> }).text;
  if (typeof textMethod === 'function') return textMethod.call(response);
  const jsonMethod = (response as unknown as { json?: () => Promise<unknown> }).json;
  if (typeof jsonMethod === 'function') {
    const value = await jsonMethod.call(response);
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return '';
}

function parseResponsePayload(raw: string): unknown {
  const text = raw.trim();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    return raw;
  }
}

function describeApiError(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim().length > 0 ? payload.trim() : 'Unknown error';
  if (isObject(payload)) {
    const direct = firstString(payload['error'], payload['message'], payload['detail']);
    if (direct) return direct;
    if (isObject(payload['error'])) {
      const nested = firstString(payload['error']['message'], payload['error']['detail']);
      if (nested) return nested;
    }
  }
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

// ---------------------------------------------------------------------------
// Tool argument helpers
// ---------------------------------------------------------------------------

function defaultTabId(args: JsonObject): string {
  const value = args['tabId'];
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return 'active';
}

function requiredString(args: JsonObject, key: string, allowEmpty = false): string {
  const value = args[key];
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
    throw new Error(`Missing required string argument "${key}".`);
  }
  return value;
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(args: JsonObject, key: string): number | undefined {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === 'boolean' ? value : undefined;
}

function optionalStringArray(args: JsonObject, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === 'string');
  return strings.length > 0 ? strings : undefined;
}

/** Keep only the keys whose values are defined, so we never send `undefined` to the API. */
function compact(input: JsonObject): JsonObject {
  const output: JsonObject = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

function tabPath(tabId: string, suffix = ''): string {
  return `/api/v1/tabs/${encodeURIComponent(tabId)}${suffix}`;
}

function pickSnapshot(raw: unknown): JsonObject {
  let current: unknown = raw;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!isObject(current)) return {};
    if (isObject(current['snapshot'])) return current['snapshot'];
    if (isObject(current['data'])) {
      current = current['data'];
      continue;
    }
    if (isObject(current['result'])) {
      current = current['result'];
      continue;
    }
    return current;
  }
  return isObject(current) ? current : {};
}

function pickScreenshot(raw: unknown): JsonObject {
  let current: unknown = raw;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!isObject(current)) return {};
    for (const key of ['screenshot', 'capture', 'image']) {
      const nested = current[key];
      if (isObject(nested)) return nested;
    }
    if (isObject(current['data'])) {
      current = current['data'];
      continue;
    }
    if (isObject(current['result'])) {
      current = current['result'];
      continue;
    }
    return current;
  }
  return isObject(current) ? current : {};
}

function snapshotSummary(snapshot: JsonObject): JsonObject {
  const elements = Array.isArray(snapshot['elements']) ? snapshot['elements'] : [];
  const headings = Array.isArray(snapshot['headings']) ? snapshot['headings'] : [];
  const readableText = typeof snapshot['readableText'] === 'string' ? snapshot['readableText'] : '';

  return {
    tabId: snapshot['tabId'],
    url: snapshot['url'],
    title: snapshot['title'],
    lang: snapshot['lang'],
    viewport: snapshot['viewport'],
    capturedAt: snapshot['capturedAt'],
    headings,
    elementCount: elements.length,
    elements: elements.map((entry) => {
      if (!isObject(entry)) return entry;
      return compact({
        ref: entry['ref'],
        tag: entry['tag'],
        role: entry['role'],
        text: entry['text'],
        ariaLabel: entry['ariaLabel'],
        name: entry['name'],
        type: entry['type'],
        placeholder: entry['placeholder'],
        href: entry['href'],
        checked: entry['checked'],
        disabled: entry['disabled'],
        inViewport: entry['inViewport'],
        rect: entry['rect'],
      });
    }),
    readableTextChars: readableText.length,
  };
}

function fallbackSnapshotMarkdown(snapshot: JsonObject): string {
  const title = typeof snapshot['title'] === 'string' ? snapshot['title'] : '(untitled)';
  const url = typeof snapshot['url'] === 'string' ? snapshot['url'] : '';
  let markdown = `# ${title}\n\nURL: ${url}`;
  const headings = Array.isArray(snapshot['headings']) ? snapshot['headings'] : [];
  if (headings.length > 0) {
    markdown += '\n\n## Headings\n';
    for (const heading of headings) {
      if (isObject(heading)) {
        const level = typeof heading['level'] === 'number' ? heading['level'] : 2;
        const text = typeof heading['text'] === 'string' ? heading['text'] : '';
        markdown += `\n${'#'.repeat(Math.min(Math.max(level, 1), 6))} ${text}`;
      }
    }
  }
  const elements = Array.isArray(snapshot['elements']) ? snapshot['elements'] : [];
  if (elements.length > 0) {
    markdown += '\n\n## Interactive elements\n';
    for (const element of elements) {
      if (isObject(element)) {
        markdown += `\n- [${String(element['ref'] ?? '?')}] ${String(element['tag'] ?? '')} ${String(
          element['text'] ?? element['ariaLabel'] ?? element['name'] ?? '',
        )}`.trimEnd();
      }
    }
  }
  const readableText = typeof snapshot['readableText'] === 'string' ? snapshot['readableText'] : '';
  if (readableText.trim().length > 0) markdown += `\n\n## Text\n\n${readableText}`;
  return markdown;
}

interface ExtractedImage {
  base64: string;
  mimeType?: string;
  format?: string;
}

function stripDataUrl(value: string): { base64: string; mimeType?: string } {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
  if (match) return { mimeType: match[1], base64: match[2] };
  return { base64: value };
}

function extractImage(screenshot: JsonObject): ExtractedImage {
  const candidates: unknown[] = [
    screenshot['base64'],
    screenshot['data'],
    screenshot['image'],
    screenshot['screenshot'],
    screenshot['dataUrl'],
    screenshot['dataURL'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      const parsed = stripDataUrl(candidate);
      return {
        base64: parsed.base64,
        mimeType: firstString(screenshot['mimeType'], screenshot['mime'], parsed.mimeType),
        format: firstString(screenshot['format']),
      };
    }
  }
  throw new Error('The screenshot response did not contain base64 image data.');
}

function screenshotMimeType(image: ExtractedImage): string {
  if (image.mimeType) return image.mimeType;
  const format = (image.format ?? '').toLowerCase();
  return format === 'jpeg' || format === 'jpg' ? 'image/jpeg' : 'image/png';
}

async function callTool(name: string, args: JsonObject, api: AgentApiClient): Promise<JsonObject> {
  switch (name) {
    case 'browser_health':
      return textResult(await api.get('/api/v1/health'));

    case 'browser_list_tabs':
      return textResult(await api.get('/api/v1/tabs'));

    case 'browser_create_tab': {
      const body = compact({
        url: optionalString(args, 'url'),
        nodeId: optionalString(args, 'nodeId'),
        incognito: optionalBoolean(args, 'incognito'),
      });
      return textResult(await api.post('/api/v1/tabs', body));
    }

    case 'browser_close_tab':
      return textResult(await api.delete(tabPath(requiredString(args, 'tabId'))));

    case 'browser_activate_tab':
      return textResult(await api.post(tabPath(requiredString(args, 'tabId'), '/activate')));

    case 'browser_detach_tab': {
      const tabId = requiredString(args, 'tabId');
      const body = compact({ x: optionalNumber(args, 'x'), y: optionalNumber(args, 'y') });
      return textResult(await api.post(tabPath(tabId, '/detach'), body));
    }

    case 'browser_navigate': {
      const tabId = defaultTabId(args);
      const body = compact({
        url: requiredString(args, 'url'),
        waitUntilLoad: optionalBoolean(args, 'waitUntilLoad'),
      });
      return textResult(await api.post(tabPath(tabId, '/navigate'), body));
    }

    case 'browser_snapshot': {
      const tabId = defaultTabId(args);
      const query = compact({
        maxElements: optionalNumber(args, 'maxElements'),
        maxTextChars: optionalNumber(args, 'maxTextChars'),
        annotate: optionalBoolean(args, 'annotate'),
        onlyVisible: optionalBoolean(args, 'onlyVisible'),
      });
      const raw = await api.get(tabPath(tabId, '/snapshot'), query);
      const snapshot = pickSnapshot(raw);
      if (Object.keys(snapshot).length === 0) return textResult(raw);

      const markdown =
        typeof snapshot['markdown'] === 'string' && snapshot['markdown'].length > 0
          ? snapshot['markdown']
          : fallbackSnapshotMarkdown(snapshot);
      return {
        content: [
          { type: 'text', text: markdown },
          { type: 'text', text: JSON.stringify(snapshotSummary(snapshot)) },
        ],
      };
    }

    case 'browser_screenshot': {
      const tabId = defaultTabId(args);
      const query = compact({
        annotate: optionalBoolean(args, 'annotate'),
        format: optionalString(args, 'format'),
        quality: optionalNumber(args, 'quality'),
      });
      const raw = await api.get(tabPath(tabId, '/screenshot'), query);
      const screenshot = pickScreenshot(raw);
      const image = extractImage(screenshot);
      const mimeType = screenshotMimeType(image);
      const format = image.format ?? (mimeType === 'image/jpeg' ? 'jpeg' : 'png');
      const metadata = compact({
        tabId,
        format,
        mimeType,
        width: optionalNumber(screenshot, 'width'),
        height: optionalNumber(screenshot, 'height'),
        bytes: Math.floor((image.base64.length * 3) / 4),
      });
      return {
        content: [
          { type: 'image', data: image.base64, mimeType },
          { type: 'text', text: JSON.stringify(metadata, null, 2) },
        ],
      };
    }

    case 'browser_click': {
      const tabId = defaultTabId(args);
      const body = compact({
        ref: optionalString(args, 'ref'),
        selector: optionalString(args, 'selector'),
        text: optionalString(args, 'text'),
        x: optionalNumber(args, 'x'),
        y: optionalNumber(args, 'y'),
        button: optionalString(args, 'button'),
        doubleClick: optionalBoolean(args, 'doubleClick'),
      });
      return textResult(await api.post(tabPath(tabId, '/click'), body));
    }

    case 'browser_type': {
      const tabId = defaultTabId(args);
      const body = compact({
        ref: optionalString(args, 'ref'),
        selector: optionalString(args, 'selector'),
        text: requiredString(args, 'text', true),
        clear: optionalBoolean(args, 'clear'),
        submit: optionalBoolean(args, 'submit'),
      });
      return textResult(await api.post(tabPath(tabId, '/type'), body));
    }

    case 'browser_press_key': {
      const tabId = defaultTabId(args);
      const body = compact({
        key: requiredString(args, 'key'),
        modifiers: optionalStringArray(args, 'modifiers'),
      });
      return textResult(await api.post(tabPath(tabId, '/press'), body));
    }

    case 'browser_select': {
      const tabId = defaultTabId(args);
      const body = compact({
        ref: optionalString(args, 'ref'),
        selector: optionalString(args, 'selector'),
        value: optionalString(args, 'value'),
        label: optionalString(args, 'label'),
      });
      return textResult(await api.post(tabPath(tabId, '/select'), body));
    }

    case 'browser_scroll': {
      const tabId = defaultTabId(args);
      const body = compact({
        direction: optionalString(args, 'direction'),
        amount: optionalNumber(args, 'amount'),
        x: optionalNumber(args, 'x'),
        y: optionalNumber(args, 'y'),
        ref: optionalString(args, 'ref'),
        selector: optionalString(args, 'selector'),
      });
      return textResult(await api.post(tabPath(tabId, '/scroll'), body));
    }

    case 'browser_wait': {
      const tabId = defaultTabId(args);
      const waitTimeoutMs = optionalNumber(args, 'timeoutMs');
      const body = compact({
        selector: optionalString(args, 'selector'),
        text: optionalString(args, 'text'),
        urlIncludes: optionalString(args, 'urlIncludes'),
        load: optionalBoolean(args, 'load'),
        timeoutMs: waitTimeoutMs,
      });
      // The HTTP call must outlive the page-side wait (API default 15s).
      const requestTimeoutMs = Math.max(
        DEFAULT_REQUEST_TIMEOUT_MS,
        Math.max(0, waitTimeoutMs ?? 15_000) + 15_000,
      );
      return textResult(await api.post(tabPath(tabId, '/wait'), body, requestTimeoutMs));
    }

    case 'browser_eval': {
      const tabId = defaultTabId(args);
      return textResult(await api.post(tabPath(tabId, '/eval'), { script: requiredString(args, 'script') }));
    }

    case 'browser_list_nodes':
      return textResult(await api.get('/api/v1/nodes'));

    case 'browser_set_tab_proxy': {
      const tabId = defaultTabId(args);
      const body = compact({
        nodeId: requiredString(args, 'nodeId'),
        reloadAfter: optionalBoolean(args, 'reloadAfter'),
      });
      return textResult(await api.post(tabPath(tabId, '/route'), body));
    }

    case 'browser_install_extension_zip': {
      const body = { zipPath: requiredString(args, 'zipPath') };
      return textResult(await api.post('/api/v1/extensions/install-zip', body));
    }

    case 'browser_list_skills':
      return textResult(await api.get('/api/v1/skills'));

    case 'browser_run_skill': {
      const skillId = requiredString(args, 'skillId');
      const targets = optionalStringArray(args, 'targets');
      const vars = isObject(args['vars']) ? args['vars'] : undefined;
      const requestedTimeoutMs =
        optionalNumber(args, 'timeoutMs') ?? (vars ? optionalNumber(vars, 'timeoutMs') : undefined);
      // A skill fans out across proxy targets, so give it a much larger budget
      // than an ordinary request and honour an explicit timeout when supplied.
      const requestTimeoutMs =
        requestedTimeoutMs !== undefined
          ? Math.max(DEFAULT_REQUEST_TIMEOUT_MS, Math.max(0, requestedTimeoutMs) + 15_000)
          : DEFAULT_SKILL_RUN_TIMEOUT_MS;
      return textResult(
        await api.post(
          `/api/v1/skills/${encodeURIComponent(skillId)}/run`,
          compact({ targets, vars }),
          requestTimeoutMs,
        ),
      );
    }

    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC handler
// ---------------------------------------------------------------------------

export type McpHandler = (msg: Record<string, unknown>) => Promise<Record<string, unknown> | null>;

function jsonRpcResult(id: unknown, result: unknown): JsonObject {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown): JsonObject {
  const error: JsonObject = { code, message };
  if (data !== undefined) error['data'] = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

export interface McpHandlerOptions {
  /** Where the initial endpoint came from; 'env' endpoints must not be re-read from disk. */
  configSource?: McpRuntimeConfig['source'];
  /** Re-read the runtime endpoint config, used to self-heal stale ports/tokens. */
  refreshConfig?: () => McpRuntimeConfig;
}

/**
 * Create a JSON-RPC request handler bound to an agent API endpoint.
 *
 * The returned function accepts a complete JSON-RPC 2.0 request object and
 * resolves to a complete JSON-RPC 2.0 response object, or `null` when the
 * message is a notification that must not receive a response.
 */
export function createMcpHandler(
  apiBaseUrl: string,
  apiToken?: string,
  options: McpHandlerOptions = {},
): McpHandler {
  const api = new AgentApiClient(apiBaseUrl, apiToken, {
    source: options.configSource ?? 'default',
    refresh: options.refreshConfig ?? (() => resolveRuntimeConfig()),
  });

  return async (msg: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    if (!isObject(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = msg['id'];
    const method = typeof msg['method'] === 'string' ? msg['method'] : '';
    const rawParams = msg['params'];
    const params = isObject(rawParams) ? rawParams : {};

    if (method.length === 0) {
      return hasId ? jsonRpcError(id, -32600, 'Invalid Request') : null;
    }

    // JSON-RPC notifications never receive a response.
    if (!hasId) return null;

    try {
      switch (method) {
        case 'initialize': {
          const clientInfo = isObject(params['clientInfo']) ? params['clientInfo'] : undefined;
          const clientName = clientInfo && typeof clientInfo['name'] === 'string' ? clientInfo['name'] : '';
          if (clientName) api.setClientName(clientName);
          return jsonRpcResult(id, {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          });
        }

        case 'notifications/initialized':
          return null;

        case 'ping':
          return jsonRpcResult(id, {});

        case 'tools/list':
          return jsonRpcResult(id, { tools: MCP_TOOLS });

        case 'tools/call': {
          const toolName = params['name'];
          if (typeof toolName !== 'string' || toolName.length === 0) {
            return jsonRpcResult(id, errorResult('Missing tool name in tools/call params.'));
          }
          const args = isObject(params['arguments']) ? params['arguments'] : {};
          try {
            const result = await callTool(toolName, args, api);
            return jsonRpcResult(id, result);
          } catch (error) {
            return jsonRpcResult(id, errorResult(`${toolName} failed: ${errorMessage(error)}`));
          }
        }

        default:
          return jsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      return jsonRpcError(id, -32603, `Internal error: ${errorMessage(error)}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Runtime configuration
// ---------------------------------------------------------------------------

export interface McpRuntimeConfig {
  apiUrl: string;
  apiToken?: string;
  source: 'env' | 'endpoint-file' | 'default';
}

function normalizeApiBaseUrl(raw: string): string {
  let value = raw.trim();
  if (value.length === 0) return DEFAULT_API_URL;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) value = `http://${value}`;
  value = value.replace(/\/+$/, '');
  // Accept a base URL that already includes the API prefix.
  value = value.replace(/\/api\/v1$/i, '');
  return value.length > 0 ? value : DEFAULT_API_URL;
}

function defaultEndpointFileCandidates(): string[] {
  const home = os.homedir();
  const candidates: string[] = [];

  const addRoot = (root: string | undefined): void => {
    if (!root || root.trim().length === 0) return;
    for (const app of ['prismx', 'PrismX', 'multiroute-browser']) {
      candidates.push(path.join(root, app, 'agent-endpoint.json'));
    }
  };

  const xdgConfigRoot = firstString(process.env['XDG_CONFIG_HOME']) ?? path.join(home, '.config');

  if (process.platform === 'darwin') {
    // macOS Electron userData lives under ~/Library/Application Support; the
    // desktop app's product name has been capitalised in some builds, so try
    // both spellings. XDG users are honoured as well.
    addRoot(path.join(home, 'Library', 'Application Support'));
    addRoot(xdgConfigRoot);
  } else if (process.platform === 'win32') {
    const appData = firstString(process.env['APPDATA']) ?? path.join(home, 'AppData', 'Roaming');
    addRoot(appData);
    if (process.env['XDG_CONFIG_HOME']) addRoot(process.env['XDG_CONFIG_HOME']);
  } else {
    addRoot(xdgConfigRoot);
  }

  return [...new Set(candidates)];
}

interface EndpointFileConfig {
  url?: string;
  token?: string;
}

function readEndpointFile(filePath: string): EndpointFileConfig {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isObject(parsed)) return {};
    const url = firstString(parsed['url'], parsed['apiUrl'], parsed['api_url'], parsed['endpoint']);
    const token = firstString(parsed['token'], parsed['apiToken'], parsed['authToken'], parsed['api_token']);
    return { url, token };
  } catch {
    // The endpoint file is optional; a missing/corrupt file must never be fatal.
    return {};
  }
}

/**
 * Resolve the agent API URL/token from the environment, falling back to the
 * endpoint descriptor written by the desktop app when no explicit URL is set.
 */
export function resolveRuntimeConfig(env: NodeJS.ProcessEnv = process.env): McpRuntimeConfig {
  const envUrl = firstString(env['PRISMX_API_URL'], env['MULTIROUTE_API_URL']);
  const envToken = firstString(env['PRISMX_API_TOKEN'], env['MULTIROUTE_API_TOKEN']);

  if (envUrl) {
    return { apiUrl: normalizeApiBaseUrl(envUrl), apiToken: envToken, source: 'env' };
  }

  const explicitFile = firstString(env['PRISMX_ENDPOINT_FILE'], env['MULTIROUTE_ENDPOINT_FILE']);
  const candidates = explicitFile ? [explicitFile] : defaultEndpointFileCandidates();
  for (const endpointFile of candidates) {
    const fileConfig = readEndpointFile(endpointFile);
    if (fileConfig.url) {
      return {
        apiUrl: normalizeApiBaseUrl(fileConfig.url),
        apiToken: envToken ?? fileConfig.token,
        source: 'endpoint-file',
      };
    }
  }

  return {
    apiUrl: DEFAULT_API_URL,
    apiToken: envToken,
    source: 'default',
  };
}

// ---------------------------------------------------------------------------
// stdio CLI entrypoint
// ---------------------------------------------------------------------------

function isMainModule(): boolean {
  const isTestRunner =
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/])(?:tests?|prismx-tests|multiroute-tests)/i.test(arg));
  if (
    isTestRunner ||
    process.env['PRISMX_MCP_DISABLE_CLI'] === '1' ||
    process.env['MULTIROUTE_MCP_DISABLE_CLI'] === '1'
  ) {
    return false;
  }
  return (
    typeof require !== 'undefined' &&
    typeof module !== 'undefined' &&
    require.main === module
  );
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** A closed stdout consumer (the MCP client exited) is not an error. */
function isClosedPipeError(error: unknown): boolean {
  const code = isObject(error) ? error['code'] : undefined;
  if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return true;
  return /EPIPE/i.test(errorMessage(error));
}

/**
 * Serialises stdout writes so responses produced concurrently never interleave,
 * and treats a closed consumer pipe as a normal shutdown instead of a crash.
 */
class StdoutLineWriter {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  markClosed(): void {
    this.closed = true;
  }

  write(line: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.tail = this.tail.then(() => this.writeLine(line));
    return this.tail;
  }

  flush(): Promise<void> {
    return this.tail;
  }

  private writeLine(line: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const writable = process.stdout;
      try {
        // `false` means the stream buffer is full; wait for `drain` before the
        // next queued line so a huge response cannot balloon memory.
        const flushed = writable.write(line);
        if (flushed !== false) {
          resolve();
          return;
        }
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onError = (error: unknown): void => {
          cleanup();
          this.handleError(error);
          resolve();
        };
        const cleanup = (): void => {
          writable.removeListener('drain', onDrain);
          writable.removeListener('error', onError);
        };
        writable.once('drain', onDrain);
        writable.once('error', onError);
      } catch (error) {
        this.handleError(error);
        resolve();
      }
    });
  }

  private handleError(error: unknown): void {
    if (isClosedPipeError(error)) {
      this.closed = true;
      return;
    }
    process.stderr.write(`prismx-mcp: failed to write to stdout: ${errorMessage(error)}\n`);
  }
}

/**
 * Read newline-delimited JSON-RPC requests from stdin and write one JSON line
 * per response to stdout. Requests are dispatched concurrently (bounded by
 * DEFAULT_STDIO_CONCURRENCY) and responses are serialised through a write
 * queue, so one slow tool call no longer blocks every request behind it.
 * Diagnostics only ever go to stderr.
 */
export async function runStdioServer(config: McpRuntimeConfig = resolveRuntimeConfig()): Promise<void> {
  const writer = new StdoutLineWriter();
  const handler = createMcpHandler(config.apiUrl, config.apiToken, {
    configSource: config.source,
    refreshConfig: () => resolveRuntimeConfig(),
  });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const handleStdoutError = (error: unknown): void => {
    if (isClosedPipeError(error)) {
      // The MCP client went away; stop reading requests instead of spinning.
      writer.markClosed();
      rl.close();
      return;
    }
    process.stderr.write(`prismx-mcp: stdout error: ${errorMessage(error)}\n`);
  };
  process.stdout.on('error', handleStdoutError);

  let slotsInUse = 0;
  const slotWaiters: Array<() => void> = [];
  let activeRequests = 0;
  const idleWaiters: Array<() => void> = [];

  const acquireSlot = (): Promise<void> => {
    if (slotsInUse < DEFAULT_STDIO_CONCURRENCY) {
      slotsInUse += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      slotWaiters.push(() => {
        slotsInUse += 1;
        resolve();
      });
    });
  };

  const releaseSlot = (): void => {
    slotsInUse = Math.max(0, slotsInUse - 1);
    const next = slotWaiters.shift();
    if (next) next();
  };

  const notifyIdle = (): void => {
    if (activeRequests > 0) return;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const resolve of waiters) resolve();
  };

  const waitForIdle = (): Promise<void> => {
    if (activeRequests === 0) return Promise.resolve();
    return new Promise<void>((resolve) => idleWaiters.push(resolve));
  };

  const dispatch = (msg: JsonObject): void => {
    const id = Object.prototype.hasOwnProperty.call(msg, 'id') ? msg['id'] : null;
    activeRequests += 1;
    const task = (async (): Promise<void> => {
      try {
        let response: Record<string, unknown> | null;
        try {
          response = await handler(msg);
        } catch (error) {
          response = jsonRpcError(id, -32603, `Internal error: ${errorMessage(error)}`);
        }
        if (response) await writer.write(`${JSON.stringify(response)}\n`);
      } finally {
        releaseSlot();
        activeRequests -= 1;
        notifyIdle();
      }
    })();
    void task.catch((error: unknown) => {
      if (!isClosedPipeError(error)) {
        process.stderr.write(`prismx-mcp: request failed: ${errorMessage(error)}\n`);
      }
    });
  };

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      const parsed = parseLine(trimmed);
      if (!isObject(parsed)) {
        await writer.write(`${JSON.stringify(jsonRpcError(null, -32700, 'Parse error'))}\n`);
        continue;
      }

      // Acquire before reading the next line so at most N requests are in
      // flight, while readline keeps buffering stdin in the meantime.
      await acquireSlot();
      dispatch(parsed);
    }
  } finally {
    await waitForIdle();
    await writer.flush();
    rl.close();
    process.stdout.removeListener('error', handleStdoutError);
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

if (isMainModule()) {
  runStdioServer().catch((error: unknown) => {
    process.stderr.write(`prismx-mcp: fatal error: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
