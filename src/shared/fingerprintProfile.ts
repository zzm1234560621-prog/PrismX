import type { CountryLocaleProfile } from './countryLocale';

export interface UserAgentBrandVersion {
  brand: string;
  version: string;
}

export interface UserAgentMetadata {
  brands: UserAgentBrandVersion[];
  fullVersionList: UserAgentBrandVersion[];
  fullVersion: string;
  platform: 'Windows' | 'macOS' | 'Linux';
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

export interface FingerprintDeriveOptions {
  osOverride?: 'host' | 'win' | 'mac' | 'linux';
  ultimateStealth?: boolean;
}

export interface TabFingerprintProfile {
  seed: number;
  userAgent: string;
  platform: string;
  osFamily: 'win' | 'mac' | 'linux';
  hardwareConcurrency: number;
  deviceMemory: number;
  webglVendor: string;
  webglRenderer: string;
  locale: string;
  acceptLanguage: string;
  timezone?: string;
  ultimateStealth: boolean;
  userAgentMetadata: UserAgentMetadata;
  secChUa: string;
  secChUaFullVersionList: string;
  secChUaPlatform: string;
  secChUaMobile: string;
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  /** When explicitly `false` the canvas noise perturbation is skipped. */
  canvasNoise?: boolean;
}

interface GpuProfile {
  vendor: string;
  renderer: string;
}

const CHROME_FALLBACK_MAJOR = '134';
const CHROME_FALLBACK_FULL = '134.0.6998.165';

/**
 * Derives the spoofed Chrome version from the Chromium build actually embedded
 * in the runtime (Electron exposes it as `process.versions.chrome`), so the
 * user agent and Client Hints never claim a stale engine version. Falls back to
 * the last known-good stable build when the runtime does not expose one.
 */
function resolveRuntimeChromeVersion(): string | null {
  try {
    if (typeof process === 'undefined' || !process || !process.versions) return null;
    const raw = process.versions.chrome;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^\d+\.\d+/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

const CHROME_FULL = resolveRuntimeChromeVersion() || CHROME_FALLBACK_FULL;
const CHROME_MAJOR = CHROME_FULL.split('.')[0] || CHROME_FALLBACK_MAJOR;

const CHROME_BRANDS: UserAgentBrandVersion[] = [
  { brand: 'Chromium', version: CHROME_MAJOR },
  { brand: 'Not:A-Brand', version: '24' },
  { brand: 'Google Chrome', version: CHROME_MAJOR },
];

const CHROME_FULL_VERSION_LIST: UserAgentBrandVersion[] = [
  { brand: 'Chromium', version: CHROME_FULL },
  { brand: 'Not:A-Brand', version: '24.0.0.0' },
  { brand: 'Google Chrome', version: CHROME_FULL },
];

const HARDWARE_CONCURRENCY_OPTIONS = [4, 8, 12, 16];
const DEVICE_MEMORY_OPTIONS = [8, 16];

const USER_AGENTS: Record<'win' | 'mac' | 'linux', string> = {
  win: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
  mac: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
  linux: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
};

const PLATFORMS: Record<'win' | 'mac' | 'linux', string> = {
  win: 'Win32',
  mac: 'MacIntel',
  linux: 'Linux x86_64',
};

const OS_METADATA: Record<
  'win' | 'mac' | 'linux',
  { platform: 'Windows' | 'macOS' | 'Linux'; platformVersion: string; architecture: string }
> = {
  win: { platform: 'Windows', platformVersion: '15.0.0', architecture: 'x86' },
  mac: { platform: 'macOS', platformVersion: '14.6.1', architecture: 'arm' },
  linux: { platform: 'Linux', platformVersion: '6.8.0', architecture: 'x86' },
};

const GPU_PROFILES: Record<'win' | 'mac' | 'linux', GpuProfile[]> = {
  mac: [
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)',
    },
  ],
  win: [
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer:
        'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer:
        'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer:
        'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer:
        'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
  ],
  linux: [
    {
      vendor: 'Google Inc. (Intel)',
      renderer:
        'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer:
        'ANGLE (AMD, AMD Radeon RX 6600 (RADV NAVI23), Vulkan 1.3.0)',
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer:
        'ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2), OpenGL 4.6)',
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer:
        'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 (NVK), Vulkan 1.3.0)',
    },
  ],
};

/** FNV-1a 32-bit hash. */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function resolveOsFamily(hostPlatform: NodeJS.Platform): 'win' | 'mac' | 'linux' {
  if (hostPlatform === 'darwin') return 'mac';
  if (hostPlatform === 'linux') return 'linux';
  return 'win';
}

function formatBrandHeader(brands: UserAgentBrandVersion[]): string {
  return brands.map((entry) => `"${entry.brand}";v="${entry.version}"`).join(', ');
}

function roundCoord(value: number): number {
  return Math.round(value * 100000) / 100000;
}

/**
 * Derives a stable, plausible desktop fingerprint for a browser partition.
 * The same partition always produces the same seed (and therefore the same
 * hardware / GPU / canvas / audio / geolocation profile), while different
 * partitions differ.
 */
export function deriveFingerprintProfile(
  partition: string,
  localeProfile: CountryLocaleProfile | null,
  hostPlatform: NodeJS.Platform = process.platform,
  options?: FingerprintDeriveOptions,
): TabFingerprintProfile {
  const seedInput = partition || 'default';
  let seed = fnv1a32(seedInput);
  if (seed === 0) seed = 1;

  const osFamily =
    options?.osOverride && options.osOverride !== 'host'
      ? options.osOverride
      : resolveOsFamily(hostPlatform);
  const ultimateStealth = Boolean(options?.ultimateStealth);
  // GPU model and CPU core count are intentionally drawn from separate bit
  // slices of the seed. Sharing `seed % 4` made the two dimensions perfectly
  // correlated, so every machine with a given GPU also reported one specific
  // core count - a pattern real hardware does not have.
  const gpu = GPU_PROFILES[osFamily][seed % GPU_PROFILES[osFamily].length];
  const osMeta = OS_METADATA[osFamily];

  const userAgentMetadata: UserAgentMetadata = {
    brands: CHROME_BRANDS.map((b) => ({ ...b })),
    fullVersionList: CHROME_FULL_VERSION_LIST.map((b) => ({ ...b })),
    fullVersion: CHROME_FULL,
    platform: osMeta.platform,
    platformVersion: osMeta.platformVersion,
    architecture: osMeta.architecture,
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };

  let latitude: number | undefined;
  let longitude: number | undefined;
  let accuracy: number | undefined;
  if (
    localeProfile &&
    typeof localeProfile.latitude === 'number' &&
    Number.isFinite(localeProfile.latitude) &&
    typeof localeProfile.longitude === 'number' &&
    Number.isFinite(localeProfile.longitude)
  ) {
    const latOffset = ((seed % 401) - 200) / 10000;
    const lngOffset = (((seed >>> 9) % 401) - 200) / 10000;
    latitude = roundCoord(Math.max(-89.9, Math.min(89.9, localeProfile.latitude + latOffset)));
    longitude = roundCoord(Math.max(-179.9, Math.min(179.9, localeProfile.longitude + lngOffset)));
    accuracy = 65;
  }

  return {
    seed,
    userAgent: USER_AGENTS[osFamily],
    platform: PLATFORMS[osFamily],
    osFamily,
    hardwareConcurrency:
      HARDWARE_CONCURRENCY_OPTIONS[(seed >>> 3) % HARDWARE_CONCURRENCY_OPTIONS.length],
    deviceMemory:
      DEVICE_MEMORY_OPTIONS[(seed >>> 8) % DEVICE_MEMORY_OPTIONS.length],
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    locale: localeProfile?.locale || 'en-US',
    acceptLanguage: localeProfile?.acceptLanguage || 'en-US,en;q=0.9',
    timezone: localeProfile?.timezone,
    ultimateStealth,
    userAgentMetadata,
    secChUa: formatBrandHeader(CHROME_BRANDS),
    secChUaFullVersionList: formatBrandHeader(CHROME_FULL_VERSION_LIST),
    secChUaPlatform: `"${osMeta.platform}"`,
    secChUaMobile: '?0',
    latitude,
    longitude,
    accuracy,
  };
}

function buildChromeMaskSnippet(chromeHintsJson: string): string {
  return `
  try {
    var existingChrome = (typeof window.chrome === 'object' && window.chrome !== null) ? window.chrome : {};
    var ensureProp = function (obj, key, val) {
      if (!(key in obj)) {
        Object.defineProperty(obj, key, { configurable: true, enumerable: true, writable: true, value: val });
      }
    };
    ensureProp(existingChrome, 'app', {
      isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      getDetails: maskAsNative(function getDetails() { return null; }, 'getDetails'),
      getIsInstalled: maskAsNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
      runningState: maskAsNative(function runningState() { return 'cannot_run'; }, 'runningState'),
    });
    ensureProp(existingChrome, 'csi', maskAsNative(function csi() {
      return { onloadT: Date.now(), pageT: typeof performance !== 'undefined' ? performance.now() : 0, startE: Date.now(), tran: 15 };
    }, 'csi'));
    ensureProp(existingChrome, 'loadTimes', maskAsNative(function loadTimes() {
      var nowSec = Date.now() / 1000;
      return {
        requestTime: nowSec,
        startLoadTime: nowSec,
        commitLoadTime: nowSec,
        finishDocumentLoadTime: nowSec,
        finishLoadTime: nowSec,
        firstPaintTime: nowSec,
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2',
      };
    }, 'loadTimes'));
    ensureProp(existingChrome, 'runtime', {
      OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
      OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
      PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
      PlatformNaclArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
      PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
      RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
    });
    if (window.chrome !== existingChrome) {
      Object.defineProperty(window, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: existingChrome,
      });
    }
  } catch (e) {}
  try {
    var hintMeta = ${chromeHintsJson};
    if (hintMeta && typeof navigator !== 'undefined' && navigator.userAgentData) {
      var curUad = navigator.userAgentData;
      var hasChromeBrand = Array.isArray(curUad.brands) && curUad.brands.some(function (b) { return b && b.brand === 'Google Chrome'; });
      if (!hasChromeBrand && typeof curUad.getHighEntropyValues === 'function') {
        var normBrands = hintMeta.brands.map(function (b) { return { brand: b.brand, version: b.version }; });
        var normFull = hintMeta.fullVersionList.map(function (b) { return { brand: b.brand, version: b.version }; });
        var wrappedUad = {
          brands: normBrands,
          mobile: Boolean(curUad.mobile),
          platform: curUad.platform || 'Windows',
          getHighEntropyValues: maskAsNative(function getHighEntropyValues(hints) {
            return curUad.getHighEntropyValues(hints).then(function (vals) {
              var next = Object.assign({}, vals);
              if (Array.isArray(next.brands)) next.brands = normBrands.slice();
              if (Array.isArray(next.fullVersionList)) next.fullVersionList = normFull.slice();
              if (typeof next.uaFullVersion === 'string') next.uaFullVersion = hintMeta.fullVersion;
              return next;
            });
          }, 'getHighEntropyValues'),
          toJSON: maskAsNative(function toJSON() {
            return { brands: normBrands.slice(), mobile: Boolean(curUad.mobile), platform: curUad.platform || 'Windows' };
          }, 'toJSON'),
        };
        Object.defineProperty(Navigator.prototype, 'userAgentData', {
          configurable: true,
          enumerable: true,
          get: maskAsNative(function () { return wrappedUad; }, 'get userAgentData'),
        });
      }
    }
  } catch (e) {}`;
}

export function sanitizeChromeUserAgent(rawUa: string, chromeVersion?: string): string {
  const ver =
    typeof chromeVersion === 'string' && /^\d+\.\d+/.test(chromeVersion.trim())
      ? chromeVersion.trim()
      : CHROME_FULL;
  const cleaned = String(rawUa || '')
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*(?:prismx|multiroute-browser)\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned || !/Chrome\/\d+/i.test(cleaned)) {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
  }
  return cleaned;
}

