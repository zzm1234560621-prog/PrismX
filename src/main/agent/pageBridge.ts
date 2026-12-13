import type { WebContents } from 'electron';
import type { AgentElementInfo, AgentPageSnapshot } from '../../shared/types';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeJsString(value: unknown): string {
  return JSON.stringify(value);
}

function buildDeepDomHelpersSnippet(): string {
  return `
    const getWin = (doc) => (doc && doc.defaultView) || window;
    const computeDocOffset = (doc) => {
      let ox = 0;
      let oy = 0;
      let curWin = getWin(doc);
      let guard = 0;
      while (curWin && curWin !== window && guard++ < 8) {
        try {
          const fe = curWin.frameElement;
          if (!fe) break;
          const fr = fe.getBoundingClientRect();
          ox += fr.left;
          oy += fr.top;
          curWin = getWin(fe.ownerDocument);
        } catch {
          break;
        }
      }
      return { offsetX: ox, offsetY: oy };
    };
    let deepRootsCache = null;
    const collectDeepRoots = () => {
      if (deepRootsCache) return deepRootsCache;
      const roots = [];
      const frames = [];
      const shadows = [];
      const seenRoots = new Set();
      const addRoot = (root, doc, offsetX, offsetY, isShadow) => {
        if (!root || seenRoots.has(root)) return false;
        seenRoots.add(root);
        const entry = { root, doc, offsetX, offsetY };
        roots.push(entry);
        if (isShadow) shadows.push(entry);
        return true;
      };
      const scanTree = (root, doc, offsetX, offsetY, depth) => {
        let nodes;
        try { nodes = root.querySelectorAll('*'); } catch { return; }
        for (const node of nodes) {
          const tag = node.tagName ? node.tagName.toLowerCase() : '';
          if (node.shadowRoot) {
            if (addRoot(node.shadowRoot, doc, offsetX, offsetY, true)) {
              scanTree(node.shadowRoot, doc, offsetX, offsetY, depth);
            }
          }
          if ((tag === 'iframe' || tag === 'frame') && depth < 3) {
            try {
              const childDoc = node.contentDocument;
              if (childDoc && childDoc.documentElement) {
                const fr = node.getBoundingClientRect();
                walkDoc(childDoc, offsetX + fr.left, offsetY + fr.top, depth + 1);
              }
            } catch {}
          }
        }
      };
      const walkDoc = (doc, offsetX, offsetY, depth) => {
        if (!doc || seenRoots.has(doc)) return;
        frames.push({ doc, offsetX, offsetY });
        addRoot(doc, doc, offsetX, offsetY, false);
        scanTree(doc, doc, offsetX, offsetY, depth);
      };
      walkDoc(document, 0, 0, 0);
      deepRootsCache = { roots, frames, shadows };
      return deepRootsCache;
    };
    const clearRefAttributes = () => {
      const collected = collectDeepRoots();
      for (const entry of collected.roots) {
        let marked;
        try { marked = entry.root.querySelectorAll('[data-mr-ref]'); } catch { continue; }
        for (const el of marked) {
          try { el.removeAttribute('data-mr-ref'); } catch {}
        }
      }
    };
    const collectDeepMatches = (selectorText, maxCount = 0) => {
      const collected = collectDeepRoots();
      const results = [];
      const seen = new Set();
      for (const entry of collected.roots) {
        if (maxCount > 0 && results.length >= maxCount) break;
        let nodes;
        try { nodes = entry.root.querySelectorAll(selectorText); } catch { continue; }
        for (const node of nodes) {
          if (maxCount > 0 && results.length >= maxCount) break;
          if (seen.has(node)) continue;
          seen.add(node);
          results.push({ el: node, doc: entry.doc, offsetX: entry.offsetX, offsetY: entry.offsetY });
        }
      }
      return results;
    };
    const shadowTextWithoutStyleScript = (root) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        const nodeType = node.nodeType;
        if (nodeType === 3) {
          if (node.nodeValue) parts.push(node.nodeValue);
          return;
        }
        if (nodeType === 1) {
          const tag = node.tagName ? node.tagName.toLowerCase() : '';
          if (tag === 'style' || tag === 'script') return;
        } else if (nodeType !== 11 && nodeType !== 9) {
          return;
        }
        const children = node.childNodes;
        if (!children) return;
        for (let i = 0; i < children.length; i += 1) walk(children[i]);
      };
      walk(root);
      return parts.join('');
    };
    const getDeepVisibleText = (limit) => {
      if (!limit || limit <= 0) return '';
      const collected = collectDeepRoots();
      const chunks = [];
      const appendUniqueText = (raw) => {
        const clean = (raw || '').replace(/\\n{3,}/g, '\\n\\n').trim();
        if (!clean) return;
        chunks.push(clean);
      };
      for (const f of collected.frames) {
        const body = f.doc.body || f.doc.documentElement;
        const baseText = body ? (body.innerText || body.textContent || '') : '';
        appendUniqueText(baseText);
        const shadowParts = [];
        for (const s of collected.shadows) {
          if (s.doc !== f.doc) continue;
          try {
            const st = shadowTextWithoutStyleScript(s.root).replace(/\\s+/g, ' ').trim();
            if (st && !baseText.includes(st.slice(0, Math.min(40, st.length)))) {
              shadowParts.push(st);
            }
          } catch {}
        }
        if (shadowParts.length > 0) {
          appendUniqueText(shadowParts.join('\\n'));
        }
      }
      return chunks.join('\\n\\n').slice(0, limit);
    };
  `;
}

