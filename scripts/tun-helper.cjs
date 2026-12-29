#!/usr/bin/env node
'use strict';

/**
 * tun-helper.cjs
 *
 * Elevated helper that owns a sing-box TUN instance for
 * multiroute-browser. Runs on Windows (UAC elevation, taskkill fallback) and
 * on macOS/Linux (POSIX signal based shutdown), using the same bootstrap
 * file and HTTP API.
 *
 * Usage:
 *   node scripts/tun-helper.cjs <bootstrap.json>
 *
 * The bootstrap file is written by the (non-elevated) parent right before it
 * asks for UAC elevation, so this process can pick up its parameters without
 * inheriting a command line that the user has to approve:
 *
 *   {
 *     token: string,        // shared secret required in the x-tun-token header
 *     parentPid: number,    // parent pid; the helper exits when it disappears
 *     singboxPath: string,  // path to sing-box.exe
 *     configPath: string,   // path to the generated sing-box config
 *     logPath: string,      // append-only log for helper + sing-box output
 *     statusFile: string    // JSON handshake: { port, pid, singboxPid }
 *   }
 *
 * HTTP API (bound to 127.0.0.1, ephemeral port; every request must carry
 * `x-tun-token: <token>`, otherwise 401):
 *
 *   GET  /status  -> { ok, running, pid, singboxPid, lastError }
 *   POST /reload  -> restart sing-box with the same config
 *   POST /stop    -> stop sing-box, delete the status file, exit 0
 *
 * Only Node.js core modules are used, so the script can be copied next to
 * sing-box.exe and run without npm install.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile, execFileSync, spawn } = require('node:child_process');

const USAGE = 'usage: node tun-helper.cjs <bootstrap.json>';
const WATCHDOG_INTERVAL_MS = 2000;

/**
 * How often the OS is asked whether the old sing-box pid still exists.
 *
 * The `exit` event is not a reliable "the TUN adapter is free" signal on
 * Windows: it can lag several seconds behind the process actually dying, and
 * the old code waited out the whole hard timeout for it. Field log from a real
 * launch shows the overlap it caused -- the replacement was spawned 0.6s
 * *before* the previous core reported exit, i.e. two cores owned PrismXTUN and
 * fought over its routes for that window.
 */
const LIVENESS_POLL_MS = 100;
/** Polite `kill()` -> `taskkill /T /F`. */
const KILL_ESCALATION_MS = 1200;
/** Second escalation: the first taskkill can race a process that is already dying. */
const KILL_SECOND_ESCALATION_MS = 2600;
/**
 * Give up waiting for the old core. Raised from 4s on purpose: waiting a bit
 * longer is always cheaper than starting a second core on top of a live one.
 */
const KILL_HARD_TIMEOUT_MS = 8000;

/**
 * tun-core.log growth guard.
 *
 * The helper appends to this file for its whole lifetime, so a chatty or
 * wedged sing-box could otherwise fill the disk. The size is sampled every
 * LOG_CHECK_INTERVAL_BYTES of appended output; once the file passes
 * MAX_LOG_BYTES it is rewritten to its last KEEP_TAIL_BYTES.
 */
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_TAIL_BYTES = 1 * 1024 * 1024;
const LOG_CHECK_INTERVAL_BYTES = 64 * 1024;

/* -------------------------------------------------------------------------- */
/* bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

let logPath = null;
let statusFile = null;

function ensureReadableMode(filePath) {
  if (process.platform === 'win32' || !filePath) return;
  try {
    fs.chmodSync(filePath, 0o644);
  } catch {
    // best-effort only
  }
}

function writeStatusError(message) {
  if (!statusFile) return;
  try {
    fs.mkdirSync(path.dirname(path.resolve(statusFile)), { recursive: true });
    fs.writeFileSync(statusFile, `${JSON.stringify({ error: message })}\n`, { mode: 0o644 });
    ensureReadableMode(statusFile);
  } catch {
    // best-effort only
  }
}

function die(message) {
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] [helper] fatal: ${message}\n`, { mode: 0o644 });
      ensureReadableMode(logPath);
    } catch {
      // ignore
    }
  }
  writeStatusError(message);
  process.stderr.write(`tun-helper: ${message}\n`);
  process.exit(1);
}

const bootstrapArg = process.argv[2];
if (!bootstrapArg) {
  die(USAGE);
}

let bootstrap;
try {
  bootstrap = JSON.parse(fs.readFileSync(path.resolve(bootstrapArg), 'utf8'));
} catch (err) {
  die(`cannot read bootstrap JSON "${bootstrapArg}": ${err.message}`);
}

if (!bootstrap || typeof bootstrap !== 'object') {
  die('bootstrap JSON must be an object');
}

const token = typeof bootstrap.token === 'string' && bootstrap.token.length > 0 ? bootstrap.token : null;
const singboxPath = typeof bootstrap.singboxPath === 'string' && bootstrap.singboxPath ? bootstrap.singboxPath : null;
const configPath = typeof bootstrap.configPath === 'string' && bootstrap.configPath ? bootstrap.configPath : null;
logPath = typeof bootstrap.logPath === 'string' && bootstrap.logPath ? bootstrap.logPath : null;
statusFile = typeof bootstrap.statusFile === 'string' && bootstrap.statusFile ? bootstrap.statusFile : null;
const macTunDns = typeof bootstrap.macTunDns === 'string' && bootstrap.macTunDns ? bootstrap.macTunDns.trim() : null;
const macDnsBackupPath = typeof bootstrap.macDnsBackupPath === 'string' && bootstrap.macDnsBackupPath ? bootstrap.macDnsBackupPath : null;
const parentPid = Number(bootstrap.parentPid);
const singboxEnv = {};
if (bootstrap.singboxEnv && typeof bootstrap.singboxEnv === 'object' && !Array.isArray(bootstrap.singboxEnv)) {
  for (const [key, val] of Object.entries(bootstrap.singboxEnv)) {
    if ((key === 'GOGC' || key === 'GOMEMLIMIT') && typeof val === 'string' && val.trim()) {
      singboxEnv[key] = val.trim();
    }
  }
}

if (!token) {
  die('bootstrap.token is required');
}
if (!singboxPath || !configPath) {
  die('bootstrap.singboxPath and bootstrap.configPath are required');
}

/* -------------------------------------------------------------------------- */
/* state                                                                      */
/* -------------------------------------------------------------------------- */

