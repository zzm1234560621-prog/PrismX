import { expect, test } from '@playwright/test';
import { closePrismX, findPage, launchPrismX, type PrismXSession } from './harness';

/**
 * Fingerprint-honesty check against the external CreepJS detector.
 *
 * This is the only network-dependent spec in the suite. It must SKIP (never
 * fail) when the machine is offline or CreepJS cannot finish its analysis,
 * because CI runners and this machine may have no route to github.io.
 *
 * The live page (fetched 2026-12-09) no longer publishes a numeric trust score:
 * `window.Fingerprint` has no `trustScore`/`score` key, `window.Creep` has no
 * such key either, and the rendered document contains no "trust score" text
 * (it shows an FP ID, a headless rating and the lie ledger instead). Older
 * CreepJS builds did display one, so the extractor below supports both shapes.
 */

// Measured against the live detector on this machine (2026-12-09):
//
//   plain browsing tabs        totalLies 205 -> 0   (liedApiCount 197 -> 0)
//   ultimate stealth mode on   totalLies 289 -> 94  (liedApiCount 198 -> 20)
//
// Both numbers used to be dominated by `Function.prototype.toString` being
// replaced globally, which made every *unrelated* API in the page look tampered
// with. Removing that global patch fixed the plain path completely and cut the
// stealth path by two thirds.
//
// What is left in stealth mode is architectural, not a regression: CreepJS can
// tell that enumerateDevices / getBattery / getImageData / getChannelData /
// getBoundingClientRect are JavaScript wrappers rather than native code. No
// amount of JS-level masking hides that -- the remaining path is to move the
// emulation onto CDP (Emulation.setUserAgentOverride / setTimezoneOverride /
// setLocaleOverride / setHardwareConcurrencyOverride / setDeviceMetricsOverride),
// which is native and produces no lies at all, leaving only canvas/audio noise
// as detectable.
const MAX_TOTAL_LIES = 25;

// Ceiling for the fingerprint-injection path. Measured floor with the current
// JS-wrapper architecture: ~67 (13 APIs, dominated by canvas/audio noise and
// media-device sanitising, none of which has a CDP equivalent). The rest was
// already removed: global toString masking, redundant navigator getters that
// already returned the right values, getBattery, getBoundingClientRect, and
// hardwareConcurrency (now a native Emulation.setHardwareConcurrencyOverride).
// Getting this under 25 would mean giving up canvas/audio noise entirely.
const MAX_STEALTH_LIES = 100;

// Placeholder for builds that DO expose `window.Fingerprint.trustScore`.
// Not exercised today (the live build has no such field), so this number is
// not backed by an observation; tune it after the first run that prints one.
const MIN_TRUST_SCORE = 60;

// Environment override exists only so the offline/blocked-network skip path can
// be exercised in development without unplugging the machine. Defaults to the
// public detector; CI runs the real URL.
const CREEPJS_URL =
  process.env.PRISMX_E2E_CREEPJS_URL ?? 'https://abrahamjuliot.github.io/creepjs/';

interface CreepMetrics {
  trustScore: number | null;
  totalLies: number;
  liedApiCount: number;
  topLies: Array<{ api: string; reasons: string[] }>;
  headlessRatings: {
    likeHeadless: number | null;
    headless: number | null;
    stealth: number | null;
  } | null;
  webdriver: boolean;
  /** Diagnostics: proves the CDP-native overrides actually landed. */
  hardwareConcurrency: number | null;
  deviceMemory: number | null;
  languages: string;
}

let session: PrismXSession | null = null;

test.afterEach(async () => {
  const activeSession = session;
  session = null;
  await closePrismX(activeSession);
});

test('CreepJS fingerprint honesty - plain browsing tabs @creepjs', async () => {
  await measureCreepJs({ ultimateStealth: false });
});

test('CreepJS fingerprint honesty - ultimate stealth mode on @creepjs', async () => {
  await measureCreepJs({ ultimateStealth: true });
});