export function formatSnapshotAsMarkdown(snapshot: AgentPageSnapshot): string {
  const lines: string[] = [];
  lines.push(`# ${snapshot.title || '(untitled)'}`);
  lines.push(`URL: ${snapshot.url}`);
  lines.push(
    `Viewport: ${snapshot.viewport.width}x${snapshot.viewport.height} (scroll ${snapshot.viewport.scrollX}, ${snapshot.viewport.scrollY} / ${snapshot.viewport.scrollHeight})`
  );

  if (snapshot.headings.length > 0) {
    lines.push('');
    lines.push('## Headings');
    for (const h of snapshot.headings.slice(0, 20)) {
      const prefix = '#'.repeat(Math.min(6, Math.max(1, h.level)));
      lines.push(`${prefix} ${h.text}`);
    }
  }

  if (snapshot.elements.length > 0) {
    lines.push('');
    lines.push(`## Interactive Elements (${snapshot.elements.length})`);
    for (const el of snapshot.elements) {
      const parts: string[] = [`[${el.ref}]`, el.role || el.tag];
      if (el.type && el.type !== el.role) parts.push(`type=${el.type}`);
      const label = el.text || el.ariaLabel || el.placeholder || el.name;
      if (label) parts.push(`"${label.replace(/\s+/g, ' ').slice(0, 80)}"`);
      if (el.value) parts.push(`value="${el.value.slice(0, 40)}"`);
      if (el.href) parts.push(`-> ${el.href.slice(0, 80)}`);
      if (el.checked !== undefined) parts.push(el.checked ? '[checked]' : '[unchecked]');
      if (el.disabled) parts.push('[disabled]');
      if (!el.inViewport) parts.push('[offscreen]');
      lines.push(`- ${parts.join(' ')}`);
    }
  }

  if (snapshot.readableText.trim().length > 0) {
    lines.push('');
    lines.push('## Readable Text');
    lines.push(snapshot.readableText.trim());
  }

  return lines.join('\n');
}

export async function clearPageAnnotations(wc: WebContents): Promise<void> {
  if (wc.isDestroyed()) return;
  await wc
    .executeJavaScript(
      `(() => {
        const el = document.querySelector('[data-mr-agent-overlay="1"]');
        if (el) el.remove();
      })();`,
      true
    )
    .catch(() => {});
}