/** @type {{ proc: import('node:child_process').ChildProcess, exitedNow: boolean, exited: Promise<unknown> } | null} */
let child = null;
let lastError = null;
let reloading = false;
let stopping = false;
let exiting = false;
let currentPort = null;
let watchdogTimer = null;
let server = null;
let logStream = null;
/** Bytes appended since the last size check; drives rotateLogIfNeeded(false). */
let bytesSinceSizeCheck = 0;
/** Re-entrancy guard: rotation must never recurse through logging. */
let rotatingLog = false;
const suspendedForwarding = [];
let savedMacDns = null;
let cleanedUpTunState = false;
let delayedDnsFlushTimer = null;

/* -------------------------------------------------------------------------- */
/* logging                                                                    */
/* -------------------------------------------------------------------------- */

function timestamp() {
  return new Date().toISOString();
}

/** Reports a log problem on stderr without touching the log being rotated. */
function reportLogProblem(message) {
  try {
    process.stderr.write(`tun-helper: ${message}\n`);
  } catch {
    // nothing sensible to do if stderr is gone too
  }
}

/**
 * Opens (or reopens) the append-only log stream and attaches its error
 * handler. A broken log is never fatal: the handler only detaches the stream,
 * so the next logLine falls back to stderr.
 */
function openLogStream() {
  if (!logPath) return null;

  let stream;
  try {
    stream = fs.createWriteStream(logPath, { flags: 'a', mode: 0o644 });
  } catch (err) {
    reportLogProblem(`cannot open log file "${logPath}": ${err.message}`);
    logStream = null;
    return null;
  }

  logStream = stream;
  ensureReadableMode(logPath);
  stream.on('error', (err) => {
    try {
      process.stderr.write(`tun-helper: log write failed: ${err.message}\n`);
    } catch {
      // ignore
    }
    // Only detach this stream: an error from a rotated-out stream must not
    // null out the replacement that is already writing.
    if (logStream === stream) logStream = null;
  });
  return stream;
}

/**
 * Reads the last KEEP_TAIL_BYTES of the log, then drops everything up to and
 * including the first newline so the truncated file does not start mid-line.
 */
function readLogTailAligned(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - KEEP_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    const tail = buffer.subarray(0, offset);
    if (start === 0) return tail;
    const newline = tail.indexOf(0x0a);
    if (newline < 0) return tail;
    return tail.subarray(newline + 1);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // best effort
    }
  }
}

/** Detaches and discards the current stream before the file is rewritten. */
function closeLogStreamForRotation() {
  const stream = logStream;
  logStream = null;
  if (!stream) return;
  try {
    stream.destroy();
  } catch {
    // best effort; the truncation below decides whether the stream reopens
  }
}

/**
 * Truncates tun-core.log to its last KEEP_TAIL_BYTES once it passes
 * MAX_LOG_BYTES. Called before the first open and at the start of every reload
 * (force = true) and from logLine every LOG_CHECK_INTERVAL_BYTES written.
 *
 * Rotation is strictly best-effort: a locked/removed file (EBUSY, EPERM,
 * ENOENT, ...) must never take the helper or sing-box down. Whatever happens,
 * an append stream is reopened when that is possible.
 */
function rotateLogIfNeeded(force = false) {
  if (!logPath || rotatingLog) return;
  // logLine only calls this after the checkpoint; keep the guard here too so a
  // forced call is the only way to stat outside that cadence.
  if (!force && bytesSinceSizeCheck < LOG_CHECK_INTERVAL_BYTES) return;

  rotatingLog = true;
  bytesSinceSizeCheck = 0;
  try {
    let size;
    try {
      size = fs.statSync(logPath).size;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      // The file vanished underneath us: just make sure a stream exists so
      // subsequent lines recreate it.
      if (!logStream) openLogStream();
      return;
    }

    if (size <= MAX_LOG_BYTES) return;

    closeLogStreamForRotation();
    try {
      const tail = readLogTailAligned(logPath);
      const header = `[${timestamp()}] [helper] tun-core.log exceeded 5MB; truncated to last 1MB\n`;
      fs.writeFileSync(logPath, Buffer.concat([Buffer.from(header, 'utf8'), tail]), { mode: 0o644 });
      ensureReadableMode(logPath);
    } finally {
      // Reopen even if reading/rewriting failed halfway (e.g. EBUSY).
      if (!logStream) openLogStream();
    }
  } catch (err) {
    reportLogProblem(`cannot rotate log file "${logPath}": ${err.message}`);
    if (!logStream) openLogStream();
  } finally {
    rotatingLog = false;
  }
}

