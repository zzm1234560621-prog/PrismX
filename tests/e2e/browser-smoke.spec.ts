import { expect, test } from '@playwright/test';
import {
  closePrismX,
  findPage,
  launchPrismX,
  startLocalSite,
  type LocalSite,
  type PrismXSession,
} from './harness';

/**
 * End-to-end smoke coverage for the real Electron app. Each case boots PrismX
 * with an isolated profile, talks to the built-in agent HTTP API, and inspects
 * the actual tab renderer over CDP (tabs are WebContentsViews and are not
 * reachable through Playwright's Electron `firstWindow()` API).
 *
 * Nothing here touches the public internet: the only page fetched is served by
 * a loopback `node:http` server started inside the test.
 */

let session: PrismXSession | null = null;
let site: LocalSite | null = null;

test.afterEach(async () => {
  const activeSite = site;
  const activeSession = session;
  site = null;
  session = null;

  if (activeSite) {
    try {
      await activeSite.close();
    } catch (err) {
      console.warn('[e2e] local site teardown failed:', String(err));
    }
  }
  await closePrismX(activeSession);
});

test('boots and loads a real page in a tab reachable over CDP', async () => {
  site = await startLocalSite();
  const expectedUrl = site.url;
  session = await launchPrismX();
  const api = session.api;

  // The CDP endpoint is real Chromium, not a mocked transport.
  expect(session.browser.version()).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  expect(session.browser.contexts().length).toBeGreaterThan(0);

  const health = await api.health();
  expect(health.ok).toBe(true);
  expect(health.status.cdpEnabled).toBe(true);
  expect(health.status.cdpActive).toBe(true);

  const created = await api.createTab({ url: expectedUrl, nodeId: 'direct' });
  expect(created.tab.id).toBeTruthy();
  expect(created.tab.url).toBe(expectedUrl);

  const tabPage = await findPage(session.browser, (url) => url.startsWith(expectedUrl), 30_000, {
    cdpPort: session.profile.cdpPort,
  });
  expect(tabPage.url()).toBe(expectedUrl);

  // Title comes from the real renderer; the same title is reported by the app.
  await expect.poll(() => tabPage.title(), { timeout: 20_000 }).toBe('PrismX E2E OK');
  expect(await tabPage.evaluate(() => document.title)).toBe('PrismX E2E OK');
  expect(await tabPage.evaluate(() => document.querySelector('#e2e-ok')?.textContent)).toBe(
    'PrismX E2E OK'
  );

  // The loopback server saw the request: the tab really navigated, it did not
  // merely synthesize a title in the DOM.
  await expect.poll(() => site?.requests.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);
  expect(site?.requests).toContain('/');

  await expect
    .poll(async () => (await api.getTab(created.tab.id)).tab.title, { timeout: 20_000 })
    .toBe('PrismX E2E OK');
  const tabState = (await api.getTab(created.tab.id)).tab;
  expect(tabState.url).toBe(expectedUrl);
  expect(tabState.nodeId).toBe('direct');
  expect(tabState.partition).toMatch(/^persist:tab-/);
});