export async function extractPageSnapshot(
  wc: WebContents,
  tabId: string,
  opts?: {
    maxElements?: number;
    maxTextChars?: number;
    annotate?: boolean;
    onlyVisible?: boolean;
  }
): Promise<AgentPageSnapshot> {
  if (wc.isDestroyed()) {
    throw new Error('Target tab webContents is destroyed');
  }

  const maxElements = Math.max(1, Math.min(400, opts?.maxElements ?? 120));
  const maxTextChars = Math.max(0, Math.min(100000, opts?.maxTextChars ?? 12000));
  const annotate = Boolean(opts?.annotate);
  const onlyVisible = Boolean(opts?.onlyVisible);

  const raw = (await wc.executeJavaScript(
    `(() => {
      ${buildDeepDomHelpersSnippet()}
      const maxEl = ${maxElements};
      const maxChars = ${maxTextChars};
      const annotate = ${annotate ? 'true' : 'false'};
      const onlyVisible = ${onlyVisible ? 'true' : 'false'};

      const oldOverlay = document.querySelector('[data-mr-agent-overlay="1"]');
      if (oldOverlay) oldOverlay.remove();
      clearRefAttributes();

      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      const sx = window.scrollX || window.pageXOffset || 0;
      const sy = window.scrollY || window.pageYOffset || 0;
      const sh = Math.max(
        document.body ? document.body.scrollHeight : 0,
        document.documentElement ? document.documentElement.scrollHeight : 0
      );

      const isVisible = (el, doc) => {
        if (!el) return null;
        const win = getWin(doc || el.ownerDocument);
        if (!(el instanceof win.Element)) return null;
        const style = win.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return null;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return null;
        return rect;
      };

      const selector = [
        'a[href]',
        'button',
        'input:not([type="hidden"])',
        'textarea',
        'select',
        'summary',
        '[role="button"]',
        '[role="link"]',
        '[role="textbox"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="combobox"]',
        '[role="menuitem"]',
        '[role="tab"]',
        '[contenteditable="true"]',
        '[contenteditable=""]',
        '[onclick]',
      ].join(',');

      const refs = Object.create(null);
      window.__mrAgentRefs = refs;

      const candidates = collectDeepMatches(selector);
      const picked = [];

      for (const entry of candidates) {
        if (picked.length >= maxEl) break;
        const el = entry.el;
        const doc = entry.doc;
        const offsetX = entry.offsetX;
        const offsetY = entry.offsetY;
        const r = isVisible(el, doc);
        if (!r) continue;
        const topLeft = r.left + offsetX;
        const topTop = r.top + offsetY;
        const topRight = r.right + offsetX;
        const topBottom = r.bottom + offsetY;
        const inViewport = topBottom >= 0 && topRight >= 0 && topTop <= vh && topLeft <= vw;
        if (onlyVisible && !inViewport) continue;

        const ref = 'e' + (picked.length + 1);
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || tag).toLowerCase();
        const rawText = (
          el.innerText ||
          el.textContent ||
          el.getAttribute('value') ||
          el.getAttribute('title') ||
          ''
        ).replace(/\\s+/g, ' ').trim();
        const ariaLabel = (el.getAttribute('aria-label') || '').trim() || undefined;
        const name = (el.getAttribute('name') || '').trim() || undefined;
        const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
        const placeholder = (el.getAttribute('placeholder') || '').trim() || undefined;
        let value = undefined;
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          if (type !== 'password') {
            const v = String(el.value ?? '');
            if (v) value = v.slice(0, 120);
          }
        }
        const href = tag === 'a' ? (el.href || el.getAttribute('href') || undefined) : undefined;
        const checked =
          tag === 'input' && (type === 'checkbox' || type === 'radio')
            ? Boolean(el.checked)
            : el.hasAttribute('aria-checked')
              ? el.getAttribute('aria-checked') === 'true'
              : undefined;
        const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') || undefined;

        picked.push({
          el,
          doc,
          offsetX,
          offsetY,
          topLeft,
          topTop,
          width: r.width,
          height: r.height,
          inViewport,
          info: {
            ref,
            tag,
            role,
            text: rawText.slice(0, 140),
            ariaLabel,
            name,
            type,
            placeholder,
            value,
            href,
            checked,
            disabled,
            inViewport,
            rect: {
              x: Math.round(topLeft),
              y: Math.round(topTop),
              width: Math.round(r.width),
              height: Math.round(r.height),
            },
          },
        });
      }

      const headings = collectDeepMatches('h1,h2,h3')
        .filter((item) => isVisible(item.el, item.doc) !== null)
        .slice(0, 30)
        .map((item) => ({
          level: Number(item.el.tagName.slice(1)) || 2,
          text: (item.el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
        }))
        .filter((h) => h.text.length > 0);

      const readableText = getDeepVisibleText(maxChars);
      const rawHtmlChars = document.body ? (document.body.innerText || '').length : 0;

      const elements = [];
      let overlay = null;
      let overlayFragment = null;
      if (annotate) {
        overlay = document.createElement('div');
        overlay.setAttribute('data-mr-agent-overlay', '1');
        overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        overlayFragment = document.createDocumentFragment();
      }

      for (const item of picked) {
        const el = item.el;
        const ref = item.info.ref;
        refs[ref] = { el, doc: item.doc, offsetX: item.offsetX, offsetY: item.offsetY };
        try {
          el.setAttribute('data-mr-ref', ref);
        } catch {}
        elements.push(item.info);

        if (overlayFragment && item.inViewport) {
          const box = document.createElement('div');
          box.style.cssText =
            'position:fixed;left:' + Math.max(0, Math.round(item.topLeft)) + 'px;' +
            'top:' + Math.max(0, Math.round(item.topTop)) + 'px;' +
            'width:' + Math.round(item.width) + 'px;' +
            'height:' + Math.round(item.height) + 'px;' +
            'border:1.5px solid #0b57d0;border-radius:3px;box-sizing:border-box;';
          const badge = document.createElement('span');
          badge.textContent = ref;
          badge.style.cssText =
            'position:absolute;left:-1px;top:-15px;background:#0b57d0;color:#fff;' +
            'font:700 10px/1.2 monospace;padding:1px 4px;border-radius:3px;white-space:nowrap;';
          box.appendChild(badge);
          overlayFragment.appendChild(box);
        }
      }

      if (overlay) {
        if (overlayFragment) overlay.appendChild(overlayFragment);
        document.documentElement.appendChild(overlay);
      }

      return {
        url: window.location.href,
        title: document.title || '',
        lang: document.documentElement.lang || undefined,
        viewport: { width: vw, height: vh, scrollX: Math.round(sx), scrollY: Math.round(sy), scrollHeight: Math.round(sh) },
        headings,
        elements,
        readableText,
        rawHtmlChars,
      };
    })();`,
    true
  )) as Omit<AgentPageSnapshot, 'tabId' | 'markdown' | 'capturedAt'>;

  const snapshot: AgentPageSnapshot = {
    tabId,
    url: raw.url || wc.getURL(),
    title: raw.title || wc.getTitle(),
    lang: raw.lang,
    viewport: raw.viewport,
    headings: raw.headings ?? [],
    elements: (raw.elements ?? []) as AgentElementInfo[],
    readableText: raw.readableText ?? '',
    rawHtmlChars: raw.rawHtmlChars ?? 0,
    markdown: '',
    capturedAt: Date.now(),
  };
  snapshot.markdown = formatSnapshotAsMarkdown(snapshot);
  return snapshot;
}