function logLine(message) {
  const line = `[${timestamp()}] ${message}\n`;
  if (logStream) {
    try {
      logStream.write(line);
      bytesSinceSizeCheck += Buffer.byteLength(line, 'utf8');
      if (bytesSinceSizeCheck >= LOG_CHECK_INTERVAL_BYTES) {
        // rotateLogIfNeeded resets the counter itself and is re-entrancy safe.
        rotateLogIfNeeded(false);
      }
      return;
    } catch {
      // fall through to stderr if the stream is broken
    }
  }
  try {
    process.stderr.write(line);
  } catch {
    // nothing sensible to do if stderr is gone too
  }
}

if (logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  } catch (err) {
    reportLogProblem(`cannot create log directory for "${logPath}": ${err.message}`);
  }
  // Check before the first open: a log left oversized by a previous helper run
  // would otherwise stay over the limit until the first 64KB checkpoint.
  rotateLogIfNeeded(true);
  if (!logStream) openLogStream();
}

/** Buffers partial writes from sing-box so the log stays line oriented. */
function makeLineAppender(label) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        logLine(`[${label}] ${line}`);
      }
    },
    flush() {
      if (buffer.length > 0) {
        logLine(`[${label}] ${buffer}`);
        buffer = '';
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* status file                                                                */
/* -------------------------------------------------------------------------- */

function singboxPid() {
  if (!child || !child.proc) return null;
  const pid = child.proc.pid;
  return typeof pid === 'number' && pid > 0 ? pid : null;
}

function isRunning() {
  // `proc.killed` only records that a signal was *sent*, not that the process
  // died -- a reload that aborts on a surviving core would otherwise report the
  // tunnel as down while it is still up.
  return Boolean(child && !child.exitedNow);
}

function writeStatusFile() {
  if (!statusFile || currentPort === null) return;
  const payload = {
    port: currentPort,
    pid: process.pid,
    singboxPid: singboxPid(),
  };
  try {
    fs.mkdirSync(path.dirname(path.resolve(statusFile)), { recursive: true });
    fs.writeFileSync(statusFile, `${JSON.stringify(payload)}\n`, { mode: 0o644 });
    ensureReadableMode(statusFile);
  } catch (err) {
    logLine(`[helper] failed to write status file "${statusFile}": ${err.message}`);
  }
}

function removeStatusFile() {
  if (!statusFile) return;
  try {
    fs.rmSync(statusFile, { force: true });
  } catch (err) {
    logLine(`[helper] failed to remove status file "${statusFile}": ${err.message}`);
  }
}

/* -------------------------------------------------------------------------- */
/* sing-box child                                                             */
/* -------------------------------------------------------------------------- */

function forceKillTree(pid) {
  if (typeof pid !== 'number' || pid <= 0) return;

  if (process.platform !== 'win32') {
    // POSIX: no taskkill. Kill the process, then (best effort) its process
    // group so anything sing-box forked goes down with it. A negative pid that
    // is not a live process group simply throws ESRCH, which is fine.
    logLine(`[helper] escalating to SIGKILL for pid ${pid}`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      logLine(`[helper] process.kill(${pid}, 'SIGKILL') failed: ${err.message}`);
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err) {
      logLine(`[helper] process.kill(-${pid}, 'SIGKILL') failed: ${err.message}`);
    }
    return;
  }

  logLine(`[helper] escalating to taskkill /PID ${pid} /T /F`);
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch (err) {
    logLine(`[helper] taskkill failed for pid ${pid}: ${err.message}`);
    try {
      process.kill(pid);
    } catch (fallbackErr) {
      logLine(`[helper] process.kill(${pid}) fallback failed: ${fallbackErr.message}`);
    }
  }
}

/**
 * True while the OS still knows this pid.
 *
 * `process.kill(pid, 0)` is the cheapest liveness probe Node has: it throws
 * ESRCH once the process is gone. EPERM means the process exists but belongs to
 * someone else -- treat that as alive so a reload never starts on top of it.
 */
function isProcessAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Stops a spawned sing-box process: polite kill() first, then taskkill /T /F on
 * Windows (SIGKILL / process group SIGKILL on POSIX) if it is still around
 * after KILL_ESCALATION_MS.
 *
 * Resolves `true` once the process is really gone and `false` when it is
 * provably still alive at KILL_HARD_TIMEOUT_MS -- callers must not spawn a
 * replacement on `false`, because two sing-box processes would share the same
 * TUN adapter.
 */
function stopRecord(record) {
  return new Promise((resolve) => {
    if (!record || !record.proc) {
      resolve(false);
      return;
    }
    if (record.exitedNow) {
      resolve(true);
      return;
    }

    const proc = record.proc;
    const pid = proc.pid;
    let settled = false;
    let escalationTimer = null;
    let secondTimer = null;
    let hardTimer = null;
    let livenessTimer = null;

    const settle = (ok) => {
      if (settled) return;
      settled = true;
      if (escalationTimer) clearTimeout(escalationTimer);
      if (secondTimer) clearTimeout(secondTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (livenessTimer) clearInterval(livenessTimer);
      resolve(ok);
    };

    record.exited.then(() => settle(true));

    // Poll the OS instead of trusting the `exit` event: a TerminateProcess'd
    // child on Windows reports exit only after its pipes are drained, which is
    // exactly the multi-second lag that used to overlap two cores.
    livenessTimer = setInterval(() => {
      if (record.exitedNow) {
        record.exitedNow = true;
        settle(true);
        return;
      }
      if (!isProcessAlive(pid)) {
        record.exitedNow = true;
        settle(true);
      }
    }, LIVENESS_POLL_MS);

    escalationTimer = setTimeout(() => {
      escalationTimer = null;
      if (record.exitedNow) return;
      logLine(`[helper] sing-box pid ${pid} ignored kill(), forcing`);
      forceKillTree(pid);
    }, KILL_ESCALATION_MS);

    secondTimer = setTimeout(() => {
      secondTimer = null;
      if (record.exitedNow || !isProcessAlive(pid)) return;
      logLine(`[helper] sing-box pid ${pid} survived taskkill, retrying`);
      forceKillTree(pid);
    }, KILL_SECOND_ESCALATION_MS);

    hardTimer = setTimeout(() => {
      logLine(`[helper] sing-box pid ${pid} still has not exited, giving up waiting`);
      settle(false);
    }, KILL_HARD_TIMEOUT_MS);

    try {
      if (!proc.kill()) {
        logLine(`[helper] kill() reported false for pid ${pid}`);
        forceKillTree(pid);
      }
    } catch (err) {
      logLine(`[helper] kill() failed for pid ${pid}: ${err.message}`);
      forceKillTree(pid);
    }
  });
}

function bestEffortExecFile(file, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout: timeoutMs }, () => resolve());
    } catch {
      resolve();
    }
  });
}