export function buildStandardChromeClientHints(chromeVersion?: string): {
  secChUa: string;
  secChUaFullVersionList: string;
  brands: UserAgentBrandVersion[];
  fullVersionList: UserAgentBrandVersion[];
  fullVersion: string;
} {
  const full =
    typeof chromeVersion === 'string' && /^\d+\.\d+/.test(chromeVersion.trim())
      ? chromeVersion.trim()
      : CHROME_FULL;
  const major = full.split('.')[0] || CHROME_MAJOR;
  const brands: UserAgentBrandVersion[] = [
    { brand: 'Chromium', version: major },
    { brand: 'Not:A-Brand', version: '24' },
    { brand: 'Google Chrome', version: major },
  ];
  const fullVersionList: UserAgentBrandVersion[] = [
    { brand: 'Chromium', version: full },
    { brand: 'Not:A-Brand', version: '24.0.0.0' },
    { brand: 'Google Chrome', version: full },
  ];
  return {
    secChUa: formatBrandHeader(brands),
    secChUaFullVersionList: formatBrandHeader(fullVersionList),
    brands,
    fullVersionList,
    fullVersion: full,
  };
}

const TWO_LEVEL_SLD = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'sch', 'me']);

function extractSiteKey(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    return host;
  }
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  if (parts.length >= 3 && parts[parts.length - 1].length === 2 && TWO_LEVEL_SLD.has(parts[parts.length - 2])) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