export async function extractPageText(wc: WebContents, maxChars = 20000): Promise<string> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');
  const limit = Math.max(0, Math.min(200000, maxChars));
  const text = await wc.executeJavaScript(
    `(() => {
      ${buildDeepDomHelpersSnippet()}
      return getDeepVisibleText(${limit});
    })();`,
    true
  );
  return typeof text === 'string' ? text : '';
}

function buildElementResolverSnippet(params: {
  ref?: string;
  selector?: string;
  text?: string;
}): string {
  return `
    ${buildDeepDomHelpersSnippet()}
    const unwrapRefEntry = (entry) => {
      if (!entry) return null;
      const el = entry.el || entry;
      if (!el || !el.isConnected) return null;
      const doc = entry.doc || el.ownerDocument || document;
      const off = computeDocOffset(doc);
      return { el, doc, offsetX: off.offsetX, offsetY: off.offsetY };
    };
    const findTarget = () => {
      const ref = ${escapeJsString(params.ref ?? '')};
      const selector = ${escapeJsString(params.selector ?? '')};
      const textQuery = ${escapeJsString((params.text ?? '').trim().toLowerCase())};
      if (ref) {
        if (window.__mrAgentRefs && window.__mrAgentRefs[ref]) {
          const hit = unwrapRefEntry(window.__mrAgentRefs[ref]);
          if (hit) return hit;
        }
        const byAttr = collectDeepMatches('[data-mr-ref="' + CSS.escape(ref) + '"]', 1)[0];
        if (byAttr) return byAttr;
      }
      if (selector) {
        const bySel = collectDeepMatches(selector, 1)[0];
        if (bySel) return bySel;
      }
      if (textQuery) {
        const els = collectDeepMatches('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],label,summary');
        let partial = null;
        for (const item of els) {
          const el = item.el;
          const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!t) continue;
          if (t === textQuery) return item;
          if (!partial && t.includes(textQuery)) partial = item;
        }
        if (partial) return partial;
      }
      return null;
    };
    const highlightEl = (el) => {
      if (!el || !el.style) return;
      const prevOutline = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      el.style.outline = '2.5px solid #0b57d0';
      el.style.outlineOffset = '2px';
      setTimeout(() => {
        try {
          el.style.outline = prevOutline;
          el.style.outlineOffset = prevOffset;
        } catch {}
      }, 360);
    };
  `;
}