function flushSystemDnsCache() {
  if (process.platform === 'win32') {
    void bestEffortExecFile('ipconfig.exe', ['/flushdns']);
    return;
  }
  if (process.platform === 'darwin') {
    void bestEffortExecFile('dscacheutil', ['-flushcache']);
    void bestEffortExecFile('killall', ['-HUP', 'mDNSResponder']);
    return;
  }
  if (process.platform === 'linux') {
    try {
      execFile('resolvectl', ['flush-caches'], { timeout: 4000 }, (err) => {
        if (err) {
          void bestEffortExecFile('systemd-resolve', ['--flush-caches']);
        }
      });
    } catch {
      void bestEffortExecFile('systemd-resolve', ['--flush-caches']);
    }
  }
}

function flushSystemDnsCacheSync() {
  const opts = { windowsHide: true, timeout: 4000, stdio: 'ignore' };
  if (process.platform === 'win32') {
    try {
      execFileSync('ipconfig.exe', ['/flushdns'], opts);
    } catch {
      // best-effort only
    }
    return;
  }
  if (process.platform === 'darwin') {
    try {
      execFileSync('dscacheutil', ['-flushcache'], opts);
    } catch {
      // best-effort only
    }
    try {
      execFileSync('killall', ['-HUP', 'mDNSResponder'], opts);
    } catch {
      // best-effort only
    }
    return;
  }
  if (process.platform === 'linux') {
    try {
      execFileSync('resolvectl', ['flush-caches'], opts);
    } catch {
      try {
        execFileSync('systemd-resolve', ['--flush-caches'], opts);
      } catch {
        // best-effort only
      }
    }
  }
}

function clearPostStartDnsFlush() {
  if (delayedDnsFlushTimer) {
    clearTimeout(delayedDnsFlushTimer);
    delayedDnsFlushTimer = null;
  }
}

function schedulePostStartDnsFlush() {
  clearPostStartDnsFlush();
  delayedDnsFlushTimer = setTimeout(() => {
    delayedDnsFlushTimer = null;
    flushSystemDnsCache();
  }, 1500);
  if (typeof delayedDnsFlushTimer.unref === 'function') {
    delayedDnsFlushTimer.unref();
  }
}

/**
 * Cached result of the forwarding probe.
 *
 * The probe shells out to PowerShell, and a cold `powershell.exe` under
 * Defender easily costs more than the budget -- the field log shows
 * `spawnSync powershell.exe ETIMEDOUT` on every single reload, i.e. 5s of dead
 * air added to each restart. The set of egress adapters with forwarding on
 * barely changes between reloads, so the discovery is cached and only the
 * (fast, idempotent) `netsh` disable is re-applied per reload.
 */
// Under load a cold powershell.exe regularly needs more than 1.5s (the field log
// shows spawnSync powershell.exe ETIMEDOUT right when the tunnel came up), and a
// failed probe means forwarding stays enabled -- i.e. every dial loops back into
// PrismXTUN. Give it a real budget; the result is cached for 30s anyway.
const FORWARDING_PROBE_TIMEOUT_MS = 8000;
const FORWARDING_PROBE_CACHE_MS = 30_000;
let forwardingProbeCache = { at: 0, interfaces: [] };