export function isSameSiteUrl(fromUrl: string, toUrl: string): boolean {
  try {
    const a = new URL(fromUrl);
    const b = new URL(toUrl);
    if ((a.protocol !== 'http:' && a.protocol !== 'https:') || (b.protocol !== 'http:' && b.protocol !== 'https:')) {
      return false;
    }
    const keyA = extractSiteKey(a.hostname);
    const keyB = extractSiteKey(b.hostname);
    return Boolean(keyA && keyA === keyB);
  } catch {
    return false;
  }
}

/**
 * Lightweight main-world Chrome baseline injected even when Ultimate Stealth is
 * off, so standard tabs do not leak Electron/webdriver clues on normal websites.
 */
export function buildChromeBaselineScript(chromeVersion?: string): string {
  const hints = buildStandardChromeClientHints(chromeVersion);
  const hintsJson = JSON.stringify({
    brands: hints.brands,
    fullVersionList: hints.fullVersionList,
    fullVersion: hints.fullVersion,
  });

  return `(function () {
  'use strict';
  if (window.__prismxFpApplied || window.__prismxChromeBaseline) return;
  window.__prismxChromeBaseline = true;

  var nativeStrings = typeof WeakMap === 'function' ? new WeakMap() : null;
  var origFnToString = Function.prototype.toString;
  function maskAsNative(fn, nativeName) {
    if (typeof fn !== 'function') return fn;
    var label = nativeName ? 'function ' + nativeName + '() { [native code] }' : 'function () { [native code] }';
    try {
      if (nativeStrings) nativeStrings.set(fn, label);
    } catch (e) {}
    return fn;
  }
  // Measurements (tests/e2e/creepjs.spec.ts) show that replacing
  // Function.prototype.toString is the loudest tell in the whole baseline:
  // CreepJS flags ~197 APIs as lying almost entirely because every other
  // probe's toString stops looking native. Masking is kept behind this switch
  // instead of being applied globally — the Chromium-shaped values below are
  // worth more than a native-looking toString on a handful of functions.
  var MASK_NATIVE_STRINGS = false;
  if (MASK_NATIVE_STRINGS) {
    try {
      var patchedToString = maskAsNative(function toString() {
        if (nativeStrings && nativeStrings.has(this)) {
          return nativeStrings.get(this);
        }
        return origFnToString.apply(this, arguments);
      }, 'toString');
      Object.defineProperty(Function.prototype, 'toString', {
        configurable: true,
        writable: true,
        enumerable: false,
        value: patchedToString,
      });
    } catch (e) {}
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.webdriver) {
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        configurable: true,
        enumerable: true,
        get: maskAsNative(function () { return false; }, 'get webdriver'),
      });
    }
  } catch (e) {}
  ${buildChromeMaskSnippet(hintsJson)}
})();`;
}

/**
 * Builds a self-contained, idempotent injection script that patches the
 * navigator, Client Hints, automation flags, WebGL, canvas, audio, battery,
 * mediaDevices, and DOMRect surfaces of a page. Noise is derived from the
 * profile seed only, so the same partition yields consistent results on every
 * reload while different partitions yield different hashes.
 */