export async function performClick(
  wc: WebContents,
  params: {
    ref?: string;
    selector?: string;
    text?: string;
    x?: number;
    y?: number;
    button?: 'left' | 'right';
    doubleClick?: boolean;
    highlight?: boolean;
    preferDomClick?: boolean;
  }
): Promise<{ ok: boolean; target?: string; x: number; y: number; domClicked?: boolean }> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');

  let clickX = typeof params.x === 'number' ? Math.round(params.x) : NaN;
  let clickY = typeof params.y === 'number' ? Math.round(params.y) : NaN;
  let targetLabel: string | undefined;

  if (!Number.isFinite(clickX) || !Number.isFinite(clickY)) {
    const resolved = (await wc.executeJavaScript(
      `(() => {
        ${buildElementResolverSnippet(params)}
        const foundEntry = findTarget();
        if (!foundEntry || !foundEntry.el) return { found: false };
        const el = foundEntry.el;
        const win = getWin(foundEntry.doc);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        ${params.highlight !== false ? 'highlightEl(el);' : ''}
        const off = computeDocOffset(foundEntry.doc);
        const rect = el.getBoundingClientRect();
        const cx = Math.round(rect.left + off.offsetX + rect.width / 2);
        const cy = Math.round(rect.top + off.offsetY + rect.height / 2);
        const target = el.tagName.toLowerCase() + (el.getAttribute('data-mr-ref') ? '[' + el.getAttribute('data-mr-ref') + ']' : '');
        const preferDom = ${params.preferDomClick ? 'true' : 'false'};
        if (preferDom) {
          if (typeof el.focus === 'function') el.focus();
          const btn = ${params.button === 'right' ? 2 : 0};
          const evBase = { bubbles: true, cancelable: true, composed: true, view: win, clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height / 2), button: btn };
          try { el.dispatchEvent(new win.PointerEvent('pointerdown', evBase)); } catch {}
          try { el.dispatchEvent(new win.MouseEvent('mousedown', evBase)); } catch {}
          try { el.dispatchEvent(new win.PointerEvent('pointerup', evBase)); } catch {}
          try { el.dispatchEvent(new win.MouseEvent('mouseup', evBase)); } catch {}
          if (btn === 2) {
            try { el.dispatchEvent(new win.MouseEvent('contextmenu', evBase)); } catch {}
          } else {
            try { el.dispatchEvent(new win.MouseEvent('click', evBase)); } catch {}
            if (${params.doubleClick ? 'true' : 'false'}) {
              try { el.dispatchEvent(new win.MouseEvent('dblclick', { ...evBase, detail: 2 })); } catch {}
            }
          }
          return { found: true, domClicked: true, x: cx, y: cy, target };
        }
        return { found: true, domClicked: false, x: cx, y: cy, target };
      })();`,
      true
    )) as { found: boolean; domClicked?: boolean; x?: number; y?: number; target?: string };

    if (!resolved?.found || typeof resolved.x !== 'number' || typeof resolved.y !== 'number') {
      throw new Error('Could not find target element to click');
    }
    if (resolved.domClicked) {
      return {
        ok: true,
        target: resolved.target,
        x: resolved.x,
        y: resolved.y,
        domClicked: true,
      };
    }
    clickX = resolved.x;
    clickY = resolved.y;
    targetLabel = resolved.target;
  }

  const button = params.button === 'right' ? 'right' : 'left';

  wc.focus();
  wc.sendInputEvent({ type: 'mouseMove', x: clickX, y: clickY });
  wc.sendInputEvent({ type: 'mouseDown', x: clickX, y: clickY, button, clickCount: 1 });
  await delay(25);
  wc.sendInputEvent({ type: 'mouseUp', x: clickX, y: clickY, button, clickCount: 1 });
  if (params.doubleClick) {
    await delay(25);
    wc.sendInputEvent({ type: 'mouseDown', x: clickX, y: clickY, button, clickCount: 2 });
    wc.sendInputEvent({ type: 'mouseUp', x: clickX, y: clickY, button, clickCount: 2 });
  }

  return { ok: true, target: targetLabel, x: clickX, y: clickY };
}

