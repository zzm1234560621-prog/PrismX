/**
 * Physical-network readiness checks for the wake-from-sleep recovery path.
 *
 * Why this exists: `recoverTunAfterResume()` used to consider the network "back"
 * as soon as any non-loopback adapter held an IPv4 address that was not
 * 169.254.x. Modern Standby can keep the *previous* DHCP lease on the adapter
 * for several seconds after a wake, so that check passed while nothing was
 * routable: the core was then restarted against a dead interface, and every
 * dial timed out until the adapter re-associated (~40s in the field).
 *
 * The check now asks the OS for the real default gateway(s) and pings them. A
 * gateway that answers ICMP is proof the L2 path is alive again, which is what
 * "the Wi-Fi came back" actually means after a resume. When the platform cannot
 * be probed (no default route, no `ping` binary) the check degrades to the old
 * address-based heuristic instead of stalling the recovery.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';

import { TUN_GATEWAY_ADDRESS } from '../core/configBuilder';

/** Parsed gateway plus the raw line that produced it (for logs/tests). */
export interface GatewayCandidate {
  gateway: string;
}

export type NetworkReadinessReason =
  | 'gateway-ok'
  | 'no-ipv4'
  | 'no-gateway'
  | 'gateway-unreachable'
  | 'ping-unavailable';

export interface NetworkReadiness {
  ready: boolean;
  reason: NetworkReadinessReason;
  /** The gateway that answered, when one did. */
  gateway?: string;
  /** Gateways that were probed (empty when none could be discovered). */
  gateways: string[];
  addressCount: number;
}

const TUN_GATEWAY_IPV4 = TUN_GATEWAY_ADDRESS.split('/')[0] ?? '';

/**
 * Adapters that never carry the machine's real uplink. VMware/VirtualBox
 * adapters are deliberately NOT listed: a VM's "physical" NIC is often exactly
 * one of those, and treating it as virtual would hang the readiness wait.
 */
const VIRTUAL_INTERFACE_PATTERN =
  /^(?:lo\d*|loopback.*|utun\d*|ipsec\d*|tun\d*|tap\d*|wintun\d*|wg\d*|tailscale\d*|zt[a-z0-9]*|zerotier.*|docker\d*|veth.*|br-[0-9a-f]+|prismx.*|prismxtun.*)$/i;

const VIRTUAL_INTERFACE_HINTS = /PrismXTUN|prismx0|wintun/i;

function isIpv4(value: string): boolean {
  const parts = value.trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function ipv4ToInt(address: string): number | null {
  if (!isIpv4(address)) return null;
  const [a, b, c, d] = address.split('.').map((part) => Number(part));
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function inCidr(address: string, base: string, prefixBits: number): boolean {
  const value = ipv4ToInt(address);
  const baseValue = ipv4ToInt(base);
  if (value === null || baseValue === null) return false;
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (value & mask) === (baseValue & mask);
}

/**
 * True for addresses that are never a real uplink gateway: unspecified,
 * loopback, link-local (APIPA), CGNAT (Tailscale hands these out), the
 * benchmarking range Chromium uses for FakeIP, and PrismX's own TUN subnet
 * (`172.19.0.0/30`) -- while TUN is up that adapter installs its own default
 * route, and pinging its own gateway always answers even when the physical link
 * is dead, which would defeat the whole probe.
 */
export function isProbeableGateway(address: string): boolean {
  if (!isIpv4(address)) return false;
  if (address === '0.0.0.0') return false;
  if (address.startsWith('127.')) return false;
  if (inCidr(address, '169.254.0.0', 16)) return false;
  if (inCidr(address, '100.64.0.0', 10)) return false;
  if (inCidr(address, '198.18.0.0', 15)) return false;
  if (isTunSubnetAddress(address)) return false;
  return true;
}

/** True for PrismX's own TUN addresses (`172.19.0.0/30`). */
export function isTunSubnetAddress(address: string): boolean {
  if (!isIpv4(address)) return false;
  return inCidr(address, TUN_GATEWAY_IPV4, 30);
}

/** True when the adapter name looks like a tunnel/overlay NIC rather than a real uplink. */
export function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_INTERFACE_PATTERN.test(name) || VIRTUAL_INTERFACE_HINTS.test(name);
}

function uniqueProbeableGateways(values: string[]): string[] {
  const seen = new Set<string>();
  const gateways: string[] = [];
  for (const raw of values) {
    const gateway = raw.trim();
    if (!isProbeableGateway(gateway)) continue;
    if (seen.has(gateway)) continue;
    seen.add(gateway);
    gateways.push(gateway);
  }
  return gateways;
}

/**
 * Extracts every default gateway from `route print -4` (Windows).
 *
 * Both layouts are handled: the `Default Gateway . . . : <ip>` block of the
 * interface summary and the `Active Routes` table whose default rows start with
 * `0.0.0.0 0.0.0.0 <gateway>`. `On-link` rows are skipped, and so is the
 * point-to-point row Windows prints for an adapter without a gateway.
 */
export function parseWindowsDefaultGateways(output: string): string[] {
  const found: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    // Everything below this heading is a *persistent* route: it may belong to a
    // subnet the machine is not on any more, so pinging it would hang the wake
    // probe on a dead gateway. Windows prints the heading in English ("Persistent
    // Routes") or localized (e.g. "永久路由").
    if (/^\s*(?:Persistent Routes|永久路由)/i.test(line)) break;
    const summary = /Default Gateway[^:]*:\s*(\d{1,3}(?:\.\d{1,3}){3})/i.exec(line);
    if (summary?.[1]) found.push(summary[1]);
    const tokens = line.trim().split(/\s+/);
    if (tokens.length >= 3 && tokens[0] === '0.0.0.0' && tokens[1] === '0.0.0.0') {
      found.push(tokens[2]);
    }
  }
  return uniqueProbeableGateways(found);
}