function queryForwardingInterfaces(force = false) {
  if (!force && Date.now() - forwardingProbeCache.at < FORWARDING_PROBE_CACHE_MS) {
    return forwardingProbeCache.interfaces;
  }

  // One `Get-NetRoute` (fast) + one `Get-NetIPInterface` (slow, ~2.4s here) and an
  // in-memory intersect. The previous version called Get-NetIPInterface once per
  // default-route index, which measured 4.5s on this machine -- longer than the
  // 1.5s budget, so the guard silently never ran and the tunnel looped.
  const psScript = [
    "$idxs = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0','::/0' -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.InterfaceAlias -ne 'PrismXTUN' } |",
    '  Select-Object -ExpandProperty InterfaceIndex -Unique);',
    '$hits = @(Get-NetIPInterface -Forwarding Enabled -ErrorAction SilentlyContinue |',
    '  Where-Object { $idxs -contains $_.InterfaceIndex } |',
    '  ForEach-Object {',
    '    [PSCustomObject]@{ index = [int]$_.InterfaceIndex; alias = [string]$_.InterfaceAlias; family = [string]$_.AddressFamily }',
    '  });',
    "if ($hits.Count -gt 0) { ConvertTo-Json -InputObject @($hits) -Compress } else { '[]' }",
  ].join(' ');

  let raw = '';
  try {
    raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: FORWARDING_PROBE_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }
    ).trim();
  } catch (err) {
    // Do not cache a failed probe: the adapters may well need suspending once
    // PowerShell is responsive again. Return `null` so the caller can distinguish
    // a failed probe from a healthy probe that found zero enabled adapters.
    logLine(`[helper] failed to query interface forwarding state: ${err.message}`);
    return null;
  }

  const interfaces = [];
  if (raw && raw !== '[]') {
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const index = Number(item.index);
        const family = item.family === 'IPv6' ? 'ipv6' : item.family === 'IPv4' ? 'ipv4' : null;
        if (!Number.isInteger(index) || index <= 0 || !family) continue;
        interfaces.push({
          index,
          alias: typeof item.alias === 'string' && item.alias ? item.alias : `#${index}`,
          family,
        });
      }
    } catch {
      return null;
    }
  }

  forwardingProbeCache = { at: Date.now(), interfaces };
  return interfaces;
}

/**
 * Windows ignores socket interface binding (`IP_UNICAST_IF`) whenever IPv4/IPv6
 * forwarding is enabled on the egress adapter (e.g. Mobile Hotspot / ICS /
 * hypervisor virtual routers), routing sing-box's own outbound dials back into
 * PrismXTUN. Temporarily disable forwarding in the memory-only `active` store
 * while TUN owns the default route, then restore it on stop.
 */
function suspendWindowsForwarding(force = false) {
  if (process.platform !== 'win32') return 0;

  const probed = queryForwardingInterfaces(force);
  // PowerShell can still time out under load. Only fall back to the previous
  // disable list when the probe actually failed (`null`), not when it succeeded
  // and cleanly reported zero adapters with forwarding enabled (`[]`).
  let targets;
  if (probed === null) {
    if (suspendedForwarding.length > 0) {
      logLine('[helper] forwarding probe unavailable; re-applying the previous disable list');
    }
    targets = suspendedForwarding;
  } else {
    targets = probed;
  }

  let disabled = 0;
  for (const item of targets) {
    const { index, alias, family } = item;
    try {
      execFileSync(
        'netsh.exe',
        ['interface', family, 'set', 'interface', String(index), 'forwarding=disabled', 'store=active'],
        { timeout: 4000, windowsHide: true, stdio: 'ignore' }
      );
      if (!suspendedForwarding.some((e) => e.index === index && e.family === family)) {
        suspendedForwarding.push({ index, alias, family });
      }
      disabled += 1;
      logLine(
        `[helper] temporarily disabled ${family} forwarding on ${alias} (ifIndex=${index}) to prevent Windows TUN routing loop`
      );
    } catch (err) {
      logLine(
        `[helper] failed to disable ${family} forwarding on ${alias} (ifIndex=${index}): ${err.message}`
      );
    }
  }
  return disabled;
}

/**
 * Re-applies the forwarding guard shortly after the tunnel starts.
 *
 * The guard runs once before the first core start, but on a cold boot the Wi-Fi
 * adapter often finishes connecting *after* that: it comes up with forwarding
 * enabled, Windows then ignores sing-box's interface binding, its own outbound
 * dials are routed back into PrismXTUN, and the machine loses the network a few
 * seconds after the tunnel looked fine. Re-probing at fixed intervals covers
 * that ordering without waiting for the user to notice.
 */
const FORWARDING_RECHECK_DELAYS_MS = [8_000, 25_000, 60_000];
const forwardingRecheckTimers = [];

function clearForwardingRechecks() {
  for (const timer of forwardingRecheckTimers.splice(0, forwardingRecheckTimers.length)) {
    clearTimeout(timer);
  }
}