export async function performType(
  wc: WebContents,
  params: {
    ref?: string;
    selector?: string;
    text: string;
    clear?: boolean;
    submit?: boolean;
    highlight?: boolean;
  }
): Promise<{ ok: boolean; target?: string }> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');

  const clear = params.clear ?? false;
  const prep = (await wc.executeJavaScript(
    `(() => {
      ${buildElementResolverSnippet(params)}
      const foundEntry = ( ${escapeJsString(params.ref ?? '')} || ${escapeJsString(params.selector ?? '')} )
        ? findTarget()
        : null;
      const el = foundEntry ? foundEntry.el : document.activeElement;
      if (!el) return { found: false };
      const win = getWin(foundEntry ? foundEntry.doc : el.ownerDocument);
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      ${params.highlight !== false ? 'highlightEl(el);' : ''}
      if (typeof el.focus === 'function') el.focus();
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const isControl = tag === 'input' || tag === 'textarea';
      if (isControl) {
        const proto = tag === 'textarea' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = ${clear ? '""' : 'String(el.value ?? "")'} + ${escapeJsString(params.text)};
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
        el.dispatchEvent(new win.Event('change', { bubbles: true }));
        return { found: true, mode: 'control', target: tag };
      }
      if (el.isContentEditable) {
        if (${clear ? 'true' : 'false'}) {
          el.textContent = '';
        }
        return { found: true, mode: 'contenteditable', target: tag };
      }
      return { found: false };
    })();`,
    true
  )) as { found: boolean; mode?: 'control' | 'contenteditable'; target?: string };

  if (!prep?.found) {
    throw new Error('Could not find editable target element to type into');
  }

  if (prep.mode === 'contenteditable') {
    wc.focus();
    await wc.insertText(params.text);
  }

  if (params.submit) {
    await performPress(wc, { key: 'Enter' });
  }

  return { ok: true, target: prep.target };
}