/** Extracts default gateways from `ip route show default` (Linux). */
export function parseLinuxDefaultGateways(output: string): string[] {
  const found: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('default') && !trimmed.startsWith('0.0.0.0/0')) continue;
    const via = /\bvia\s+(\d{1,3}(?:\.\d{1,3}){3})/.exec(trimmed);
    if (via?.[1]) found.push(via[1]);
  }
  return uniqueProbeableGateways(found);
}

/** Extracts the gateway from `route -n get default` (macOS). */
export function parseMacDefaultGateway(output: string): string | null {
  const match = /gateway:\s*(\d{1,3}(?:\.\d{1,3}){3})/.exec(output);
  if (!match?.[1]) return null;
  return uniqueProbeableGateways([match[1]])[0] ?? null;
}

/** Non-internal IPv4 addresses on adapters that are not tunnels/overlays. */
export interface PhysicalIpv4 {
  name: string;
  address: string;
  netmask: string;
}

export function listPhysicalIpv4Addresses(): PhysicalIpv4[] {
  const interfaces = os.networkInterfaces();
  const addresses: PhysicalIpv4[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (isVirtualInterfaceName(name)) continue;
    for (const entry of entries ?? []) {
      const family = entry.family as string | number;
      const isV4 = family === 'IPv4' || family === 4;
      if (!isV4 || entry.internal) continue;
      if (inCidr(entry.address, '169.254.0.0', 16)) continue;
      if (inCidr(entry.address, '100.64.0.0', 10)) continue;
      addresses.push({ name, address: entry.address, netmask: entry.netmask });
    }
  }
  return addresses;
}

/** True when `gateway` sits on the same L2 segment as one of the local addresses. */
export function isGatewayOnLink(gateway: string, addresses: PhysicalIpv4[]): boolean {
  const gatewayValue = ipv4ToInt(gateway);
  if (gatewayValue === null) return false;
  for (const entry of addresses) {
    const mask = ipv4ToInt(entry.netmask);
    const local = ipv4ToInt(entry.address);
    if (mask === null || local === null || mask === 0) continue;
    if ((gatewayValue & mask) === (local & mask)) return true;
  }
  return false;
}

/**
 * Narrows the route table's default gateways to the ones that are actually on a
 * local segment.
 *
 * `route print` also lists overlay/VPN gateways (Tailscale's CGNAT next hop, a
 * corporate SD-WAN hop, PrismX's own TUN). Pinging those can succeed while the
 * real LAN link is dead, which is the exact false positive this module exists to
 * remove. When no gateway is on-link (point-to-point VPN as the only uplink,
 * unusual netmask) the unfiltered list is returned rather than declaring the
 * network down.
 */
export function selectProbeGateways(gateways: string[], addresses: PhysicalIpv4[]): string[] {
  if (gateways.length <= 1) return gateways;
  const onLink = gateways.filter((gateway) => isGatewayOnLink(gateway, addresses));
  return onLink.length > 0 ? onLink : gateways;
}

function execText(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(String(stdout));
    });
  });
}

let gatewayCache: { at: number; gateways: string[] } | null = null;
const GATEWAY_CACHE_MS = 4_000;

/** Default gateway(s) for the current platform, newest first, cached briefly. */
export async function listDefaultGateways(): Promise<string[]> {
  if (gatewayCache && Date.now() - gatewayCache.at < GATEWAY_CACHE_MS) {
    return gatewayCache.gateways;
  }
  let gateways: string[] = [];
  try {
    if (process.platform === 'win32') {
      gateways = parseWindowsDefaultGateways(await execText('route', ['print', '-4'], 2500));
    } else if (process.platform === 'darwin') {
      const gateway = parseMacDefaultGateway(await execText('route', ['-n', 'get', 'default'], 2500));
      gateways = gateway ? [gateway] : [];
    } else {
      gateways = parseLinuxDefaultGateways(await execText('ip', ['route', 'show', 'default'], 2500));
    }
  } catch {
    // No `route`/`ip` binary, or the command was denied: report "unknown" and
    // let the caller fall back to the address-based heuristic.
    gateways = [];
  }
  // Never cache an empty list. `GATEWAY_CACHE_MS` (4s) is longer than
  // `NO_GATEWAY_GRACE_MS` (3s), so a cached `[]` would keep reporting
  // `no-gateway` past the grace window and make the wake probe time out even
  // after the route table had recovered. Clearing also drops a stale non-empty
  // list that this sample just proved wrong.
  gatewayCache = gateways.length > 0 ? { at: Date.now(), gateways } : null;
  return gateways;
}