function scheduleForwardingRechecks() {
  if (process.platform !== 'win32') return;
  clearForwardingRechecks();
  for (const delay of FORWARDING_RECHECK_DELAYS_MS) {
    const timer = setTimeout(() => {
      const index = forwardingRecheckTimers.indexOf(timer);
      if (index >= 0) forwardingRecheckTimers.splice(index, 1);
      if (stopping || exiting) return;
      try {
        suspendWindowsForwarding(true);
      } catch (err) {
        logLine(`[helper] forwarding re-check failed: ${err.message}`);
      }
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    forwardingRecheckTimers.push(timer);
  }
}

function restoreWindowsForwarding() {
  if (process.platform !== 'win32' || suspendedForwarding.length === 0) return;
  const entries = suspendedForwarding.splice(0, suspendedForwarding.length);
  for (const entry of entries) {
    try {
      execFileSync(
        'netsh.exe',
        ['interface', entry.family, 'set', 'interface', String(entry.index), 'forwarding=enabled', 'store=active'],
        { timeout: 4000, windowsHide: true, stdio: 'ignore' }
      );
      logLine(`[helper] restored ${entry.family} forwarding on ${entry.alias} (ifIndex=${entry.index})`);
    } catch (err) {
      logLine(
        `[helper] failed to restore ${entry.family} forwarding on ${entry.alias} (ifIndex=${entry.index}): ${err.message}`
      );
    }
  }
  // The forwarding state just changed underneath the probe: force the next
  // `suspendWindowsForwarding` to look again instead of trusting a stale cache.
  forwardingProbeCache = { at: 0, interfaces: [] };
}

function macNetworksetupBin() {
  return fs.existsSync('/usr/sbin/networksetup') ? '/usr/sbin/networksetup' : 'networksetup';
}

function listActiveMacNetworkServices() {
  const bin = macNetworksetupBin();
  let output = '';
  try {
    output = execFileSync(bin, ['-listallnetworkservices'], {
      timeout: 5000,
      encoding: 'utf8',
    });
  } catch (err) {
    logLine(`[helper] failed to list macOS network services: ${err.message}`);
    return [];
  }

  const enabledServices = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^an asterisk/i.test(line) || line.startsWith('*')) continue;
    if (!enabledServices.includes(line)) enabledServices.push(line);
  }

  const active = [];
  for (const service of enabledServices) {
    try {
      const info = execFileSync(bin, ['-getinfo', service], {
        timeout: 4000,
        encoding: 'utf8',
      });
      const ipMatch = info.match(/^IP address:\s*(\S+)/im);
      if (ipMatch && ipMatch[1] && !/^none$/i.test(ipMatch[1])) {
        active.push(service);
      }
    } catch {
      // ignore unreachable/virtual service
    }
  }

  if (active.length === 0 && enabledServices.includes('Wi-Fi')) {
    active.push('Wi-Fi');
  }
  return active;
}

function readMacServiceDns(service) {
  const bin = macNetworksetupBin();
  try {
    const out = execFileSync(bin, ['-getdnsservers', service], {
      timeout: 4000,
      encoding: 'utf8',
    });
    if (/there aren't any dns servers/i.test(out)) {
      return ['Empty'];
    }
    const servers = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => Boolean(l) && !/there aren't any/i.test(l));
    return servers.length > 0 ? servers : ['Empty'];
  } catch {
    return ['Empty'];
  }
}

function readMacDnsBackupFile() {
  if (!macDnsBackupPath || !fs.existsSync(macDnsBackupPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(macDnsBackupPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // ignore corrupt backup
  }
  return null;
}

function setupMacTunDns() {
  if (process.platform !== 'darwin' || !macTunDns) return;
  const bin = macNetworksetupBin();

  if (!savedMacDns) {
    const existingBackup = readMacDnsBackupFile();
    if (existingBackup) {
      savedMacDns = existingBackup;
    } else {
      const services = listActiveMacNetworkServices();
      if (services.length === 0) {
        logLine('[helper] no active macOS network services found for TUN DNS setup');
        return;
      }
      const nextSaved = {};
      for (const service of services) {
        const current = readMacServiceDns(service);
        if (current.length === 1 && current[0] === macTunDns) {
          nextSaved[service] = ['Empty'];
        } else {
          nextSaved[service] = current;
        }
      }
      savedMacDns = nextSaved;
      if (macDnsBackupPath) {
        try {
          fs.mkdirSync(path.dirname(path.resolve(macDnsBackupPath)), { recursive: true });
          fs.writeFileSync(macDnsBackupPath, `${JSON.stringify(nextSaved, null, 2)}\n`, { mode: 0o644 });
          ensureReadableMode(macDnsBackupPath);
        } catch (err) {
          logLine(`[helper] failed to persist macOS DNS backup: ${err.message}`);
        }
      }
    }
  }

  for (const service of Object.keys(savedMacDns)) {
    try {
      execFileSync(bin, ['-setdnsservers', service, macTunDns], {
        timeout: 4000,
        stdio: 'ignore',
      });
      logLine(`[helper] set macOS DNS for "${service}" -> ${macTunDns}`);
    } catch (err) {
      logLine(`[helper] failed to set macOS DNS for "${service}": ${err.message}`);
    }
  }
  flushSystemDnsCache();
}

function restoreMacTunDns() {
  if (process.platform !== 'darwin' || !macTunDns) return;
  const toRestore = savedMacDns || readMacDnsBackupFile();
  savedMacDns = null;

  if (toRestore && typeof toRestore === 'object') {
    const bin = macNetworksetupBin();
    for (const [service, servers] of Object.entries(toRestore)) {
      const args = Array.isArray(servers) && servers.length > 0 && servers[0] !== 'Empty'
        ? servers
        : ['Empty'];
      try {
        execFileSync(bin, ['-setdnsservers', service, ...args], {
          timeout: 4000,
          stdio: 'ignore',
        });
        logLine(`[helper] restored macOS DNS for "${service}" -> ${args.join(', ')}`);
      } catch (err) {
        logLine(`[helper] failed to restore macOS DNS for "${service}": ${err.message}`);
      }
    }
  }

  if (macDnsBackupPath) {
    try {
      fs.rmSync(macDnsBackupPath, { force: true });
    } catch {
      // best-effort only
    }
  }
  flushSystemDnsCacheSync();
}

function cleanupTunState() {
  if (cleanedUpTunState) return;
  cleanedUpTunState = true;
  restoreWindowsForwarding();
  restoreMacTunDns();
  flushSystemDnsCacheSync();
}

function spawnSingbox() {
  let proc;
  try {
    proc = spawn(singboxPath, ['run', '-c', configPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...singboxEnv },
    });
  } catch (err) {
    lastError = `failed to spawn sing-box: ${err.message}`;
    logLine(`[helper] ${lastError}`);
    return null;
  }

  const record = { proc, exitedNow: false, exited: null };
  let resolveExit;
  record.exited = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const finalize = (info) => {
    if (record.exitedNow) return;
    record.exitedNow = true;
    if (child === record) child = null;
    resolveExit(info);
  };

  proc.once('error', (err) => {
    lastError = `sing-box error: ${err.message}`;
    logLine(`[helper] ${lastError}`);
    finalize({ error: err });
  });

  proc.once('exit', (code, signal) => {
    const wasRunning = !record.exitedNow;
    finalize({ code, signal });
    if (wasRunning) {
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      logLine(`[helper] sing-box pid ${record.proc.pid} exited (${detail})`);
      if (code !== 0 || signal) {
        lastError = `sing-box exited (${detail})`;
      }
      if (!reloading && !stopping && !exiting) {
        restoreMacTunDns();
      }
    }
  });

  const stdoutAppender = makeLineAppender('stdout');
  const stderrAppender = makeLineAppender('stderr');
  if (proc.stdout) {
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => stdoutAppender.push(chunk));
  }
  if (proc.stderr) {
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => stderrAppender.push(chunk));
  }
  proc.once('exit', () => {
    stdoutAppender.flush();
    stderrAppender.flush();
  });

  child = record;
  logLine(`[helper] spawned sing-box pid ${proc.pid}`);
  flushSystemDnsCache();
  schedulePostStartDnsFlush();
  return record;
}