test('failed navigation renders the app error page instead of a blank view', async () => {
  // Port 1 is guaranteed to fail (Chromium classifies it as an unsafe port, so
  // the navigation fails before any network I/O). The exact net error may vary
  // (ERR_UNSAFE_PORT vs ERR_CONNECTION_REFUSED), which is why assertions below
  // target the app's own error-page markers rather than one net error code.
  const unreachableUrl = 'http://127.0.0.1:1/';
  session = await launchPrismX();
  const api = session.api;

  // Navigate an already-open tab (about:blank needs no network) to the
  // guaranteed-unreachable origin through the app's own navigate endpoint.
  const created = await api.createTab({ url: 'about:blank' });
  expect(created.tab.url).toBe('about:blank');

  const navigated = await api.navigate(created.tab.id, unreachableUrl, true);
  expect(navigated.ok).toBe(true);
  expect(navigated.tab.url).toBe(unreachableUrl);

  // `buildLoadErrorPageUrl()` in src/shared/errorPage.ts turns the failed
  // navigation into a `data:text/html` document inside the same WebContents.
  const errorPage = await findPage(session.browser, (url) => url.startsWith('data:text/html'), 30_000, {
    cdpPort: session.profile.cdpPort,
  });

  await expect.poll(() => errorPage.title(), { timeout: 20_000 }).not.toBe('');
  const details = await errorPage.evaluate(() => ({
    marker: document.querySelector('meta[name="prismx-error-page"]')?.getAttribute('content') ?? null,
    title: document.title,
    bodyText: document.body.innerText,
    badge: document.querySelector('.badge')?.textContent ?? null,
    hasRetryControl: Boolean(document.querySelector('a.btn, button.btn')),
    hasCard: Boolean(document.querySelector('main.card')),
  }));

  // These are the unique fingerprints of the app's error document.
  expect(details.marker).toBe('1');
  expect(details.hasCard).toBe(true);
  expect(details.hasRetryControl).toBe(true);
  expect(details.badge).toMatch(/ERR_[A-Z_]+/);
  // Not a blank screen: the page explains the failure and offers the retry
  // control, and it names the URL the user asked for.
  expect(details.bodyText.length).toBeGreaterThan(60);
  expect(details.bodyText).toContain(unreachableUrl);
  expect(details.title).not.toBe(unreachableUrl);

  // The app keeps the user-requested URL in tab state while the view shows the
  // generated error document.
  const tabState = (await api.getTab(created.tab.id)).tab;
  expect(tabState.url).toBe(unreachableUrl);
  expect(tabState.isLoading).toBe(false);
});

test('tab create/list/close lifecycle is reflected by the agent API', async () => {
  // Chosen surface: the app's HTTP agent API (127.0.0.1:<port>, Bearer auth).
  // `TabManager` and the `windows` map are module-private inside the esbuild
  // bundle, so `electronApp.evaluate()` can only reach globals such as
  // `BrowserWindow.getAllWindows()` and cannot observe per-tab state without
  // brittle monkey-patching. The agent API is the app's supported contract and
  // exercises the same TabManager methods the UI uses.
  session = await launchPrismX();
  const api = session.api;

  const first = await api.createTab({ url: 'about:blank' });
  const second = await api.createTab({ url: 'about:blank' });

  expect(first.tab.id).toBeTruthy();
  expect(second.tab.id).toBeTruthy();
  expect(first.tab.id).not.toBe(second.tab.id);
  // Every tab gets its own Chromium session/partition.
  expect(first.tab.partition).not.toBe(second.tab.partition);
  expect(first.tab.partition).toMatch(/^persist:tab-/);
  expect(second.tab.partition).toMatch(/^persist:tab-/);

  const afterCreate = await api.listTabs();
  const createdIds = afterCreate.tabs.map((tab) => tab.id);
  expect(createdIds).toContain(first.tab.id);
  expect(createdIds).toContain(second.tab.id);
  expect(afterCreate.activeTabId).toBe(second.tab.id);

  const closed = await api.closeTab(first.tab.id);
  expect(closed.ok).toBe(true);
  expect(closed.tabId).toBe(first.tab.id);

  const afterClose = await api.listTabs();
  const remainingIds = afterClose.tabs.map((tab) => tab.id);
  expect(remainingIds).not.toContain(first.tab.id);
  expect(remainingIds).toContain(second.tab.id);
  expect(afterClose.activeTabId).toBe(second.tab.id);

  // The survivor is still fully addressable, and the closed tab is really gone
  // from main-process state (not just hidden from the list).
  const survivor = await api.getTab(second.tab.id);
  expect(survivor.tab.id).toBe(second.tab.id);
  expect(survivor.tab.url).toBe('about:blank');

  const closedLookup = await api.getTabStatus(first.tab.id);
  expect(closedLookup.status).toBe(404);
  expect(closedLookup.body).toContain('Tab not found');
});