/** Test seam: drops the cached gateway list. */
export function resetGatewayCache(): void {
  gatewayCache = null;
}

let pingBinaryMissing = false;

function pingArgs(gateway: string, timeoutMs: number): string[] {
  const budget = Math.max(200, Math.round(timeoutMs));
  if (process.platform === 'win32') return ['-n', '1', '-w', String(budget), gateway];
  if (process.platform === 'darwin') return ['-c', '1', '-W', String(budget), gateway];
  // Linux `ping -W` takes seconds and must be >= 1.
  return ['-c', '1', '-W', String(Math.max(1, Math.round(budget / 1000))), gateway];
}

/** Sends one ICMP echo to the gateway. Any answer means the L2 path is alive. */
export async function pingGateway(gateway: string, timeoutMs = 900): Promise<boolean> {
  try {
    const stdout = await execText('ping', pingArgs(gateway, timeoutMs), timeoutMs + 600);
    // Windows' ping exits 0 even when it only reports "Destination host
    // unreachable" (e.g. no ARP reply from the old gateway after a subnet
    // change), which would look like a live link. A real echo reply always
    // carries "TTL=<n>", so require that on Windows.
    if (process.platform === 'win32' && !/TTL=/i.test(stdout)) return false;
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') pingBinaryMissing = true;
    return false;
  }
}

/**
 * One readiness sample. `ready` is only true when a gateway actually answered;
 * every other outcome is reported with `ready: false` so the caller can log the
 * real reason and decide whether waiting or degrading is right.
 */
export async function checkPhysicalNetwork(
  options: { pingTimeoutMs?: number } = {},
): Promise<NetworkReadiness> {
  const addresses = listPhysicalIpv4Addresses();
  if (addresses.length === 0) {
    return { ready: false, reason: 'no-ipv4', gateways: [], addressCount: 0 };
  }

  const gateways = selectProbeGateways(await listDefaultGateways(), addresses);
  if (gateways.length === 0) {
    return { ready: false, reason: 'no-gateway', gateways, addressCount: addresses.length };
  }

  const timeoutMs = options.pingTimeoutMs ?? 900;
  const answers = await Promise.all(gateways.map((gateway) => pingGateway(gateway, timeoutMs)));
  const answered = gateways.filter((_gateway, index) => answers[index]);
  if (answered.length > 0) {
    return {
      ready: true,
      reason: 'gateway-ok',
      gateway: answered[0],
      gateways,
      addressCount: addresses.length,
    };
  }

  // No gateway answered: the cached route table is probably stale (subnet
  // change, DHCP reassignment during wake). Drop it so the next sample re-reads
  // the routing table instead of re-pinging old gateways for 4s.
  gatewayCache = null;

  if (pingBinaryMissing) {
    return { ready: false, reason: 'ping-unavailable', gateways, addressCount: addresses.length };
  }

  return {
    ready: false,
    reason: 'gateway-unreachable',
    gateways,
    addressCount: addresses.length,
  };
}

/** How long to keep waiting when the route table has no default route at all. */
const NO_GATEWAY_GRACE_MS = 3_000;

/**
 * Polls until the physical network answers on its gateway.
 *
 * Returns the last sample either way; `ready: false` means the caller waited out
 * `timeoutMs` (or could not verify) and should decide what to do next -- the
 * resume recovery restarts the core anyway so the interface binding is rebuilt.
 *
 * `no-gateway` gets a short grace period instead of an immediate exit: while the
 * Wi-Fi re-associates the default route can be gone for a moment, and treating
 * that blink as "ready" is exactly how the old check ended up restarting the
 * core against a dead link. A machine that simply has no default route saves us
 * the wait after `NO_GATEWAY_GRACE_MS`.
 */
export async function waitForPhysicalNetwork(
  options: { timeoutMs?: number; intervalMs?: number; pingTimeoutMs?: number } = {},
): Promise<NetworkReadiness> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  let sample = await checkPhysicalNetwork({ pingTimeoutMs: options.pingTimeoutMs });
  let noGatewaySince = sample.reason === 'no-gateway' ? Date.now() : null;

  while (!sample.ready) {
    // Nothing can be verified on this platform: do not burn the whole timeout.
    if (sample.reason === 'ping-unavailable') break;
    if (sample.reason === 'no-gateway') {
      if (noGatewaySince === null) noGatewaySince = Date.now();
      else if (Date.now() - noGatewaySince >= NO_GATEWAY_GRACE_MS) break;
    } else {
      // The default route is back (or was never missing): restart the grace
      // window so a later transient drop cannot inherit the old timestamp and
      // end the wait early.
      noGatewaySince = null;
    }
    if (Date.now() >= deadline) break;
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
    sample = await checkPhysicalNetwork({ pingTimeoutMs: options.pingTimeoutMs });
    if (sample.ready) break;
  }
  return sample;
}
