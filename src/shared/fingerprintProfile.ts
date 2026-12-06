import type { CountryLocaleProfile } from './countryLocale';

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
}

interface GpuProfile {
  vendor: string;
  renderer: string;
}

const HARDWARE_CONCURRENCY_OPTIONS = [4, 8, 12, 16];
const DEVICE_MEMORY_OPTIONS = [8, 16];

const USER_AGENTS: Record<'win' | 'mac' | 'linux', string> = {
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
};

const PLATFORMS: Record<'win' | 'mac' | 'linux', string> = {
  win: 'Win32',
  mac: 'MacIntel',
  linux: 'Linux x86_64',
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
      vendor: 'Google Inc. (Mesa)',
      renderer:
        'ANGLE (Mesa, llvmpipe (LLVM 16.0.6, 256 bits), OpenGL 4.5)',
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

/**
 * Derives a stable, plausible desktop fingerprint for a browser partition.
 * The same partition always produces the same seed (and therefore the same
 * hardware / GPU / canvas-noise profile), while different partitions differ.
 */
export function deriveFingerprintProfile(
  partition: string,
  localeProfile: CountryLocaleProfile | null,
  hostPlatform: NodeJS.Platform = process.platform,
): TabFingerprintProfile {
  const seedInput = partition || 'default';
  let seed = fnv1a32(seedInput);
  if (seed === 0) seed = 1;

  const osFamily = resolveOsFamily(hostPlatform);
  const gpu = GPU_PROFILES[osFamily][seed % GPU_PROFILES[osFamily].length];

  return {
    seed,
    userAgent: USER_AGENTS[osFamily],
    platform: PLATFORMS[osFamily],
    osFamily,
    hardwareConcurrency:
      HARDWARE_CONCURRENCY_OPTIONS[seed % HARDWARE_CONCURRENCY_OPTIONS.length],
    deviceMemory:
      DEVICE_MEMORY_OPTIONS[(seed >>> 8) % DEVICE_MEMORY_OPTIONS.length],
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    locale: localeProfile?.locale || 'en-US',
    acceptLanguage: localeProfile?.acceptLanguage || 'en-US,en;q=0.9',
    timezone: localeProfile?.timezone,
  };
}

/**
 * Builds a self-contained, idempotent injection script that patches the
 * navigator, WebGL and canvas surfaces of a page. Canvas noise is derived from
 * the profile seed only, so the same partition yields bit-identical results on
 * every reload while different partitions yield different hashes.
 */
export function buildFingerprintInjectionScript(profile: TabFingerprintProfile): string {
  const embedded = JSON.stringify(profile);

  return `(function () {
  'use strict';
  if (window.__prismxFpApplied) return;
  window.__prismxFpApplied = true;

  var profile = ${embedded};
  var seed = (profile.seed >>> 0) || 1;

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
    var descriptor = { configurable: true, enumerable: true, get: getter };
    try {
      Object.defineProperty(Navigator.prototype, prop, descriptor);
      return;
    } catch (e) {}
    try {
      Object.defineProperty(navigator, prop, descriptor);
    } catch (e) {}
  }

  try {
    var baseLang = String(profile.locale || 'en-US').split('-')[0];
    var languages = [String(profile.locale || 'en-US')];
    if (baseLang && baseLang.toLowerCase() !== languages[0].toLowerCase()) {
      languages.push(baseLang);
    }
    languages = Object.freeze(languages);

    defineNavigatorGetter('webdriver', function () { return false; });
    defineNavigatorGetter('platform', function () { return profile.platform; });
    defineNavigatorGetter('hardwareConcurrency', function () { return profile.hardwareConcurrency; });
    defineNavigatorGetter('deviceMemory', function () { return profile.deviceMemory; });
    defineNavigatorGetter('language', function () { return profile.locale; });
    defineNavigatorGetter('languages', function () { return languages; });
    defineNavigatorGetter('userAgent', function () { return profile.userAgent; });
  } catch (e) {}

  // Deterministic sparse canvas noise: at most 16 pixels, +/-1 on one channel.
  function perturbImageData(data, width, height) {
    try {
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

  var originalGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  var originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
  var originalToBlob = HTMLCanvasElement.prototype.toBlob;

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
    CanvasRenderingContext2D.prototype.getImageData = function () {
      var imageData = originalGetImageData.apply(this, arguments);
      try {
        perturbImageData(imageData.data, imageData.width, imageData.height);
      } catch (e) {}
      return imageData;
    };
  } catch (e) {}

  try {
    HTMLCanvasElement.prototype.toDataURL = function () {
      try {
        var width = this.width;
        var height = this.height;
        if (width > 0 && height > 0) {
          var temp = cloneWithNoise(this, width, height);
          if (temp) return originalToDataURL.apply(temp, arguments);
        }
      } catch (e) {}
      return originalToDataURL.apply(this, arguments);
    };
  } catch (e) {}

  try {
    HTMLCanvasElement.prototype.toBlob = function () {
      try {
        var width = this.width;
        var height = this.height;
        if (width > 0 && height > 0) {
          var temp = cloneWithNoise(this, width, height);
          if (temp) return originalToBlob.apply(temp, arguments);
        }
      } catch (e) {}
      return originalToBlob.apply(this, arguments);
    };
  } catch (e) {}

  function patchGetParameter(Ctor) {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
    var original = Ctor.prototype.getParameter;
    Ctor.prototype.getParameter = function (parameter) {
      try {
        if (parameter === 37445 || parameter === 7936) return profile.webglVendor;
        if (parameter === 37446 || parameter === 7937) return profile.webglRenderer;
      } catch (e) {}
      return original.apply(this, arguments);
    };
  }

  try {
    patchGetParameter(window.WebGLRenderingContext);
  } catch (e) {}
  try {
    patchGetParameter(window.WebGL2RenderingContext);
  } catch (e) {}
})();`;
}