type InputModifier = 'shift' | 'control' | 'alt' | 'meta';

function normalizeModifiers(modifiers?: string[]): InputModifier[] {
  if (!Array.isArray(modifiers)) return [];
  const out: InputModifier[] = [];
  for (const mod of modifiers) {
    const low = mod.toLowerCase();
    if (low === 'ctrl' || low === 'control') out.push('control');
    else if (low === 'shift') out.push('shift');
    else if (low === 'alt') out.push('alt');
    else if (low === 'meta' || low === 'cmd' || low === 'command') out.push('meta');
  }
  return out;
}

export async function performPress(
  wc: WebContents,
  params: { key: string; modifiers?: string[] }
): Promise<{ ok: boolean }> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');
  const keyCode = params.key;
  if (!keyCode) throw new Error('Missing key name');
  const modifiers = normalizeModifiers(params.modifiers);

  wc.focus();
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (keyCode.length === 1 && modifiers.length === 0) {
    wc.sendInputEvent({ type: 'char', keyCode, modifiers });
  }
  await delay(20);
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  return { ok: true };
}

export async function performSelect(
  wc: WebContents,
  params: { ref?: string; selector?: string; value?: string; label?: string }
): Promise<{ ok: boolean; value?: string }> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');

  const res = (await wc.executeJavaScript(
    `(() => {
      ${buildElementResolverSnippet(params)}
      const foundEntry = findTarget();
      const el = foundEntry ? foundEntry.el : null;
      if (!el || el.tagName.toLowerCase() !== 'select') {
        return { found: false };
      }
      const win = getWin(foundEntry.doc);
      const wantedVal = ${escapeJsString(params.value ?? '')};
      const wantedLabel = ${escapeJsString((params.label ?? '').trim())};
      let matched = null;
      for (const opt of Array.from(el.options)) {
        if (wantedVal && opt.value === wantedVal) {
          matched = opt;
          break;
        }
        if (wantedLabel && opt.text.trim() === wantedLabel) {
          matched = opt;
          break;
        }
      }
      if (!matched) return { found: true, matched: false };
      el.value = matched.value;
      el.dispatchEvent(new win.Event('input', { bubbles: true }));
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      return { found: true, matched: true, value: matched.value };
    })();`,
    true
  )) as { found: boolean; matched?: boolean; value?: string };

  if (!res?.found) throw new Error('Target <select> element not found');
  if (!res.matched) throw new Error('Matching <option> not found in <select>');
  return { ok: true, value: res.value };
}