async function measureCreepJs(options: { ultimateStealth: boolean }): Promise<void> {
  const label = options.ultimateStealth ? 'ultimate stealth' : 'plain baseline';
  const ceiling = options.ultimateStealth ? MAX_STEALTH_LIES : MAX_TOTAL_LIES;
  session = await launchPrismX({ ultimateStealth: options.ultimateStealth });

  const created = await session.api.createTab({ url: CREEPJS_URL, nodeId: 'direct' });
  expect(created.tab.id).toBeTruthy();

  const tabPage = await findPage(
    session.browser,
    (url) => url.startsWith(CREEPJS_URL),
    25_000,
    { cdpPort: session.profile.cdpPort }
  ).catch((err: unknown) => {
    test.skip(
      true,
      `CreepJS page did not open in a tab (offline or unreachable): ${String(err).slice(0, 300)}`
    );
    return null;
  });
  if (!tabPage) return;

  // CreepJS sets window.Fingerprint only after its whole analysis pipeline has
  // finished. If it never arrives (blocked CDN/worker, proxy failure, page
  // still on the app's error document) the test skips instead of failing.
  try {
    await tabPage.waitForFunction(
      () => Boolean((window as unknown as { Fingerprint?: unknown }).Fingerprint),
      undefined,
      { timeout: 45_000, polling: 500 }
    );
  } catch (err) {
    test.skip(
      true,
      `CreepJS did not expose window.Fingerprint within 45s (page=${tabPage.url().slice(0, 120)}): ${String(err).slice(0, 200)}`
    );
    return;
  }

  const metrics: CreepMetrics = await tabPage.evaluate((): CreepMetrics => {
    const fp = (window as unknown as { Fingerprint?: Record<string, unknown> }).Fingerprint;
    const empty: CreepMetrics = {
      trustScore: null,
      totalLies: 0,
      liedApiCount: 0,
      topLies: [],
      headlessRatings: null,
      webdriver: Boolean(navigator.webdriver),
      hardwareConcurrency: null,
      deviceMemory: null,
      languages: '',
    };
    if (!fp) return empty;

    const asNumber = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;

    const liesValue = fp['lies'];
    const lies =
      liesValue && typeof liesValue === 'object'
        ? (liesValue as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    const dataValue = lies['data'];
    const lieData =
      dataValue && typeof dataValue === 'object'
        ? (dataValue as Record<string, unknown>)
        : ({} as Record<string, unknown>);

    const topLies = Object.entries(lieData)
      .map(([api, reasons]) => ({
        api,
        reasons: Array.isArray(reasons)
          ? reasons.filter((reason): reason is string => typeof reason === 'string')
          : [],
      }))
      .sort((a, b) => b.reasons.length - a.reasons.length)
      .slice(0, 5);

    // Legacy CreepJS builds put a score on the fingerprint itself or in a
    // nested `trust` object; support both without assuming either exists.
    const trustValue = fp['trust'];
    const nestedTrustScore =
      trustValue && typeof trustValue === 'object'
        ? asNumber((trustValue as Record<string, unknown>)['score'])
        : null;

    const headlessValue = fp['headless'];
    const headless =
      headlessValue && typeof headlessValue === 'object'
        ? (headlessValue as Record<string, unknown>)
        : null;

    return {
      trustScore: asNumber(fp['trustScore']) ?? nestedTrustScore,
      totalLies: asNumber(lies['totalLies']) ?? 0,
      liedApiCount: Object.keys(lieData).length,
      topLies,
      headlessRatings: headless
        ? {
            likeHeadless: asNumber(headless['likeHeadlessRating']),
            headless: asNumber(headless['headlessRating']),
            stealth: asNumber(headless['stealthRating']),
          }
        : null,
      webdriver: Boolean(navigator.webdriver),
      hardwareConcurrency:
        typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : null,
      deviceMemory: asNumber((navigator as unknown as { deviceMemory?: unknown }).deviceMemory),
      languages: Array.isArray(navigator.languages) ? navigator.languages.join(',') : '',
    };
  });

  console.log('');
  console.log('================ CreepJS result ================');
  console.log(`mode            : ${label}`);
  console.log(`page            : ${tabPage.url()}`);
  console.log(
    `trust score     : ${metrics.trustScore === null ? '(not exposed by this CreepJS build)' : metrics.trustScore}`
  );
  console.log(`total lies      : ${metrics.totalLies}`);
  console.log(`lied API count  : ${metrics.liedApiCount}`);
  console.log(`headless ratings: ${JSON.stringify(metrics.headlessRatings)}`);
  console.log(`navigator.webdriver: ${metrics.webdriver}`);
  console.log(
    `hardwareConcurrency: ${metrics.hardwareConcurrency} | deviceMemory: ${metrics.deviceMemory} | languages: ${metrics.languages}`
  );
  console.log('top lies:');
  for (const lie of metrics.topLies) {
    console.log(`  - ${lie.api}: ${lie.reasons.join(', ') || '(no detail)'}`);
  }
  console.log('================================================');

  // The page only counts as a real CreepJS run if it produced a fingerprint.
  expect(await tabPage.title()).toBe('CreepJS');

  if (metrics.trustScore !== null) {
    expect(
      metrics.trustScore,
      `CreepJS trust score ${metrics.trustScore} is below the ${MIN_TRUST_SCORE} threshold`
    ).toBeGreaterThanOrEqual(MIN_TRUST_SCORE);
  } else {
    // Current live build: no trust score, so the lie ledger is the honesty
    // signal. Keep the baseline from regressing.
    expect(
      metrics.totalLies,
      `[${label}] CreepJS reported ${metrics.totalLies} lies (${metrics.liedApiCount} APIs), above the ${ceiling} ceiling`
    ).toBeLessThanOrEqual(ceiling);
  }
}