/* -------------------------------------------------------------------------- */
/* shutdown                                                                   */
/* -------------------------------------------------------------------------- */

function shutdown(code) {
  if (exiting) return;
  exiting = true;
  logLine(`[helper] shutting down (code ${code})`);
  clearPostStartDnsFlush();

  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  if (server) {
    try {
      server.close();
    } catch {
      // ignore
    }
  }

  const record = child;
  child = null;

  const finish = () => {
    cleanupTunState();
    // Remove the handshake file only once sing-box is on its way out, so the
    // parent never sees a status file pointing at a live elevated process.
    removeStatusFile();
    if (!logStream) {
      process.exit(code);
      return;
    }
    let exited = false;
    const doExit = () => {
      if (exited) return;
      exited = true;
      process.exit(code);
    };
    const timer = setTimeout(doExit, 300);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      logStream.end(() => {
        clearTimeout(timer);
        doExit();
      });
    } catch {
      clearTimeout(timer);
      doExit();
    }
  };

  if (!record) {
    finish();
    return;
  }

  // Never leave an elevated, orphaned sing-box.exe behind.
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    finish();
  };
  const timer = setTimeout(done, 5000);
  if (typeof timer.unref === 'function') timer.unref();
  stopRecord(record).then(done, done);
}

/* -------------------------------------------------------------------------- */
/* HTTP server                                                                */
/* -------------------------------------------------------------------------- */

function sendJson(res, statusCode, payload, done) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = '{"ok":false}';
  }
  try {
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    if (typeof done === 'function') res.end(body, done);
    else res.end(body);
  } catch (err) {
    logLine(`[helper] failed to send response: ${err.message}`);
    try {
      res.destroy();
    } catch {
      // ignore
    }
    if (typeof done === 'function') done();
  }
}

/**
 * Answers one pending `/reload` that arrived while a reload was already
 * running, so a burst of requests (boot, health check, node switch,
 * subscription refresh) collapses into a single trailing restart instead of a
 * 409 the caller retries.
 */
let trailingReloadRes = null;