export function buildFingerprintInjectionScript(profile: TabFingerprintProfile): string {
  const embedded = JSON.stringify(profile);

  return `(function () {
  'use strict';
  if (window.__prismxFpApplied) return;
  window.__prismxFpApplied = true;

  var profile = ${embedded};
  var seed = (profile.seed >>> 0) || 1;
  var meta = profile.userAgentMetadata || {};

  // Native Function.prototype.toString masking so patched APIs look built-in.
  var nativeStrings = typeof WeakMap === 'function' ? new WeakMap() : null;
  var origFnToString = Function.prototype.toString;
  function maskAsNative(fn, nativeName) {
    if (typeof fn !== 'function') return fn;
    var label = nativeName ? 'function ' + nativeName + '() { [native code] }' : 'function () { [native code] }';
    try {
      if (nativeStrings) nativeStrings.set(fn, label);
    } catch (e) {}
    return fn;
  }
  // Global Function.prototype.toString masking. Off by default for the same
  // reason as in buildChromeBaselineScript(): it makes every *unrelated* API in
  // the page look tampered with, so one global patch costs far more lies than
  // it saves. Measured: 289 lies / 198 APIs with it on (see creepjs.spec.ts).
  var MASK_NATIVE_STRINGS = false;
  if (MASK_NATIVE_STRINGS) {
    try {
      var patchedToString = maskAsNative(function toString() {
        if (nativeStrings && nativeStrings.has(this)) {
          return nativeStrings.get(this);
        }
        return origFnToString.apply(this, arguments);
      }, 'toString');
      Object.defineProperty(Function.prototype, 'toString', {
        configurable: true,
        writable: true,
        enumerable: false,
        value: patchedToString,
      });
    } catch (e) {}
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function defineNavigatorGetter(prop, getter) {
    var wrapped = maskAsNative(getter, 'get ' + prop);
    var descriptor = { configurable: true, enumerable: true, get: wrapped };
    try {
      Object.defineProperty(Navigator.prototype, prop, descriptor);
      return;
    } catch (e) {}
    try {
      Object.defineProperty(navigator, prop, descriptor);
    } catch (e) {}
  }

  // Strip Playwright/Selenium/CDC automation hints if present.
  try {
    var winKeys = Object.getOwnPropertyNames(window);
    for (var i = 0; i < winKeys.length; i += 1) {
      var k = winKeys[i];
      if (/^cdc_/.test(k) || /^__webdriver/.test(k) || /^__selenium/.test(k) || /^__fxdriver/.test(k)) {
        try { delete window[k]; } catch (e) {}
      }
    }
  } catch (e) {}

  try {
    var primaryLocale = String(profile.locale || 'en-US');
    var parsedLangs = [primaryLocale];
    var seenLangs = {};
    seenLangs[primaryLocale.toLowerCase()] = true;
    var rawAccept = String(profile.acceptLanguage || '');
    if (rawAccept) {
      var parts = rawAccept.split(',');
      for (var pi = 0; pi < parts.length; pi += 1) {
        var tag = parts[pi].split(';')[0].trim();
        if (!tag) continue;
        var lowerTag = tag.toLowerCase();
        if (!seenLangs[lowerTag]) {
          seenLangs[lowerTag] = true;
          parsedLangs.push(tag);
        }
      }
    }
    var baseLang = primaryLocale.split('-')[0];
    if (baseLang && !seenLangs[baseLang.toLowerCase()]) {
      parsedLangs.push(baseLang);
    }
    var languages = Object.freeze(parsedLangs);

    // Deliberately NOT patched any more: on stock Chromium-on-Windows these
    // already return exactly these values, so wrapping them only produced a
    // JS-shaped accessor that fingerprinters flag as tampered ("failed own
    // property / failed descriptor") while changing nothing observable.
    //   webdriver flag        false
    //   Do-Not-Track flag     null
    //   PDF viewer flag       true
    //   vendor string         Google Inc.
    //   max touch points      0
    // The user-agent, platform and client-hint surfaces are set natively by
    // Emulation.setUserAgentOverride (userAgentMetadata + platform) plus
    // WebContents.setUserAgent, so overriding them here again was redundant.
    // The CPU core count is applied natively via
    // Emulation.setHardwareConcurrencyOverride in TabManager, because a
    // replaced accessor is itself the thing detectors look for. Only surfaces
    // with no CDP equivalent stay in this script.
    // The language list stays here on purpose: setUserAgentOverride only
    // accepts the raw Accept-Language header and passes its q-values straight
    // into the array, so two wrappers beat a value no real browser produces.
    defineNavigatorGetter('deviceMemory', function () { return profile.deviceMemory; });
    defineNavigatorGetter('language', function () { return profile.locale; });
    defineNavigatorGetter('languages', function () { return languages; });

    if (meta && meta.brands) {
      var frozenBrands = Object.freeze(
        meta.brands.map(function (b) { return Object.freeze({ brand: b.brand, version: b.version }); })
      );
      var frozenFullList = Object.freeze(
        (meta.fullVersionList || meta.brands).map(function (b) {
          return Object.freeze({ brand: b.brand, version: b.version });
        })
      );
      var uaDataObj = {
        brands: frozenBrands,
        mobile: Boolean(meta.mobile),
        platform: String(meta.platform || 'Windows'),
        toJSON: maskAsNative(function toJSON() {
          return {
            brands: frozenBrands,
            mobile: Boolean(meta.mobile),
            platform: String(meta.platform || 'Windows'),
          };
        }, 'toJSON'),
        getHighEntropyValues: maskAsNative(function getHighEntropyValues(hints) {
          var result = {
            brands: frozenBrands,
            mobile: Boolean(meta.mobile),
            platform: String(meta.platform || 'Windows'),
          };
          if (Array.isArray(hints)) {
            for (var hi = 0; hi < hints.length; hi += 1) {
              var hint = hints[hi];
              if (hint === 'architecture') result.architecture = String(meta.architecture || 'x86');
              else if (hint === 'bitness') result.bitness = String(meta.bitness || '64');
              else if (hint === 'fullVersionList') result.fullVersionList = frozenFullList;
              else if (hint === 'model') result.model = String(meta.model || '');
              else if (hint === 'platformVersion') result.platformVersion = String(meta.platformVersion || '15.0.0');
              else if (hint === 'uaFullVersion') result.uaFullVersion = String(meta.fullVersion || '134.0.6998.165');
              else if (hint === 'wow64') result.wow64 = Boolean(meta.wow64);
            }
          }
          return Promise.resolve(result);
        }, 'getHighEntropyValues'),
      };
      defineNavigatorGetter('userAgentData', function () { return uaDataObj; });
    }
  } catch (e) {}

  // Single source of truth for window.chrome. Previously a bare stub was
  // installed here and the richer object was defined again at the bottom of the
  // Ultimate Stealth block; both used 'if (!(key in obj))', so the stub's keys
  // short-circuited the complete app/csi/loadTimes/runtime shape and Ultimate
  // Stealth ended up with the minimal version. One installer now owns the whole
  // surface and, in Ultimate Stealth mode, force-upgrades (merging into) any
  // pre-existing object instead of trusting it to be complete.
  function installChromeSurface(force) {
    try {
      var chromeObj = (typeof window.chrome === 'object' && window.chrome !== null) ? window.chrome : {};
      var defineChromeValue = function (target, key, value) {
        try {
          Object.defineProperty(target, key, {
            configurable: true,
            enumerable: true,
            writable: true,
            value: value,
          });
        } catch (e) {
          try { target[key] = value; } catch (e2) {}
        }
      };
      // When 'force' is off we only fill genuinely missing keys. When it is on
      // we merge missing members into pre-existing objects (keeping native
      // members such as runtime.connect) and replace non-object stubs.
      var installEntry = function (key, value) {
        try {
          var current = chromeObj[key];
          var canMerge =
            Boolean(force) &&
            current !== null &&
            typeof current === 'object' &&
            typeof current !== 'function' &&
            value !== null &&
            typeof value === 'object' &&
            typeof value !== 'function';
          if (canMerge) {
            for (var mk in value) {
              if (Object.prototype.hasOwnProperty.call(value, mk)) {
                defineChromeValue(current, mk, value[mk]);
              }
            }
            return;
          }
          if (force || !(key in chromeObj)) defineChromeValue(chromeObj, key, value);
        } catch (e) {}
      };
      var noop = maskAsNative(function () {}, '');
      installEntry('app', {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: maskAsNative(function getDetails() { return null; }, 'getDetails'),
        getIsInstalled: maskAsNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
        runningState: maskAsNative(function runningState() { return 'cannot_run'; }, 'runningState'),
      });
      installEntry('csi', maskAsNative(function csi() {
        return { onloadT: Date.now(), pageT: typeof performance !== 'undefined' ? performance.now() : 0, startE: Date.now(), tran: 15 };
      }, 'csi'));
      installEntry('loadTimes', maskAsNative(function loadTimes() {
        var nowSec = Date.now() / 1000;
        return {
          requestTime: nowSec,
          startLoadTime: nowSec,
          commitLoadTime: nowSec,
          finishDocumentLoadTime: nowSec,
          finishLoadTime: nowSec,
          firstPaintTime: nowSec,
          firstPaintAfterLoadTime: 0,
          navigationType: 'Other',
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
          npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false,
          connectionInfo: 'h2',
        };
      }, 'loadTimes'));
      installEntry('runtime', {
        id: undefined,
        connect: noop,
        sendMessage: noop,
        OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
        OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
        PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformNaclArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
        RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
      });
      if (window.chrome !== chromeObj) {
        Object.defineProperty(window, 'chrome', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: chromeObj,
        });
      }
    } catch (e) {}
  }
  installChromeSurface(Boolean(profile.ultimateStealth));

  // Standard Chrome PDF Viewer plugins/mimeTypes fallback if empty.
  try {
    if (navigator.plugins && navigator.plugins.length === 0) {
      var pdfNames = [
        'PDF Viewer',
        'Chrome PDF Viewer',
        'Chromium PDF Viewer',
        'Microsoft Edge PDF Viewer',
        'WebKit built-in PDF',
      ];
      var fakeMime = {
        type: 'application/pdf',
        suffixes: 'pdf',
        description: 'Portable Document Format',
      };
      var fakePlugins = pdfNames.map(function (name) {
        return {
          name: name,
          filename: 'internal-pdf-viewer',
          description: 'Portable Document Format',
          length: 1,
          0: fakeMime,
        };
      });
      fakeMime.enabledPlugin = fakePlugins[0];
      fakePlugins.item = maskAsNative(function item(idx) { return fakePlugins[idx] || null; }, 'item');
      fakePlugins.namedItem = maskAsNative(function namedItem(n) {
        for (var idx = 0; idx < fakePlugins.length; idx += 1) {
          if (fakePlugins[idx].name === n) return fakePlugins[idx];
        }
        return null;
      }, 'namedItem');
      fakePlugins.refresh = maskAsNative(function refresh() {}, 'refresh');
      defineNavigatorGetter('plugins', function () { return fakePlugins; });
      var fakeMimes = [fakeMime];
      fakeMimes.item = maskAsNative(function item(idx) { return fakeMimes[idx] || null; }, 'item');
      fakeMimes.namedItem = maskAsNative(function namedItem(t) { return t === 'application/pdf' ? fakeMime : null; }, 'namedItem');
      defineNavigatorGetter('mimeTypes', function () { return fakeMimes; });
    }
  } catch (e) {}

  // Deterministic sparse canvas noise: at most 16 pixels, +/-1 on one channel.
  function perturbImageData(data, width, height) {
    try {
      if (profile.canvasNoise === false) return;
      if (!data || !data.length || !width || !height) return;
      var pixelCount = width * height;
      if (!pixelCount) return;
      var mixed = ((seed ^ Math.imul(pixelCount >>> 0, 2654435761)) >>> 0);
      var rand = mulberry32(mixed);
      var count = Math.min(16, pixelCount);
      var used = [];
      var made = 0;
      var guard = 0;
      while (made < count && guard < count * 8) {
        guard += 1;
        var pixel = Math.floor(rand() * pixelCount);
        if (used.indexOf(pixel) !== -1) continue;
        used.push(pixel);
        var channel = Math.floor(rand() * 3);
        var index = pixel * 4 + channel;
        if (index >= data.length) continue;
        var delta = rand() < 0.5 ? -1 : 1;
        var value = data[index] + delta;
        if (value < 0) value = 0;
        else if (value > 255) value = 255;
        data[index] = value;
        made += 1;
      }
    } catch (e) {}
  }

  var originalGetImageData = typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype.getImageData;
  var originalToDataURL = typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype.toDataURL;
  var originalToBlob = typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype.toBlob;

  function cloneWithNoise(source, width, height) {
    var temp = document.createElement('canvas');
    temp.width = width;
    temp.height = height;
    var ctx = temp.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    var imageData = originalGetImageData.call(ctx, 0, 0, width, height);
    perturbImageData(imageData.data, width, height);
    ctx.putImageData(imageData, 0, 0);
    return temp;
  }

  try {
    if (originalGetImageData) {
      CanvasRenderingContext2D.prototype.getImageData = maskAsNative(function getImageData() {
        // Short-circuit before any readback when the profile disables canvas
        // noise: skip perturbImageData entirely instead of reading pixels back.
        if (profile.canvasNoise === false) {
          return originalGetImageData.apply(this, arguments);
        }
        var imageData = originalGetImageData.apply(this, arguments);
        try {
          perturbImageData(imageData.data, imageData.width, imageData.height);
        } catch (e) {}
        return imageData;
      }, 'getImageData');
    }
  } catch (e) {}

  try {
    if (originalToDataURL) {
      HTMLCanvasElement.prototype.toDataURL = maskAsNative(function toDataURL() {
        // No-noise profiles must not pay for the offscreen clone/drawImage/
        // getImageData/putImageData round trip.
        if (profile.canvasNoise === false) {
          return originalToDataURL.apply(this, arguments);
        }
        try {
          var width = this.width;
          var height = this.height;
          if (width > 0 && height > 0) {
            var temp = cloneWithNoise(this, width, height);
            if (temp) return originalToDataURL.apply(temp, arguments);
          }
        } catch (e) {}
        return originalToDataURL.apply(this, arguments);
      }, 'toDataURL');
    }
  } catch (e) {}

  try {
    if (originalToBlob) {
      HTMLCanvasElement.prototype.toBlob = maskAsNative(function toBlob() {
        if (profile.canvasNoise === false) {
          return originalToBlob.apply(this, arguments);
        }
        try {
          var width = this.width;
          var height = this.height;
          if (width > 0 && height > 0) {
            var temp = cloneWithNoise(this, width, height);
            if (temp) return originalToBlob.apply(temp, arguments);
          }
        } catch (e) {}
        return originalToBlob.apply(this, arguments);
      }, 'toBlob');
    }
  } catch (e) {}

  function patchGetParameter(Ctor) {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    var original = Ctor.prototype.getParameter;
    Ctor.prototype.getParameter = maskAsNative(function getParameter(parameter) {
      try {
        if (parameter === 37445 || parameter === 7936) return profile.webglVendor;
        if (parameter === 37446 || parameter === 7937) return profile.webglRenderer;
      } catch (e) {}
      return original.apply(this, arguments);
    }, 'getParameter');
  }

  try {
    patchGetParameter(window.WebGLRenderingContext);
  } catch (e) {}
  try {
    patchGetParameter(window.WebGL2RenderingContext);
  } catch (e) {}

  // Deterministic AudioBuffer noise (stable per partition seed, idempotent per
  // (buffer, channel) pair). A plain WeakSet keyed only by the buffer skipped
  // every channel after the first, so stereo buffers leaked an untouched
  // right channel; tracking a Set of channel indices keeps both channels
  // perturbed exactly once, in a consistent way.
  try {
    if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype && typeof AudioBuffer.prototype.getChannelData === 'function') {
      var perturbedChannels = typeof WeakMap === 'function' ? new WeakMap() : null;
      var origGetChannelData = AudioBuffer.prototype.getChannelData;
      AudioBuffer.prototype.getChannelData = maskAsNative(function getChannelData(channel) {
        var samples = origGetChannelData.apply(this, arguments);
        try {
          if (samples && samples.length > 0) {
            var channelIndex = typeof channel === 'number' ? channel : 0;
            var patched = perturbedChannels ? perturbedChannels.get(this) : null;
            if (patched && patched.has(channelIndex)) return samples;
            if (perturbedChannels) {
              if (!patched) {
                patched = new Set();
                perturbedChannels.set(this, patched);
              }
              patched.add(channelIndex);
            }
            var audioRand = mulberry32((seed ^ 0x9e3779b9) >>> 0);
            var step = Math.max(1, Math.floor(samples.length / 8));
            for (var pos = 0; pos < samples.length; pos += step) {
              samples[pos] = samples[pos] + (audioRand() < 0.5 ? -1e-6 : 1e-6);
            }
          }
        } catch (e) {}
        return samples;
      }, 'getChannelData');
    }
  } catch (e) {}

  if (profile.ultimateStealth) {
    // Battery API is NOT patched: a desktop on AC power already reports
    // { charging: true, level: 1, chargingTime: 0 } natively, so the fake below
    // was a no-op that fingerprinters still flagged as a JS wrapper.

    // Sanitize MediaDevices labels & deviceIds so real hardware is never exposed.
    try {
      if (typeof MediaDevices !== 'undefined' && MediaDevices.prototype && typeof MediaDevices.prototype.enumerateDevices === 'function') {
        var devRand = mulberry32((seed ^ 0x517cc1b7) >>> 0);
        var hexId = function (len) {
          var out = '';
          while (out.length < len) {
            out += Math.floor(devRand() * 0x100000000).toString(16).padStart(8, '0');
          }
          return out.slice(0, len);
        };
        var sanitizedGroup = hexId(64);
        var sanitizedDevices = Object.freeze([
          { deviceId: 'default', kind: 'audioinput', label: '', groupId: sanitizedGroup, toJSON: function () { return this; } },
          { deviceId: 'default', kind: 'audiooutput', label: '', groupId: sanitizedGroup, toJSON: function () { return this; } },
          { deviceId: hexId(64), kind: 'videoinput', label: '', groupId: hexId(64), toJSON: function () { return this; } },
        ]);
        MediaDevices.prototype.enumerateDevices = maskAsNative(function enumerateDevices() {
          return Promise.resolve(sanitizedDevices.slice());
        }, 'enumerateDevices');
      }
    } catch (e) {}

    // Element rect measurement is NOT patched any more either. The sub-pixel
    // jitter was trivially detectable (it made every DOMRect differ from the
    // value the page's own layout produced) and actively risky, since real
    // sites measure elements for positioning and hit-testing. It bought nothing
    // that canvas/audio noise does not already cover.

    // Mask Windows-exclusive probe fonts and synthesize standard desktop Linux fonts
    // when emulating desktop Linux so Whoer / FingerprintJS report "Fonts: Linux"
    // under "OS: Linux" while leaving sans-serif/serif/monospace text rendering intact.
    try {
      if (profile.osFamily === 'linux' && typeof document !== 'undefined') {
        var winExclusiveFonts = [
          'Arial', 'Arial Black', 'Arial Narrow', 'Arial Unicode MS',
          'Bahnschrift', 'Batang', 'BatangChe', 'Book Antiqua', 'Bookman Old Style',
          'Calibri', 'Calibri Light', 'Cambria', 'Cambria Math', 'Candara',
          'Candara Light', 'Cascadia Code', 'Cascadia Mono', 'Century',
          'Century Gothic', 'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel',
          'Corbel Light', 'Courier', 'Courier New', 'DengXian', 'DFKai-SB',
          'Dotum', 'DotumChe', 'Ebrima', 'FangSong', 'Fixedsys',
          'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Garamond', 'Georgia',
          'Gulim', 'GulimChe', 'Gungsuh', 'Haettenschweiler',
          'HoloLens MDL2 Assets', 'Impact', 'Ink Free', 'Javanese Text', 'KaiTi',
          'Leelawadee UI', 'Lucida Bright', 'Lucida Calligraphy', 'Lucida Console',
          'Lucida Fax', 'Lucida Handwriting', 'Lucida Sans', 'Lucida Sans Unicode',
          'Malgun Gothic', 'Marlett', 'Meiryo', 'Meiryo UI', 'Microsoft Himalaya',
          'Microsoft JhengHei', 'Microsoft JhengHei UI', 'Microsoft New Tai Lue',
          'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le',
          'Microsoft YaHei', 'Microsoft YaHei UI', 'Microsoft Yi Baiti',
          'MingLiU', 'MingLiU-ExtB', 'PMingLiU', 'PMingLiU-ExtB',
          'Mongolian Baiti', 'Monotype Corsiva', 'MS Gothic', 'MS Mincho',
          'MS PGothic', 'MS PMincho', 'MS Reference Sans Serif', 'MS Sans Serif',
          'MS Serif', 'MS UI Gothic', 'MV Boli', 'Myanmar Text', 'Nirmala UI',
          'NSimSun', 'Palatino Linotype', 'Segoe Fluent Icons', 'Segoe MDL2 Assets',
          'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Black',
          'Segoe UI Emoji', 'Segoe UI Historic', 'Segoe UI Light',
          'Segoe UI Semibold', 'Segoe UI Semilight', 'Segoe UI Symbol',
          'Segoe UI Variable', 'SimHei', 'SimSun', 'SimSun-ExtB', 'Sitka',
          'Sitka Banner', 'Sitka Display', 'Sitka Heading', 'Sitka Small',
          'Sitka Subheading', 'Sitka Text', 'Sylfaen', 'Symbol', 'System',
          'Tahoma', 'Terminal', 'Times New Roman', 'Trebuchet MS', 'Verdana',
          'Webdings', 'Wingdings', 'Wingdings 2', 'Wingdings 3', 'YouYuan',
          'Yu Gothic', 'Yu Gothic UI'
        ];
        var linuxSyntheticFonts = [
          ['DejaVu Sans', 'Verdana'],
          ['DejaVu Serif', 'Georgia'],
          ['DejaVu Sans Mono', 'Consolas'],
          ['Liberation Sans', 'Tahoma'],
          ['Liberation Serif', 'Palatino Linotype'],
          ['Liberation Mono', 'Lucida Console'],
          ['Ubuntu', 'Trebuchet MS'],
          ['Ubuntu Mono', 'Consolas'],
          ['Cantarell', 'Calibri'],
          ['Noto Sans', 'Segoe UI'],
          ['Noto Serif', 'Cambria'],
          ['FreeSans', 'Arial'],
          ['FreeSerif', 'Times New Roman'],
          ['FreeMono', 'Courier New'],
          ['Nimbus Sans', 'Tahoma'],
          ['Nimbus Sans L', 'Tahoma'],
          ['Nimbus Roman', 'Georgia'],
          ['Nimbus Mono L', 'Consolas'],
          ['Droid Sans', 'Trebuchet MS']
        ];
        var maskedFontLookup = {};
        for (var fi = 0; fi < winExclusiveFonts.length; fi += 1) {
          maskedFontLookup[winExclusiveFonts[fi].toLowerCase()] = true;
        }
        var linuxFontLookup = {};
        for (var li = 0; li < linuxSyntheticFonts.length; li += 1) {
          linuxFontLookup[linuxSyntheticFonts[li][0].toLowerCase()] = true;
        }
        var fontCss = winExclusiveFonts
          .map(function (f) {
            return (
              "@font-face{font-family:'" + f + "';font-weight:100 900;font-style:normal;src:local('__prismx_uninstalled_font__');}" +
              "@font-face{font-family:'" + f + "';font-weight:100 900;font-style:italic;src:local('__prismx_uninstalled_font__');}"
            );
          })
          .concat(
            linuxSyntheticFonts.map(function (pair) {
              return (
                "@font-face{font-family:'" + pair[0] + "';font-weight:100 900;font-style:normal;src:local('" + pair[1] + "');}" +
                "@font-face{font-family:'" + pair[0] + "';font-weight:100 900;font-style:italic;src:local('" + pair[1] + "');}"
              );
            })
          )
          .join('');
        var injectFontMaskInto = function (targetDoc) {
          try {
            if (!targetDoc || targetDoc.getElementById('__prismx_font_mask')) return false;
            var rootEl = targetDoc.head || targetDoc.documentElement;
            if (!rootEl) return false;
            var styleEl = targetDoc.createElement('style');
            styleEl.id = '__prismx_font_mask';
            styleEl.textContent = fontCss;
            rootEl.appendChild(styleEl);
            return true;
          } catch (e) {
            return false;
          }
        };
        if (!injectFontMaskInto(document)) {
          try {
            if (typeof MutationObserver === 'function') {
              var fontObserver = new MutationObserver(function () {
                if (injectFontMaskInto(document)) {
                  fontObserver.disconnect();
                }
              });
              fontObserver.observe(document, { childList: true, subtree: true });
            }
          } catch (e) {}
          try {
            if (typeof document.addEventListener === 'function') {
              document.addEventListener('DOMContentLoaded', function () {
                injectFontMaskInto(document);
              }, { once: true });
            }
          } catch (e) {}
        }
        try {
          if (typeof HTMLIFrameElement !== 'undefined' && HTMLIFrameElement.prototype) {
            var origCdDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
            if (origCdDesc && typeof origCdDesc.get === 'function') {
              Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
                configurable: true,
                enumerable: origCdDesc.enumerable,
                get: maskAsNative(function contentDocument() {
                  var doc = origCdDesc.get.call(this);
                  try {
                    if (doc) injectFontMaskInto(doc);
                  } catch (e) {}
                  return doc;
                }, 'get contentDocument'),
              });
            }
            var origCwDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
            if (origCwDesc && typeof origCwDesc.get === 'function') {
              Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
                configurable: true,
                enumerable: origCwDesc.enumerable,
                get: maskAsNative(function contentWindow() {
                  var win = origCwDesc.get.call(this);
                  try {
                    if (win && win.document) injectFontMaskInto(win.document);
                  } catch (e) {}
                  return win;
                }, 'get contentWindow'),
              });
            }
          }
        } catch (e) {}
        var isFontInLookup = function (query, lookupMap) {
          var parts = String(query).toLowerCase().split(',');
          for (var pi = 0; pi < parts.length; pi += 1) {
            var seg = parts[pi].trim();
            var stripped = seg.replace(/^['"]+|['"]+$/g, '');
            if (lookupMap[stripped]) return true;
            var firstQuote = seg.search(/['"]/);
            if (firstQuote !== -1) {
              var quoted = seg.slice(firstQuote).replace(/^['"]+|['"]+$/g, '');
              if (lookupMap[quoted]) return true;
            } else {
              var words = seg.split(' ');
              for (var wi = 0; wi < words.length; wi += 1) {
                var candidate = words.slice(wi).join(' ').trim();
                if (lookupMap[candidate]) return true;
              }
            }
          }
          return false;
        };
        var rewriteCanvasFont = function (fontValue) {
          if (typeof fontValue !== 'string' || !fontValue.trim()) return fontValue;
          var parts = fontValue.split(',');
          var headSeg = parts[0];
          var qIdx = headSeg.search(/['"]/);
          var prefix = '';
          var firstFam = '';
          if (qIdx !== -1) {
            prefix = headSeg.slice(0, qIdx).trim();
            firstFam = headSeg.slice(qIdx).trim();
          } else {
            var tokens = headSeg.trim().split(' ').filter(Boolean);
            var sizeIdx = -1;
            var kwSizes = {
              'xx-small': true, 'x-small': true, 'small': true, 'medium': true,
              'large': true, 'x-large': true, 'xx-large': true, 'xxx-large': true,
              'larger': true, 'smaller': true
            };
            for (var ti = 0; ti < tokens.length; ti += 1) {
              var tk = tokens[ti].toLowerCase();
              var ch = tk.charAt(0);
              if ((ch >= '0' && ch <= '9') || ch === '.' || kwSizes[tk]) {
                sizeIdx = ti;
                if (ti + 1 < tokens.length && tokens[ti + 1] === '/' && ti + 2 < tokens.length) {
                  sizeIdx = ti + 2;
                }
              }
            }
            if (sizeIdx >= 0 && sizeIdx + 1 < tokens.length) {
              prefix = tokens.slice(0, sizeIdx + 1).join(' ');
              firstFam = tokens.slice(sizeIdx + 1).join(' ');
            } else {
              return fontValue;
            }
          }
          if (!prefix || !firstFam) return fontValue;
          var families = [firstFam].concat(parts.slice(1).map(function (p) { return p.trim(); })).filter(Boolean);
          var filtered = [];
          for (var ki = 0; ki < families.length; ki += 1) {
            var famKey = families[ki].replace(/^['"]+|['"]+$/g, '').trim().toLowerCase();
            if (!maskedFontLookup[famKey]) {
              filtered.push(families[ki]);
            }
          }
          if (filtered.length === families.length) return fontValue;
          if (filtered.length === 0) filtered.push('sans-serif');
          return prefix + ' ' + filtered.join(', ');
        };
        var wrapCanvasFontSetter = function (Ctor) {
          try {
            if (!Ctor || !Ctor.prototype) return;
            var desc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'font');
            if (!desc || typeof desc.set !== 'function' || typeof desc.get !== 'function') return;
            var origSet = desc.set;
            var origGet = desc.get;
            Object.defineProperty(Ctor.prototype, 'font', {
              configurable: true,
              enumerable: desc.enumerable,
              get: maskAsNative(function getFont() {
                return origGet.call(this);
              }, 'get font'),
              set: maskAsNative(function setFont(val) {
                var next = val;
                try {
                  next = rewriteCanvasFont(val);
                } catch (e) {
                  next = val;
                }
                return origSet.call(this, next);
              }, 'set font'),
            });
          } catch (e) {}
        };
        wrapCanvasFontSetter(typeof CanvasRenderingContext2D !== 'undefined' ? CanvasRenderingContext2D : null);
        wrapCanvasFontSetter(typeof OffscreenCanvasRenderingContext2D !== 'undefined' ? OffscreenCanvasRenderingContext2D : null);
        try {
          if (typeof FontFaceSet !== 'undefined' && FontFaceSet.prototype && typeof FontFaceSet.prototype.check === 'function') {
            var origFontsCheck = FontFaceSet.prototype.check;
            FontFaceSet.prototype.check = maskAsNative(function check(font) {
              try {
                if (typeof font === 'string') {
                  if (isFontInLookup(font, maskedFontLookup)) return false;
                  if (isFontInLookup(font, linuxFontLookup)) return true;
                }
              } catch (e) {}
              return origFontsCheck.apply(this, arguments);
            }, 'check');
          }
        } catch (e) {}
      }
    } catch (e) {}

    // window.chrome is installed once by installChromeSurface() near the top of
    // this script. It already force-upgrades to the complete app/csi/loadTimes/
    // runtime shape when profile.ultimateStealth is set, so there is no second
    // definition here that could be short-circuited by an earlier stub.

    // Avoid headless/unattached zero outerWidth/outerHeight anomaly.
    try {
      if (window.outerWidth === 0 || window.outerHeight === 0) {
        Object.defineProperty(window, 'outerWidth', {
          configurable: true,
          enumerable: true,
          get: maskAsNative(function () { return Math.max(window.innerWidth || 0, 1280); }, 'get outerWidth'),
        });
        Object.defineProperty(window, 'outerHeight', {
          configurable: true,
          enumerable: true,
          get: maskAsNative(function () { return Math.max((window.innerHeight || 0) + 80, 800); }, 'get outerHeight'),
        });
      }
    } catch (e) {}
  }
})();`;
}