export async function performScroll(
  wc: WebContents,
  params: {
    direction?: 'up' | 'down' | 'top' | 'bottom';
    amount?: number;
    x?: number;
    y?: number;
    ref?: string;
    selector?: string;
  }
): Promise<{ ok: boolean; scrollX: number; scrollY: number }> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');

  const res = (await wc.executeJavaScript(
    `(() => {
      ${buildElementResolverSnippet(params)}
      const dir = ${escapeJsString(params.direction ?? 'down')};
      const amount = ${Math.round(params.amount ?? 600)};
      const explicitX = ${typeof params.x === 'number' ? Math.round(params.x) : 'null'};
      const explicitY = ${typeof params.y === 'number' ? Math.round(params.y) : 'null'};
      const foundTarget = (${escapeJsString(params.ref ?? '')} || ${escapeJsString(params.selector ?? '')})
        ? findTarget()
        : null;
      const targetEl = foundTarget ? foundTarget.el : null;

      if (targetEl) {
        if (dir === 'top') targetEl.scrollTop = 0;
        else if (dir === 'bottom') targetEl.scrollTop = targetEl.scrollHeight;
        else if (dir === 'up') targetEl.scrollTop -= amount;
        else targetEl.scrollTop += amount;
        return { scrollX: Math.round(targetEl.scrollLeft), scrollY: Math.round(targetEl.scrollTop) };
      }

      if (explicitX !== null || explicitY !== null) {
        window.scrollTo(explicitX ?? window.scrollX, explicitY ?? window.scrollY);
      } else if (dir === 'top') {
        window.scrollTo(0, 0);
      } else if (dir === 'bottom') {
        window.scrollTo(0, Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0));
      } else if (dir === 'up') {
        window.scrollBy(0, -amount);
      } else {
        window.scrollBy(0, amount);
      }
      return {
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
      };
    })();`,
    true
  )) as { scrollX: number; scrollY: number };

  return { ok: true, scrollX: res.scrollX, scrollY: res.scrollY };
}

export async function performWait(
  wc: WebContents,
  getTabState: () => { isLoading: boolean; url: string } | undefined,
  params: {
    selector?: string;
    text?: string;
    urlIncludes?: string;
    load?: boolean;
    timeoutMs?: number;
  }
): Promise<{ ok: boolean; matched: boolean }> {
  const timeoutMs = Math.max(200, Math.min(60000, params.timeoutMs ?? 10000));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');
    const st = getTabState();

    let ready = true;
    if (params.load && st?.isLoading) {
      ready = false;
    }
    if (ready && params.urlIncludes) {
      const currentUrl = st?.url || wc.getURL();
      if (!currentUrl.includes(params.urlIncludes)) ready = false;
    }
    if (ready && params.selector) {
      const found = await wc
        .executeJavaScript(
          `(() => { ${buildDeepDomHelpersSnippet()} return collectDeepMatches(${escapeJsString(params.selector)}, 1).length > 0; })();`,
          true
        )
        .catch(() => false);
      if (!found) ready = false;
    }
    if (ready && params.text) {
      const hasText = await wc
        .executeJavaScript(
          `(() => { ${buildDeepDomHelpersSnippet()} return getDeepVisibleText(200000).includes(${escapeJsString(params.text)}); })();`,
          true
        )
        .catch(() => false);
      if (!hasText) ready = false;
    }

    if (ready) return { ok: true, matched: true };
    await delay(120);
  }

  throw new Error(`Wait condition timed out after ${timeoutMs}ms`);
}

export async function performEval(wc: WebContents, script: string): Promise<unknown> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');
  return await wc.executeJavaScript(
    `(async () => {
      ${script}
    })()`,
    true
  );
}

export async function captureTabScreenshotBase64(
  wc: WebContents,
  opts?: {
    annotate?: boolean;
    format?: 'png' | 'jpeg';
    quality?: number;
    tabId?: string;
  }
): Promise<{
  format: 'png' | 'jpeg';
  mimeType: string;
  base64: string;
  width: number;
  height: number;
}> {
  if (wc.isDestroyed()) throw new Error('Target tab webContents is destroyed');
  const format = opts?.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = Math.max(1, Math.min(100, opts?.quality ?? 85));

  try {
    if (opts?.annotate) {
      await extractPageSnapshot(wc, opts.tabId ?? 'active', {
        annotate: true,
        onlyVisible: true,
        maxTextChars: 0,
      });
      await delay(60);
    }

    const image = await wc.capturePage();
    const size = image.getSize();
    const buffer = format === 'jpeg' ? image.toJPEG(quality) : image.toPNG();
    return {
      format,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      base64: buffer.toString('base64'),
      width: size.width,
      height: size.height,
    };
  } finally {
    if (opts?.annotate) {
      await clearPageAnnotations(wc);
    }
  }
}