async function handleReload(res) {
  // A reload is a natural checkpoint: one synchronous size check here keeps a
  // long-lived helper under the cap even if sing-box is mostly quiet.
  rotateLogIfNeeded(true);

  if (reloading) {
    // Only one trailing reload is kept: the newest config is already on disk,
    // so the older queued request has nothing left to contribute.
    if (trailingReloadRes) {
      sendJson(trailingReloadRes, 200, {
        ok: true,
        coalesced: true,
        singboxPid: singboxPid(),
      });
    }
    trailingReloadRes = res;
    return;
  }

  reloading = true;
  logLine('[helper] reload requested');
  clearPostStartDnsFlush();
  try {
    // Run the forwarding check BEFORE stopping the current sing-box process.
    // Once the 30s probe cache expires, `suspendWindowsForwarding(false)` runs
    // a synchronous `powershell.exe` query that can take 4-8 seconds; doing it
    // while the previous core is still alive keeps reload network downtime
    // under ~300ms instead of creating a multi-second blackout where Windows
    // falls back to physical-adapter DNS and caches poisoned answers.
    suspendWindowsForwarding(false);

    const previous = child;
    // Detach first: the old process's exit handler must not clobber the new
    // child record once it fires.
    child = null;
    if (previous) {
      const stopped = await stopRecord(previous);
      if (!stopped) {
        // Never spawn on top of a live core. Two sing-box processes would both
        // own PrismXTUN and keep overwriting each other's routes, which looks
        // exactly like a flapping tunnel. Report it so the app can retry
        // instead of silently ending up in that state.
        child = previous;
        lastError = `old sing-box pid ${previous.proc.pid} did not exit; reload aborted`;
        logLine(`[helper] ${lastError}`);
        sendJson(res, 503, { ok: false, error: lastError, retryable: true });
        return;
      }
    }

    const record = spawnSingbox();
    scheduleForwardingRechecks();
    if (record) {
      lastError = null;
      if (isRunning()) setupMacTunDns();
    }
    writeStatusFile();

    sendJson(res, 200, { ok: true, singboxPid: singboxPid() });
  } catch (err) {
    lastError = `reload failed: ${err.message}`;
    logLine(`[helper] ${lastError}`);
    sendJson(res, 500, { ok: false, error: lastError });
  } finally {
    reloading = false;
  }

  const trailing = trailingReloadRes;
  trailingReloadRes = null;
  if (trailing) {
    logLine('[helper] running the coalesced reload');
    void handleReload(trailing);
  }
}

function handleStop(res) {
  stopping = true;
  clearForwardingRechecks();
  logLine('[helper] stop requested');

  // A reload queued behind the running one will never execute now; answer it so
  // the app does not sit on a half-open HTTP request.
  if (trailingReloadRes) {
    sendJson(trailingReloadRes, 503, { ok: false, error: 'shutting down' });
    trailingReloadRes = null;
  }

  const record = child;
  child = null;
  stopRecord(record).then(() => {
    removeStatusFile();
    // Respond only after sing-box is gone, then leave once the bytes flushed.
    sendJson(res, 200, { ok: true }, () => {
      setTimeout(() => shutdown(0), 10);
    });
  });
}

server = http.createServer((req, res) => {
  const provided = req.headers['x-tun-token'];
  if (typeof provided !== 'string' || provided !== token) {
    req.resume();
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  } catch {
    pathname = '/';
  }
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/u, '');
  }

  if (pathname === '/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      running: isRunning(),
      pid: process.pid,
      singboxPid: singboxPid(),
      lastError,
    });
    return;
  }

  if (pathname === '/reload') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    req.resume();
    if (stopping || exiting) {
      sendJson(res, 503, { ok: false, error: 'shutting down' });
      return;
    }
    // A reload that is already running is not an error: handleReload keeps one
    // trailing request and answers this one from it.
    void handleReload(res);
    return;
  }

  if (pathname === '/forwarding') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    req.resume();
    const disabled = suspendWindowsForwarding(true);
    sendJson(res, 200, { ok: true, disabled });
    return;
  }

  if (pathname === '/stop') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    req.resume();
    if (stopping || exiting) {
      sendJson(res, 200, { ok: true });
      return;
    }
    handleStop(res);
    return;
  }

  req.resume();
  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.on('error', (err) => {
  lastError = `http server error: ${err.message}`;
  logLine(`[helper] ${lastError}`);
  shutdown(1);
});

/* -------------------------------------------------------------------------- */
/* watchdog + lifecycle                                                       */
/* -------------------------------------------------------------------------- */

function isParentAlive() {
  if (!Number.isInteger(parentPid) || parentPid <= 0) return true;
  try {
    process.kill(parentPid, 0);
    return true;
  } catch {
    return false;
  }
}

function startWatchdog() {
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    logLine(`[helper] no valid parentPid (${String(bootstrap.parentPid)}); watchdog disabled`);
    return;
  }
  watchdogTimer = setInterval(() => {
    if (exiting) return;
    if (!isParentAlive()) {
      logLine(`[helper] parent pid ${parentPid} is gone, cleaning up`);
      shutdown(0);
    }
  }, WATCHDOG_INTERVAL_MS);
}

function start() {
  suspendWindowsForwarding();
  spawnSingbox();
  if (isRunning()) {
    setupMacTunDns();
  }
  scheduleForwardingRechecks();

  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    currentPort = address && typeof address === 'object' ? address.port : null;
    if (currentPort === null) {
      lastError = 'http server did not report a TCP port';
      logLine(`[helper] ${lastError}`);
      shutdown(1);
      return;
    }
    logLine(`[helper] listening on 127.0.0.1:${currentPort} (pid ${process.pid})`);
    writeStatusFile();
    startWatchdog();
  });
}

process.on('SIGINT', () => {
  logLine('[helper] received SIGINT');
  shutdown(0);
});

process.on('SIGTERM', () => {
  logLine('[helper] received SIGTERM');
  shutdown(0);
});

process.on('uncaughtException', (err) => {
  lastError = `uncaught exception: ${err && err.stack ? err.stack : String(err)}`;
  logLine(`[helper] ${lastError}`);
  shutdown(1);
});

process.on('unhandledRejection', (reason) => {
  logLine(`[helper] unhandled rejection: ${reason && reason.stack ? reason.stack : String(reason)}`);
});

start();
