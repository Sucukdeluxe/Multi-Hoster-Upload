'use strict';

const { setMaxListeners } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const { Readable } = require('node:stream');
const tls = require('node:tls');
const { Pool, buildConnector } = require('undici');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isLenientHttpHost,
  markLenientHttpHost,
} = require('./http-error-utils');

const DEFAULT_PROXY_LIST_URLS = [
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=7000&country=all&ssl=all&anonymity=all',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=7000&country=all',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
];

const BAN_509_DURATION_MS = 6 * 60 * 60 * 1000;
const SOFT_429_COOLDOWN_MS = 20 * 1000;
const LOCK_SINGLE_CONN_429_MS = 5 * 60 * 1000;
const DEFAULT_BLOCK_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 2500;
const DEFAULT_IDLE_TIMEOUT_MS = 8000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30000;
const DEFAULT_SOFT_COOLDOWN_MS = 10000;
const DEFAULT_PREWARM_COOLDOWN_MS = 3000;
const DEFAULT_PREWARM_TARGET_HEALTHY = 16;
const DEFAULT_PREWARM_MAX_PER_URL = 4;
const HARD_MAX_PREWARM_PER_URL = 6;
const DEFAULT_PROBE_CONCURRENCY = 48;
const DEFAULT_PROBE_BYTES = 65536;
const DEFAULT_MAX_PORTS_PER_IP = 2;
const DEFAULT_MAX_PORTS_PER_HOSTNAME = 64;
const DEFAULT_MAX_PORTS_PER_PRIVATE_GATEWAY = 2000;
const PRIVATE_LAN_GATEWAY_MIN_PORTS = 3;
const BACKCONNECT_GATEWAY_MIN_ENTRIES = 10;
const STATS_CACHE_TTL_MS = 100;
const GLOBAL_CONNECT_PACER_MAX_PER_TICK = 4;
const GLOBAL_CONNECT_PACER_TICK_MS = 25;
const GLOBAL_CONNECT_PACER_BURST = 24;
const GLOBAL_CONNECT_PACER_MAX_RATE_PER_SEC = 480;
const GLOBAL_CONNECT_PACER_MAX_BURST = 48;
const GLOBAL_CONNECT_PACER_RAMP_STEP = 60;
const GLOBAL_CONNECT_PACER_RAMP_INTERVAL_MS = 400;
const GLOBAL_CONNECT_PACER_IDLE_RESET_MS = 15000;
const GLOBAL_CONNECT_PACER_BACKOFF_RATE_PER_SEC = 80;
const GLOBAL_CONNECT_PACER_POLL_MS = 8;
const GLOBAL_CONNECT_PACER_CONGESTION_WINDOW_MS = 2000;
const GLOBAL_CONNECT_PACER_CONGESTION_THRESHOLD = 4;
const GLOBAL_CONNECT_PACER_CONGESTION_ERROR_RATIO = 0.20;
const GLOBAL_CONNECT_PACER_HOLD_MS = 2500;
const GLOBAL_CONNECT_PACER_RECOVERY_INTERVAL_MS = 500;
const GLOBAL_CONNECT_PACER_CEILING_DECAY_INTERVAL_MS = 3000;
const GLOBAL_CONNECT_PACER_BACKOFF_COOLDOWN_MS = 1000;
const GLOBAL_CONNECT_PACER_MAX_SUCCESS_SAMPLES = 2000;
const TAIL_THRESHOLD_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MIN_PRIVATE_RESERVE = 8;
const DEFAULT_PROXY_URL_REFRESH_MINUTES = 15;
const MIN_PROXY_URL_REFRESH_MINUTES = 5;
const MAX_PROXY_URL_REFRESH_MINUTES = 1440;
const DEFAULT_FAST_PROXY_EMA_BPS = 800000;
const POOL_DEMAND_TWO_CONN_MIN_BPS = 5000000;
const TIER0_ULTRA_MIN_BPS = 12000000;
const TIER0_MIN_BPS = 8000000;
const TIER1_MIN_BPS = 2000000;
const SLOW_PROXY_MAX_BPS = 1000000;
const PROBE_REAL_CHUNK_MIN_BYTES = 256 * 1024;
const EWMA_ALPHA = 0.35;
const EWMA_ALPHA_COLLAPSE = 0.65;
const FLAP_FAILURE_WINDOW_MS = 120000;
const FLAP_FAILURE_BLOCK_THRESHOLD = 3;
const MAX_TRICKLE_COOLDOWN_MS = 120000;
const DEFAULT_AUTH_FAST_FAIL_THRESHOLD = 8;
const PURGE_RATE_LIMIT_MS = 1000;
const MAX_POOL_CACHE_SIZE = 4096;
const MAX_TLS_SESSION_CACHE_SIZE = 256;
const POOL_KEEPALIVE_TIMEOUT_MS = 60000;
const POOL_KEEPALIVE_MAX_TIMEOUT_MS = 180000;
const POOL_KEEPALIVE_TIMEOUT_THRESHOLD_MS = 1000;
const FORWARD_SOCKET_HIGH_WATER_MARK = 256 * 1024;
const IDLE_SWEEP_INTERVAL_MS = 50;
const DEFAULT_TEST_PROBE_URL = 'http://speed.cloudflare.com/__down?bytes=524288';
const PUBLIC_IP_CACHE_TTL_MS = 5 * 60 * 1000;
const CHUNK_32_MIB = 32 * 1024 * 1024;
const CHUNK_16_MIB = 16 * 1024 * 1024;
const CHUNK_8_MIB = 8 * 1024 * 1024;
const CHUNK_4_MIB = 4 * 1024 * 1024;
const CHUNK_2_MIB = 2 * 1024 * 1024;
const CHUNK_1_MIB = 1024 * 1024;
const CHUNK_512_KIB = 512 * 1024;
const VERY_LARGE_FILE_PRIVATE_THRESHOLD_BYTES = 512 * 1024 * 1024;
const LARGE_FILE_PRIVATE_THRESHOLD_BYTES = 128 * 1024 * 1024;
const MID_FILE_PRIVATE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const FINAL_TAIL_THRESHOLD_BYTES = 16 * 1024 * 1024;
const HOT_SET_MIN_SIZE = 32;
const HOT_SET_MAX_SIZE = 320;
const HOT_SET_SLOT_MULTIPLIER = 2;
const FAST_HOT_MIN_SIZE = 16;
const FAST_HOT_SLOT_MULTIPLIER = 1.25;
const DISCOVERY_CAP_MIN = 280;
const DISCOVERY_CAP_MAX = 1200;
const DISCOVERY_CAP_SLOT_MULTIPLIER = 6;
const DISCOVERY_CONGESTED_CAP_MIN = 160;
const DISCOVERY_CONGESTED_CAP_MAX = 400;
const DISCOVERY_CONGESTED_CAP_SLOT_MULTIPLIER = 3.5;
const DISCOVERY_CONGESTED_INTERVAL_MS = 250;
const DISCOVERY_FILL_INTERVAL_MS = 60;
const DISCOVERY_WARM_FILL_INTERVAL_MS = 120;
const DISCOVERY_UPGRADE_INTERVAL_MS = 250;
const DISCOVERY_SLOW_REPLACE_INTERVAL_MS = 50;
const WARM_SOCKET_AFFINITY_BONUS = 1.35;
const WARM_SLOW_SOCKET_AFFINITY_BONUS = 1.05;
const LIVE_PREWARM_CONCURRENCY_CAP = 8;

const activeIdleTrackers = new Set();
let idleSweepTimer = null;
const tlsSessionCache = new Map();
let cachedPublicIp = null;
let cachedPublicIpAt = 0;

function noop() {}

function ensureIdleSweepTimer() {
  if (idleSweepTimer || activeIdleTrackers.size === 0) {
    return;
  }
  idleSweepTimer = setInterval(() => {
    if (activeIdleTrackers.size === 0) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
      return;
    }
    const now = Date.now();
    for (const tracker of activeIdleTrackers) {
      if (tracker.paused) {
        continue;
      }
      if (now - tracker.lastActivityMs >= tracker.idleTimeoutMs) {
        activeIdleTrackers.delete(tracker);
        tracker.onTimeout();
      }
    }
    if (activeIdleTrackers.size === 0 && idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
  }, IDLE_SWEEP_INTERVAL_MS);
  if (typeof idleSweepTimer.unref === 'function') {
    idleSweepTimer.unref();
  }
}

function registerIdleTracker(tracker) {
  activeIdleTrackers.add(tracker);
  ensureIdleSweepTimer();
}

function unregisterIdleTracker(tracker) {
  if (!tracker) {
    return;
  }
  activeIdleTrackers.delete(tracker);
  if (activeIdleTrackers.size === 0 && idleSweepTimer) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
}

function safeSetUnlimitedListeners(signal) {
  if (!signal || typeof setMaxListeners !== 'function') {
    return;
  }
  try {
    setMaxListeners(0, signal);
  } catch {}
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function destroyAgentSafe(agent) {
  if (!agent) {
    return Promise.resolve();
  }
  try {
    if (typeof agent.destroy === 'function') {
      const res = agent.destroy();
      if (res && typeof res.catch === 'function') {
        return res.catch(() => {});
      }
      return Promise.resolve();
    }
    if (typeof agent.close === 'function') {
      const res = agent.close();
      if (res && typeof res.catch === 'function') {
        return res.catch(() => {});
      }
    }
  } catch {}
  return Promise.resolve();
}

function closeAgentSafe(agent) {
  if (!agent) {
    return Promise.resolve();
  }
  try {
    if (typeof agent.close === 'function') {
      const res = agent.close();
      if (res && typeof res.catch === 'function') {
        return res.catch(() => {});
      }
      return Promise.resolve();
    }
    return destroyAgentSafe(agent);
  } catch {}
  return Promise.resolve();
}

function isPoolBusy(agent) {
  if (!agent || typeof agent !== 'object') {
    return false;
  }
  const stats = agent.stats;
  if (!stats || typeof stats !== 'object') {
    return false;
  }
  return (Number(stats.running) || 0) > 0 || (Number(stats.pending) || 0) > 0 || (Number(stats.queued) || 0) > 0;
}

function awaitWithSignal(promise, signal) {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason || createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      reject(signal.reason || createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function createTimeoutController(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || createAbortError());
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || createAbortError());
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Proxy request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function createSplitTimeoutController({
  connectTimeoutMs,
  idleTimeoutMs,
  totalTimeoutMs,
  externalSignal,
}) {
  const controller = new AbortController();
  let phase = 'connect';
  let timeoutError = null;
  let connectTimer = null;
  let totalTimer = null;
  let idleTracker = null;
  let activeStream = null;
  let cleanedUp = false;

  const triggerTimeout = (timeoutPhase, ms) => {
    if (cleanedUp || controller.signal.aborted) {
      return;
    }
    const err = new Error(`Proxy request ${timeoutPhase} timed out after ${ms}ms`);
    err.code = 'ETIMEDOUT';
    err.phase = timeoutPhase;
    timeoutError = err;
    controller.abort(err);
    if (activeStream && typeof activeStream.destroy === 'function') {
      try {
        activeStream.destroy(err);
      } catch {}
    }
  };

  const onExternalAbort = () => {
    const reason = (externalSignal && externalSignal.reason) || createAbortError();
    controller.abort(reason);
    if (activeStream && typeof activeStream.destroy === 'function') {
      try {
        activeStream.destroy(reason);
      } catch {}
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (!controller.signal.aborted && Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
    connectTimer = setTimeout(() => triggerTimeout('connect', connectTimeoutMs), connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') {
      connectTimer.unref();
    }
  }

  if (!controller.signal.aborted && Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0) {
    totalTimer = setTimeout(() => triggerTimeout('total', totalTimeoutMs), totalTimeoutMs);
    if (typeof totalTimer.unref === 'function') {
      totalTimer.unref();
    }
  }

  return {
    signal: controller.signal,
    getPhase: () => phase,
    getTimeoutError: () => timeoutError,
    attachStream: (stream) => {
      activeStream = stream;
    },
    markHeadersReceived: () => {
      if (phase === 'body' || cleanedUp) {
        return;
      }
      phase = 'body';
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (!controller.signal.aborted && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
        idleTracker = {
          lastActivityMs: Date.now(),
          idleTimeoutMs,
          paused: false,
          onTimeout: () => triggerTimeout('idle', idleTimeoutMs),
        };
        registerIdleTracker(idleTracker);
      }
    },
    touchActivity: () => {
      if (idleTracker && !cleanedUp) {
        idleTracker.lastActivityMs = Date.now();
      }
    },
    setIdlePaused: (paused) => {
      if (idleTracker && !cleanedUp) {
        idleTracker.paused = Boolean(paused);
        if (!idleTracker.paused) {
          idleTracker.lastActivityMs = Date.now();
        }
      }
    },
    cleanup: () => {
      cleanedUp = true;
      activeStream = null;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (idleTracker) {
        unregisterIdleTracker(idleTracker);
        idleTracker = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function resolveSplitTimeouts(options = {}) {
  const connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CONNECT_TIMEOUT_MS);
  const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? options.idleTimeoutMs
    : DEFAULT_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = Number.isFinite(options.totalTimeoutMs) && options.totalTimeoutMs > 0
    ? options.totalTimeoutMs
    : Math.max(DEFAULT_TOTAL_TIMEOUT_MS, connectTimeoutMs + idleTimeoutMs);
  return { connectTimeoutMs, idleTimeoutMs, totalTimeoutMs };
}

function normalizeSplitError(err, splitCtl) {
  const timeoutErr = splitCtl.getTimeoutError();
  if (timeoutErr) {
    return timeoutErr;
  }
  const code = err && (err.code || (err.cause && err.cause.code));
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    const wrapped = new Error(err.message || 'Proxy connect timed out');
    wrapped.code = 'ETIMEDOUT';
    wrapped.phase = 'connect';
    wrapped.cause = err;
    return wrapped;
  }
  if (err && err.code === 'ETIMEDOUT' && !err.phase) {
    err.phase = splitCtl.getPhase();
  }
  return err;
}

function normalizeProtocol(rawProtocol) {
  const lower = String(rawProtocol || '').trim().toLowerCase();
  if (lower === 'http' || lower === 'https') {
    return lower;
  }
  if (lower === 'socks5' || lower === 'socks5h' || lower === 'socks') {
    return 'socks5';
  }
  return null;
}

function isValidHostname(host) {
  if (!host || host.length > 253) {
    return false;
  }
  if (net.isIP(host) !== 0) {
    return true;
  }
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return false;
  }
  if (host.startsWith('-') || host.endsWith('-')) {
    return false;
  }
  return /^[a-z0-9.-]+$/i.test(host);
}

function isLoopbackHost(host) {
  const lower = String(host || '').toLowerCase();
  return lower === '127.0.0.1' || lower === '::1' || lower === 'localhost';
}

function isPrivateLanIp(host) {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw || net.isIP(raw) === 0) {
    return false;
  }
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (net.isIPv4(v4)) {
    const parts = v4.split('.');
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (raw === '::1') {
    return true;
  }
  return /^f[cd][0-9a-f]{2}:/.test(raw) || /^fe[89ab][0-9a-f]:/.test(raw);
}

function parsePortNumber(rawPort) {
  if (typeof rawPort !== 'string' || !/^\d{1,5}$/.test(rawPort)) {
    return null;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return port;
}

function parseHostPort(candidate, allowDefaultPort, protocol) {
  if (!candidate || /\s/.test(candidate)) {
    return null;
  }
  let host = '';
  let port = null;

  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']');
    if (closeIdx <= 1) {
      return null;
    }
    host = candidate.slice(1, closeIdx);
    if (net.isIPv6(host) === false) {
      return null;
    }
    const after = candidate.slice(closeIdx + 1);
    if (!after) {
      if (!allowDefaultPort) {
        return null;
      }
      port = protocol === 'https' ? 443 : protocol === 'socks5' ? 1080 : 80;
    } else if (after.startsWith(':')) {
      port = parsePortNumber(after.slice(1));
    } else {
      return null;
    }
  } else {
    const colonIdx = candidate.indexOf(':');
    if (colonIdx === -1) {
      if (!allowDefaultPort) {
        return null;
      }
      host = candidate;
      port = protocol === 'https' ? 443 : protocol === 'socks5' ? 1080 : 80;
    } else {
      if (candidate.indexOf(':', colonIdx + 1) !== -1) {
        return null;
      }
      host = candidate.slice(0, colonIdx);
      port = parsePortNumber(candidate.slice(colonIdx + 1));
    }
  }

  if (!host || !port || !isValidHostname(host)) {
    return null;
  }
  if (!allowDefaultPort && net.isIP(host) === 0 && !host.includes('.') && host.toLowerCase() !== 'localhost') {
    return null;
  }
  return { host, port };
}

function safeDecodeURIComponent(value) {
  if (!value || !value.includes('%')) {
    return value;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function tryDecodeMegaBasterdBase64(value) {
  if (value === '') {
    return '';
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    return null;
  }
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const buf = Buffer.from(normalized, 'base64');
    if (buf.length === 0) {
      return null;
    }
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function extractProxyListUrl(rawLine) {
  if (typeof rawLine !== 'string') {
    return null;
  }
  const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return null;
  }
  if (/^#\s*https?:\/\//i.test(trimmed)) {
    const candidate = trimmed.replace(/^#\s*/, '').trim();
    if (/\s/.test(candidate)) {
      return null;
    }
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return candidate;
      }
    } catch {}
    return null;
  }
  if (/^https?:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
    const schemeEnd = trimmed.indexOf('://') + 3;
    const slashIdx = trimmed.indexOf('/', schemeEnd);
    const queryIdx = trimmed.indexOf('?', schemeEnd);
    const hasQuery = queryIdx !== -1 && queryIdx < trimmed.length - 1;
    const hasNonRootPath = slashIdx !== -1 && slashIdx < trimmed.length - 1 && (queryIdx === -1 || slashIdx < queryIdx);
    if (!hasQuery && !hasNonRootPath) {
      return null;
    }
    try {
      const parsed = new URL(trimmed);
      const parsedHasPath = Boolean(parsed.pathname && parsed.pathname !== '/');
      const parsedHasQuery = Boolean(parsed.search);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname && (parsedHasPath || parsedHasQuery)) {
        return trimmed;
      }
    } catch {}
  }
  return null;
}

function parseProxyLine(rawLine, defaultProtocol = 'http', options = {}) {
  if (typeof rawLine !== 'string') {
    return null;
  }
  const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
  if (!trimmed || trimmed.startsWith('#') || /\s/.test(trimmed)) {
    return null;
  }
  if (!(options && options._skipListUrlCheck === true) && extractProxyListUrl(trimmed)) {
    return null;
  }

  let protocol = normalizeProtocol(defaultProtocol) || 'http';
  let hasExplicitScheme = false;
  let rest = trimmed;

  if (rest.startsWith('*')) {
    protocol = 'socks5';
    hasExplicitScheme = true;
    rest = rest.slice(1);
  } else {
    const schemeIdx = rest.indexOf('://');
    if (schemeIdx > 0) {
      const rawScheme = rest.slice(0, schemeIdx);
      const normalizedScheme = normalizeProtocol(rawScheme);
      if (!normalizedScheme) {
        return null;
      }
      protocol = normalizedScheme;
      hasExplicitScheme = true;
      rest = rest.slice(schemeIdx + 3);
      if (rest.endsWith('/')) {
        rest = rest.slice(0, -1);
      }
    }
  }

  if (!rest) {
    return null;
  }

  let host = '';
  let port = null;
  let username = '';
  let password = '';

  let parsedViaAt = false;
  if (rest.includes('@')) {
    const lastAt = rest.lastIndexOf('@');
    const leftOfLast = rest.slice(0, lastAt);
    const rightOfLast = rest.slice(lastAt + 1);
    const hpRight = parseHostPort(rightOfLast, hasExplicitScheme, protocol);

    if (hpRight && leftOfLast.length > 0) {
      host = hpRight.host;
      port = hpRight.port;
      const colonIdx = leftOfLast.indexOf(':');
      if (colonIdx === -1) {
        username = safeDecodeURIComponent(leftOfLast);
        password = '';
      } else {
        username = safeDecodeURIComponent(leftOfLast.slice(0, colonIdx));
        password = safeDecodeURIComponent(leftOfLast.slice(colonIdx + 1));
      }
      parsedViaAt = true;
    } else {
      const firstAt = rest.indexOf('@');
      const leftOfFirst = rest.slice(0, firstAt);
      const rightOfFirst = rest.slice(firstAt + 1);
      const hpLeft = parseHostPort(leftOfFirst, false, protocol);
      const authColonIdx = rightOfFirst.indexOf(':');
      if (hpLeft && authColonIdx !== -1) {
        const decodedUser = tryDecodeMegaBasterdBase64(rightOfFirst.slice(0, authColonIdx));
        const decodedPass = tryDecodeMegaBasterdBase64(rightOfFirst.slice(authColonIdx + 1));
        if (decodedUser !== null && decodedPass !== null) {
          host = hpLeft.host;
          port = hpLeft.port;
          username = decodedUser;
          password = decodedPass;
          parsedViaAt = true;
        }
      }
    }
  }

  if (!parsedViaAt) {
    const colonParts = rest.startsWith('[') ? [] : rest.split(':');
    if (colonParts.length >= 4 && !net.isIPv6(rest)) {
      const hp = parseHostPort(`${colonParts[0]}:${colonParts[1]}`, false, protocol);
      if (!hp || !colonParts[2]) {
        return null;
      }
      host = hp.host;
      port = hp.port;
      username = colonParts[2];
      password = colonParts.slice(3).join(':');
    } else {
      if (rest.includes('@')) {
        return null;
      }
      const hp = parseHostPort(rest, hasExplicitScheme, protocol);
      if (!hp) {
        return null;
      }
      host = hp.host;
      port = hp.port;
    }
  }

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  const tierArg = typeof options === 'string' ? options : (options && options.tier);
  const tier = tierArg === 'public' ? 'public' : 'private';
  const authPart = username
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
    : '';
  const hostFormatted = host.includes(':') ? `[${host}]` : host;
  const url = `${protocol}://${authPart}${hostFormatted}:${port}`;
  const redactedUrl = `${protocol}://${hostFormatted}:${port}`;
  const key = username ? `${protocol}://${username}@${hostFormatted}:${port}` : redactedUrl;

  return {
    key,
    protocol,
    host,
    port,
    username,
    password,
    url,
    redactedUrl,
    tier,
  };
}

function parseProxyConfig(rawProxyConfig, options = {}) {
  const inlineProxies = [];
  const listUrls = [];
  const seenProxyKeys = new Set();
  const seenListUrls = new Set();
  let invalidCount = 0;

  const defaultProtocol = (options && options.defaultProtocol) || 'http';
  const tier = (options && options.tier) === 'public' ? 'public' : 'private';

  const lines = Array.isArray(rawProxyConfig)
    ? rawProxyConfig.flatMap((item) => String(item || '').split(/[\r\n]+/))
    : typeof rawProxyConfig === 'string'
      ? rawProxyConfig.split(/[\r\n]+/)
      : [];

  for (const line of lines) {
    const trimmed = String(line || '').replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      continue;
    }
    const listUrl = extractProxyListUrl(trimmed);
    if (listUrl) {
      if (!seenListUrls.has(listUrl)) {
        seenListUrls.add(listUrl);
        listUrls.push(listUrl);
      }
      continue;
    }
    if (trimmed.startsWith('#')) {
      continue;
    }
    const entry = parseProxyLine(trimmed, defaultProtocol, { tier, _skipListUrlCheck: true });
    if (entry) {
      if (!seenProxyKeys.has(entry.key)) {
        seenProxyKeys.add(entry.key);
        inlineProxies.push(entry);
      }
    } else {
      invalidCount += 1;
    }
  }

  return { inlineProxies, listUrls, invalidCount };
}

function inferDefaultProtocolForListUrl(listUrl) {
  if (/socks5/i.test(listUrl)) {
    return 'socks5';
  }
  return 'http';
}

function encodeSocks5Address(host) {
  if (net.isIPv4(host)) {
    const octets = host.split('.').map((n) => Number(n));
    return Buffer.from([0x01, ...octets]);
  }
  if (net.isIPv6(host)) {
    const raw = expandIpv6ToBuffer(host);
    if (raw) {
      return Buffer.concat([Buffer.from([0x04]), raw]);
    }
  }
  const hostBytes = Buffer.from(host, 'utf8');
  if (hostBytes.length > 255) {
    throw new Error('SOCKS5 hostname too long');
  }
  return Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
}

function expandIpv6ToBuffer(ip) {
  let clean = ip.replace(/^\[|\]$/g, '');
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.includes('.')) {
    const ipv4Part = clean.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Part)) {
      return null;
    }
    const octets = ipv4Part.split('.').map((n) => Number(n));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parts = clean.split('::');
  if (parts.length > 2) {
    return null;
  }
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  if (parts.length === 1 && left.length !== 8) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 0) {
    return null;
  }
  const full = parts.length === 2
    ? [...left, ...new Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) {
    return null;
  }
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/i.test(full[i])) {
      return null;
    }
    const val = parseInt(full[i], 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) {
      return null;
    }
    buf.writeUInt16BE(val, i * 2);
  }
  return buf;
}

function createSocketByteReader(socket, signal) {
  let buffered = Buffer.alloc(0);
  let ended = false;
  let streamError = null;
  const waiters = [];

  const notifyWaiters = () => {
    while (waiters.length > 0) {
      const waiter = waiters[0];
      if (streamError) {
        waiters.shift();
        waiter.reject(streamError);
        continue;
      }
      if (waiter.type === 'exact') {
        if (buffered.length >= waiter.count) {
          waiters.shift();
          const out = buffered.subarray(0, waiter.count);
          buffered = buffered.subarray(waiter.count);
          waiter.resolve(out);
          continue;
        }
        if (ended) {
          waiters.shift();
          waiter.reject(new Error('Unexpected EOF on proxy socket'));
          continue;
        }
        break;
      }
      if (waiter.type === 'until') {
        const idx = buffered.indexOf(waiter.delimiter);
        if (idx !== -1) {
          waiters.shift();
          const endIdx = idx + waiter.delimiter.length;
          const out = buffered.subarray(0, endIdx);
          buffered = buffered.subarray(endIdx);
          waiter.resolve(out);
          continue;
        }
        if (buffered.length > waiter.maxBytes) {
          waiters.shift();
          waiter.reject(new Error('Proxy response header exceeded maximum length'));
          continue;
        }
        if (ended) {
          waiters.shift();
          waiter.reject(new Error('Unexpected EOF while reading proxy response headers'));
          continue;
        }
        break;
      }
    }
  };

  const onData = (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    notifyWaiters();
  };
  const onEnd = () => {
    ended = true;
    notifyWaiters();
  };
  const onError = (err) => {
    streamError = err;
    notifyWaiters();
  };
  const onClose = () => {
    ended = true;
    notifyWaiters();
  };
  const onAbort = () => {
    streamError = (signal && signal.reason) || createAbortError();
    socket.destroy(streamError);
    notifyWaiters();
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);
  socket.on('close', onClose);
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    readExact(count) {
      if (streamError) {
        return Promise.reject(streamError);
      }
      if (buffered.length >= count) {
        const out = buffered.subarray(0, count);
        buffered = buffered.subarray(count);
        return Promise.resolve(out);
      }
      if (ended) {
        return Promise.reject(new Error('Unexpected EOF on proxy socket'));
      }
      return new Promise((resolve, reject) => {
        waiters.push({ type: 'exact', count, resolve, reject });
      });
    },
    readUntil(delimiter, maxBytes = 16384) {
      if (streamError) {
        return Promise.reject(streamError);
      }
      const idx = buffered.indexOf(delimiter);
      if (idx !== -1) {
        const endIdx = idx + delimiter.length;
        const out = buffered.subarray(0, endIdx);
        buffered = buffered.subarray(endIdx);
        return Promise.resolve(out);
      }
      if (ended) {
        return Promise.reject(new Error('Unexpected EOF while reading proxy response headers'));
      }
      return new Promise((resolve, reject) => {
        waiters.push({ type: 'until', delimiter, maxBytes, resolve, reject });
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      socket.pause();
      return buffered;
    },
  };
}

function writeAll(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

function buildProxyAuthHeader(proxyEntry) {
  if (!proxyEntry || !proxyEntry.username) {
    return null;
  }
  const encoded = Buffer.from(`${proxyEntry.username}:${proxyEntry.password || ''}`, 'utf8').toString('base64');
  return `Basic ${encoded}`;
}

function createGlobalConnectPacer(
  maxPerTick = GLOBAL_CONNECT_PACER_MAX_PER_TICK,
  tickMs = GLOBAL_CONNECT_PACER_TICK_MS
) {
  const baseRatePerSec = Math.max(1, (maxPerTick * 1000) / Math.max(1, tickMs));
  const maxRatePerSec = Math.max(baseRatePerSec, GLOBAL_CONNECT_PACER_MAX_RATE_PER_SEC);
  const backoffFloorPerSec = Math.max(1, Math.min(baseRatePerSec, GLOBAL_CONNECT_PACER_BACKOFF_RATE_PER_SEC, Math.floor(baseRatePerSec * 0.5) || 1));
  const ceilingFloorPerSec = Math.max(backoffFloorPerSec, Math.floor(baseRatePerSec * 0.75));
  const baseBurst = Math.max(maxPerTick, GLOBAL_CONNECT_PACER_BURST);
  const maxBurst = Math.max(baseBurst, GLOBAL_CONNECT_PACER_MAX_BURST);
  let currentRatePerSec = baseRatePerSec;
  let softCeilingPerSec = maxRatePerSec;
  let currentBurst = baseBurst;
  let tokens = currentBurst;
  let refillTimer = null;
  let lastRefillMs = Date.now();
  let lastAcquireMs = 0;
  let holdUntilMs = 0;
  let lastBackoffMs = 0;
  let lastRecoveryMs = 0;
  let lastCeilingRecoveryMs = 0;
  let lastRampMs = 0;
  let queuedSinceMs = 0;
  const errorEvents = [];
  const successTimestamps = [];
  const liveQueue = [];
  const probeQueue = [];

  const getQueuedCount = () => liveQueue.length + probeQueue.length;

  const pruneWindow = (now) => {
    const cutoff = now - GLOBAL_CONNECT_PACER_CONGESTION_WINDOW_MS;
    while (errorEvents.length > 0 && errorEvents[0].ts < cutoff) {
      errorEvents.shift();
    }
    while (successTimestamps.length > 0 && successTimestamps[0] < cutoff) {
      successTimestamps.shift();
    }
  };

  const resetIfIdle = (now) => {
    if (lastAcquireMs > 0 && getQueuedCount() === 0 && now - lastAcquireMs >= GLOBAL_CONNECT_PACER_IDLE_RESET_MS) {
      currentRatePerSec = baseRatePerSec;
      softCeilingPerSec = maxRatePerSec;
      currentBurst = baseBurst;
      tokens = currentBurst;
      holdUntilMs = 0;
      lastBackoffMs = 0;
      lastRecoveryMs = 0;
      lastCeilingRecoveryMs = 0;
      lastRampMs = 0;
      queuedSinceMs = 0;
      errorEvents.length = 0;
      successTimestamps.length = 0;
      lastRefillMs = now;
    }
  };

  const refillTokens = (now = Date.now()) => {
    const elapsedMs = Math.max(0, now - lastRefillMs);
    if (elapsedMs > 0) {
      tokens = Math.min(currentBurst, tokens + (elapsedMs * currentRatePerSec) / 1000);
      lastRefillMs = now;
    }
  };

  const nextWaiter = () => {
    while (liveQueue.length > 0) {
      const waiter = liveQueue.shift();
      if (!waiter.done) {
        return waiter;
      }
    }
    while (probeQueue.length > 0) {
      const waiter = probeQueue.shift();
      if (!waiter.done) {
        return waiter;
      }
    }
    return null;
  };

  const pump = () => {
    refillTokens();
    while (tokens >= 1 && getQueuedCount() > 0) {
      const waiter = nextWaiter();
      if (!waiter) {
        break;
      }
      waiter.done = true;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      tokens -= 1;
      waiter.resolve();
    }
    if (liveQueue.length === 0) {
      queuedSinceMs = 0;
    }
  };

  const scheduleRefill = () => {
    if (refillTimer) {
      return;
    }
    const msToNextToken = tokens >= 1
      ? 1
      : Math.max(GLOBAL_CONNECT_PACER_POLL_MS, Math.ceil(((1 - tokens) * 1000) / currentRatePerSec));
    refillTimer = setTimeout(() => {
      refillTimer = null;
      pump();
      if (getQueuedCount() > 0) {
        scheduleRefill();
      }
    }, msToNextToken);
    if (typeof refillTimer.unref === 'function') {
      refillTimer.unref();
    }
  };

  const recordCongestion = (nowOrProxyKey = Date.now(), maybeProxyKey = '') => {
    let now;
    let proxyKey;
    if (typeof nowOrProxyKey === 'number' && Number.isFinite(nowOrProxyKey)) {
      now = nowOrProxyKey;
      proxyKey = maybeProxyKey ? String(maybeProxyKey) : '';
    } else if (typeof nowOrProxyKey === 'string') {
      now = Date.now();
      proxyKey = nowOrProxyKey;
    } else {
      now = Date.now();
      proxyKey = maybeProxyKey ? String(maybeProxyKey) : '';
    }

    pruneWindow(now);
    errorEvents.push({ ts: now, key: proxyKey });

    let hasAnyKey = false;
    const distinctKeys = new Set();
    for (let i = 0; i < errorEvents.length; i += 1) {
      if (errorEvents[i].key) {
        hasAnyKey = true;
        distinctKeys.add(errorEvents[i].key);
      }
    }
    const distinctErrorCount = hasAnyKey ? distinctKeys.size : errorEvents.length;
    if (distinctErrorCount < GLOBAL_CONNECT_PACER_CONGESTION_THRESHOLD) {
      return;
    }

    const totalOutcomes = errorEvents.length + successTimestamps.length;
    const errorRatio = totalOutcomes > 0 ? errorEvents.length / totalOutcomes : 1;
    const isSystemicCongestion =
      successTimestamps.length === 0 ||
      errorRatio >= GLOBAL_CONNECT_PACER_CONGESTION_ERROR_RATIO;
    if (!isSystemicCongestion) {
      return;
    }

    if (lastBackoffMs > 0 && now - lastBackoffMs < GLOBAL_CONNECT_PACER_BACKOFF_COOLDOWN_MS) {
      return;
    }

    const nextRate = Math.max(backoffFloorPerSec, Math.floor(currentRatePerSec * 0.72));
    softCeilingPerSec = Math.max(
      ceilingFloorPerSec,
      Math.min(softCeilingPerSec, Math.floor(currentRatePerSec * 0.88))
    );
    currentRatePerSec = Math.min(softCeilingPerSec, nextRate);
    currentBurst = Math.max(4, Math.min(baseBurst, Math.floor(currentBurst * 0.6)));
    tokens = Math.min(tokens, currentBurst);
    holdUntilMs = now + GLOBAL_CONNECT_PACER_HOLD_MS;
    lastBackoffMs = now;
    lastRecoveryMs = now;
    lastCeilingRecoveryMs = now;
    queuedSinceMs = 0;
    errorEvents.length = 0;
  };

  const recordSuccess = (now = Date.now()) => {
    pruneWindow(now);
    successTimestamps.push(now);
    if (successTimestamps.length > GLOBAL_CONNECT_PACER_MAX_SUCCESS_SAMPLES) {
      successTimestamps.splice(0, successTimestamps.length - GLOBAL_CONNECT_PACER_MAX_SUCCESS_SAMPLES);
    }
    if (now < holdUntilMs) {
      return;
    }
    const totalOutcomes = errorEvents.length + successTimestamps.length;
    const errorRatio = totalOutcomes > 0 ? errorEvents.length / totalOutcomes : 0;

    if (
      softCeilingPerSec < maxRatePerSec &&
      errorRatio < 0.05 &&
      now - lastCeilingRecoveryMs >= GLOBAL_CONNECT_PACER_CEILING_DECAY_INTERVAL_MS
    ) {
      const ceilingStep = Math.max(20, Math.round((maxRatePerSec - baseRatePerSec) * 0.15));
      softCeilingPerSec = Math.min(maxRatePerSec, softCeilingPerSec + ceilingStep);
      lastCeilingRecoveryMs = now;
    }

    if (currentRatePerSec < baseRatePerSec) {
      if (now - lastRecoveryMs >= GLOBAL_CONNECT_PACER_RECOVERY_INTERVAL_MS) {
        const recoveryStep = Math.max(12, Math.round((baseRatePerSec - backoffFloorPerSec) * 0.25));
        const targetBase = Math.min(baseRatePerSec, softCeilingPerSec);
        currentRatePerSec = Math.min(targetBase, currentRatePerSec + recoveryStep);
        if (currentRatePerSec >= baseRatePerSec) {
          currentBurst = baseBurst;
        } else {
          const progress = Math.max(0, (currentRatePerSec - backoffFloorPerSec) / Math.max(1, baseRatePerSec - backoffFloorPerSec));
          currentBurst = Math.min(baseBurst, Math.max(currentBurst, Math.round(4 + progress * (baseBurst - 4))));
        }
        lastRecoveryMs = now;
        pump();
      }
      return;
    }

    if (
      errorRatio < 0.05 &&
      liveQueue.length > 0 &&
      queuedSinceMs > 0 &&
      now - queuedSinceMs >= GLOBAL_CONNECT_PACER_RAMP_INTERVAL_MS &&
      currentRatePerSec < softCeilingPerSec &&
      now - lastRampMs >= GLOBAL_CONNECT_PACER_RAMP_INTERVAL_MS
    ) {
      currentRatePerSec = Math.min(softCeilingPerSec, currentRatePerSec + GLOBAL_CONNECT_PACER_RAMP_STEP);
      currentBurst = Math.min(maxBurst, currentBurst + 4);
      lastRampMs = now;
      pump();
    }
  };

  const isCongested = (now = Date.now()) => {
    resetIfIdle(now);
    return currentRatePerSec < baseRatePerSec || now < holdUntilMs;
  };

  const getState = (now = Date.now()) => {
    resetIfIdle(now);
    pruneWindow(now);
    return {
      baseRatePerSec,
      maxRatePerSec,
      currentRatePerSec,
      softCeilingPerSec,
      currentBurst,
      tokens,
      queued: getQueuedCount(),
      liveQueued: liveQueue.length,
      probeQueued: probeQueue.length,
      holdUntilMs,
      congested: isCongested(now),
      recentErrors: errorEvents.length,
      recentSuccesses: successTimestamps.length,
    };
  };

  const acquire = (signal, opts = null) => {
    if (signal && signal.aborted) {
      return Promise.reject(signal.reason || createAbortError());
    }
    const isPriority = !(opts && opts.priority === false);
    const now = Date.now();
    resetIfIdle(now);
    lastAcquireMs = now;
    refillTokens(now);
    const canBypassQueue = isPriority ? liveQueue.length === 0 : getQueuedCount() === 0;
    if (tokens >= 1 && canBypassQueue) {
      tokens -= 1;
      return Promise.resolve();
    }
    if (isPriority && queuedSinceMs === 0) {
      queuedSinceMs = now;
    }
    const targetQueue = isPriority ? liveQueue : probeQueue;
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null, done: false };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.done) {
            return;
          }
          waiter.done = true;
          const idx = targetQueue.indexOf(waiter);
          if (idx !== -1) {
            targetQueue.splice(idx, 1);
          }
          if (liveQueue.length === 0) {
            queuedSinceMs = 0;
          }
          reject(signal.reason || createAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      targetQueue.push(waiter);
      scheduleRefill();
    });
  };

  return { acquire, recordCongestion, recordSuccess, isCongested, getState };
}

const globalConnectPacer = createGlobalConnectPacer();

function acquireGlobalConnectSlot(signal) {
  return globalConnectPacer.acquire(signal);
}

function consumePrePacedTicket(pacerState) {
  if (!pacerState || !Array.isArray(pacerState.tickets)) {
    return false;
  }
  while (pacerState.tickets.length > 0) {
    const ticket = pacerState.tickets.shift();
    if (ticket && !ticket.used) {
      ticket.used = true;
      return true;
    }
  }
  return false;
}

function createPacedForwardConnector(connectTimeoutMs, connectPacer = globalConnectPacer, pacerState = null) {
  const pacer = connectPacer || globalConnectPacer;
  const baseConnect = buildConnector({
    timeout: connectTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelay: 5000,
    noDelay: true,
    highWaterMark: FORWARD_SOCKET_HIGH_WATER_MARK,
  });
  return (opts, callback) => {
    const signal = opts && opts.signal;
    if (consumePrePacedTicket(pacerState)) {
      if (signal && signal.aborted) {
        callback(signal.reason || createAbortError());
        return;
      }
      baseConnect(opts, callback);
      return;
    }
    pacer.acquire(signal).then(
      () => {
        if (signal && signal.aborted) {
          callback(signal.reason || createAbortError());
          return;
        }
        baseConnect(opts, callback);
      },
      (err) => {
        callback(err);
      }
    );
  };
}

async function connectRawTcp(host, port, signal, useTls, tlsOpts, connectPacer = globalConnectPacer, pacerState = null) {
  if (!consumePrePacedTicket(pacerState)) {
    await (connectPacer || globalConnectPacer).acquire(signal);
  }
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || createAbortError());
      return;
    }
    const sock = useTls
      ? tls.connect({
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        highWaterMark: FORWARD_SOCKET_HIGH_WATER_MARK,
        ...(tlsOpts || {}),
      })
      : net.connect({ host, port, highWaterMark: FORWARD_SOCKET_HIGH_WATER_MARK });

    const connectEvent = useTls ? 'secureConnect' : 'connect';
    const onConnect = () => {
      cleanup();
      if (typeof sock.setNoDelay === 'function') {
        sock.setNoDelay(true);
      }
      if (typeof sock.setKeepAlive === 'function') {
        sock.setKeepAlive(true, 5000);
      }
      resolve(sock);
    };
    const onError = (err) => {
      cleanup();
      sock.on('error', noop);
      sock.destroy();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      sock.on('error', noop);
      const err = (signal && signal.reason) || createAbortError();
      sock.destroy();
      reject(err);
    };
    const cleanup = () => {
      sock.off(connectEvent, onConnect);
      sock.off('error', onError);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    sock.once(connectEvent, onConnect);
    sock.once('error', onError);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function upgradeToTls(rawSocket, targetHost, targetPort, signal, requestTls) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || createAbortError());
      return;
    }
    const sessionKey = `${targetHost}:${targetPort}`;
    const cachedSession = tlsSessionCache.get(sessionKey);
    const tlsOpts = {
      socket: rawSocket,
      servername: net.isIP(targetHost) ? undefined : targetHost,
      ALPNProtocols: ['http/1.1'],
      ...(cachedSession ? { session: cachedSession } : {}),
      ...(requestTls || {}),
    };
    const tlsSock = tls.connect(tlsOpts);
    const onSecureConnect = () => {
      cleanup();
      resolve(tlsSock);
    };
    const onSession = (session) => {
      if (!session) {
        return;
      }
      if (tlsSessionCache.has(sessionKey)) {
        tlsSessionCache.delete(sessionKey);
      } else if (tlsSessionCache.size >= MAX_TLS_SESSION_CACHE_SIZE) {
        const oldestKey = tlsSessionCache.keys().next().value;
        if (oldestKey !== undefined) {
          tlsSessionCache.delete(oldestKey);
        }
      }
      tlsSessionCache.set(sessionKey, session);
    };
    const onError = (err) => {
      cleanup();
      tlsSock.on('error', noop);
      tlsSock.destroy();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      tlsSock.on('error', noop);
      const err = (signal && signal.reason) || createAbortError();
      tlsSock.destroy();
      reject(err);
    };
    const cleanup = () => {
      tlsSock.off('secureConnect', onSecureConnect);
      tlsSock.off('error', onError);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    tlsSock.once('session', onSession);
    tlsSock.once('secureConnect', onSecureConnect);
    tlsSock.once('error', onError);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function createConnectTunnelConnector(proxyEntry, connectTimeoutMs, requestTls, connectPacer = globalConnectPacer, pacerState = null) {
  const proxyAuth = buildProxyAuthHeader(proxyEntry);
  const proxyIsTls = proxyEntry.protocol === 'https';

  return (opts, callback) => {
    let settled = false;
    const finish = (err, stream) => {
      if (settled) {
        return;
      }
      settled = true;
      callback(err, stream);
    };

    const timeoutCtl = createTimeoutController(connectTimeoutMs, opts && opts.signal);
    const targetHost = opts.hostname;
    const isTargetHttps = opts.protocol === 'https:';
    const targetPort = Number(opts.port || (isTargetHttps ? 443 : 80));
    const authority = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;

    (async () => {
      let rawSocket = null;
      try {
        rawSocket = await connectRawTcp(
          proxyEntry.host,
          proxyEntry.port,
          timeoutCtl.signal,
          proxyIsTls,
          null,
          connectPacer,
          pacerState
        );
        const reader = createSocketByteReader(rawSocket, timeoutCtl.signal);
        const authLine = proxyAuth ? `Proxy-Authorization: ${proxyAuth}\r\n` : '';
        const connectReq =
          `CONNECT ${authority} HTTP/1.1\r\n` +
          `Host: ${authority}\r\n` +
          'Proxy-Connection: keep-alive\r\n' +
          authLine +
          '\r\n';
        await writeAll(rawSocket, connectReq);

        const headerBuf = await reader.readUntil('\r\n\r\n');
        const leftover = reader.detach();
        const statusLine = headerBuf.toString('latin1').split('\r\n')[0] || '';
        const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

        if (statusCode !== 200) {
          rawSocket.destroy();
          const err = new Error(`Proxy CONNECT rejected with HTTP ${statusCode || 'unknown'}`);
          if (statusCode > 0) {
            err.proxyStatusCode = statusCode;
            err.statusCode = statusCode;
          }
          if (statusCode === 407) {
            err.code = 'PROXY_AUTH_REQUIRED';
          } else if (statusCode === 403) {
            err.code = 'PROXY_FORBIDDEN';
          }
          throw err;
        }

        if (leftover && leftover.length > 0) {
          rawSocket.unshift(leftover);
        }

        const stream = isTargetHttps
          ? await upgradeToTls(rawSocket, targetHost, targetPort, timeoutCtl.signal, requestTls)
          : rawSocket;
        timeoutCtl.cleanup();
        finish(null, stream);
      } catch (err) {
        timeoutCtl.cleanup();
        if (rawSocket && !rawSocket.destroyed) {
          rawSocket.destroy();
        }
        if (timeoutCtl.isTimedOut() && err && !err.phase) {
          err.code = 'ETIMEDOUT';
          err.phase = 'connect';
        }
        finish(err);
      }
    })();
  };
}

function createSocks5Connector(proxyEntry, connectTimeoutMs, requestTls, connectPacer = globalConnectPacer, pacerState = null) {
  return (opts, callback) => {
    let settled = false;
    const finish = (err, stream) => {
      if (settled) {
        return;
      }
      settled = true;
      callback(err, stream);
    };

    const timeoutCtl = createTimeoutController(connectTimeoutMs, opts && opts.signal);
    const targetHost = opts.hostname;
    const isTargetHttps = opts.protocol === 'https:';
    const targetPort = Number(opts.port || (isTargetHttps ? 443 : 80));

    (async () => {
      let rawSocket = null;
      try {
        rawSocket = await connectRawTcp(
          proxyEntry.host,
          proxyEntry.port,
          timeoutCtl.signal,
          false,
          null,
          connectPacer,
          pacerState
        );
        const reader = createSocketByteReader(rawSocket, timeoutCtl.signal);
        const hasAuth = Boolean(proxyEntry.username);
        const greeting = hasAuth
          ? Buffer.from([0x05, 0x02, 0x00, 0x02])
          : Buffer.from([0x05, 0x01, 0x00]);
        await writeAll(rawSocket, greeting);

        const methodReply = await reader.readExact(2);
        if (methodReply[0] !== 0x05) {
          throw new Error(`Invalid SOCKS5 version reply: ${methodReply[0]}`);
        }
        if (methodReply[1] === 0x02) {
          if (!hasAuth) {
            const err = new Error('SOCKS5 proxy requested authentication');
            err.proxyStatusCode = 407;
            err.statusCode = 407;
            err.code = 'PROXY_AUTH_REQUIRED';
            throw err;
          }
          const userBuf = Buffer.from(proxyEntry.username, 'utf8');
          const passBuf = Buffer.from(proxyEntry.password || '', 'utf8');
          if (userBuf.length > 255 || passBuf.length > 255) {
            throw new Error('SOCKS5 username/password exceeds 255 bytes');
          }
          const authPacket = Buffer.concat([
            Buffer.from([0x01, userBuf.length]),
            userBuf,
            Buffer.from([passBuf.length]),
            passBuf,
          ]);
          await writeAll(rawSocket, authPacket);
          const authReply = await reader.readExact(2);
          if (authReply[1] !== 0x00) {
            const err = new Error('SOCKS5 authentication failed');
            err.proxyStatusCode = 407;
            err.statusCode = 407;
            err.code = 'PROXY_AUTH_REQUIRED';
            throw err;
          }
        } else if (methodReply[1] === 0xff) {
          const err = new Error('SOCKS5 proxy rejected authentication methods');
          err.proxyStatusCode = 407;
          err.statusCode = 407;
          err.code = 'PROXY_AUTH_REQUIRED';
          throw err;
        } else if (methodReply[1] !== 0x00) {
          throw new Error(`SOCKS5 no acceptable auth method: ${methodReply[1]}`);
        }

        const addrBuf = encodeSocks5Address(targetHost);
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        const connectReq = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]);
        await writeAll(rawSocket, connectReq);

        const connectHeader = await reader.readExact(4);
        if (connectHeader[0] !== 0x05 || connectHeader[1] !== 0x00) {
          const err = new Error(`SOCKS5 connect failed with code ${connectHeader[1]}`);
          if (connectHeader[1] === 0x02) {
            err.proxyStatusCode = 403;
            err.statusCode = 403;
            err.code = 'PROXY_FORBIDDEN';
          }
          throw err;
        }
        const atyp = connectHeader[3];
        if (atyp === 0x01) {
          await reader.readExact(6);
        } else if (atyp === 0x03) {
          const lenBuf = await reader.readExact(1);
          await reader.readExact(lenBuf[0] + 2);
        } else if (atyp === 0x04) {
          await reader.readExact(18);
        } else {
          throw new Error(`Unsupported SOCKS5 ATYP: ${atyp}`);
        }

        const leftover = reader.detach();
        if (leftover && leftover.length > 0) {
          rawSocket.unshift(leftover);
        }

        const stream = isTargetHttps
          ? await upgradeToTls(rawSocket, targetHost, targetPort, timeoutCtl.signal, requestTls)
          : rawSocket;
        timeoutCtl.cleanup();
        finish(null, stream);
      } catch (err) {
        timeoutCtl.cleanup();
        if (rawSocket && !rawSocket.destroyed) {
          rawSocket.destroy();
        }
        if (timeoutCtl.isTimedOut() && err && !err.phase) {
          err.code = 'ETIMEDOUT';
          err.phase = 'connect';
        }
        finish(err);
      }
    })();
  };
}

function normalizeHeaders(rawHeaders) {
  const headers = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [name, value] of Object.entries(rawHeaders)) {
      if (value === undefined) {
        continue;
      }
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return headers;
}

function isProxyAuthStatus(status, headers = {}, bodyText = '') {
  if (status === 407) {
    return true;
  }
  if (status !== 403) {
    return false;
  }
  if (headers['x-proxy-auth-error'] === '1') {
    return true;
  }
  if (headers['x-mega-error']) {
    return false;
  }
  if (headers['proxy-authenticate'] || headers['x-squid-error'] || headers['x-proxy-error']) {
    return true;
  }
  const server = String(headers.server || '').toLowerCase();
  if (
    server.includes('squid') ||
    server.includes('tinyproxy') ||
    server.includes('3proxy') ||
    server.includes('privoxy') ||
    server.includes('polipo') ||
    server.includes('proxyscrape') ||
    server.includes('webshare')
  ) {
    return true;
  }
  if (bodyText) {
    const lower = bodyText.toLowerCase();
    if (
      lower.includes('whitelist') ||
      lower.includes('proxy auth') ||
      lower.includes('ip not allowed') ||
      lower.includes('not whitelisted') ||
      lower.includes('unauthorized ip') ||
      lower.includes('proxy access denied')
    ) {
      return true;
    }
  }
  return false;
}

function createEmptyReadableStream() {
  const stream = Readable.from([]);
  stream.on('error', noop);
  return stream;
}

function getOrCreatePool(cache, poolIndex, cacheKey, proxyKey, createFn, isClosedFn = null, minConnections = 1) {
  const closed = typeof isClosedFn === 'function' && isClosedFn();
  if (cache && !closed) {
    const existing = cache.get(cacheKey);
    if (existing) {
      if (!Number.isFinite(existing._mhuConnections) || existing._mhuConnections >= minConnections) {
        cache.delete(cacheKey);
        cache.set(cacheKey, existing);
        return { pool: existing, ownsPool: false };
      }
      cache.delete(cacheKey);
      closeAgentSafe(existing);
    }
  }
  const pool = createFn();
  if (pool && typeof pool === 'object') {
    pool._mhuConnections = minConnections;
  }
  if (cache && !(typeof isClosedFn === 'function' && isClosedFn())) {
    if (cache.size >= MAX_POOL_CACHE_SIZE) {
      let evictKey = null;
      let evicted = null;
      for (const [k, candidate] of cache.entries()) {
        if (!isPoolBusy(candidate)) {
          evictKey = k;
          evicted = candidate;
          break;
        }
      }
      if (evictKey !== null) {
        cache.delete(evictKey);
        if (poolIndex) {
          let ownerKey = evictKey;
          if (!poolIndex.has(evictKey)) {
            const sepIdx = evictKey.lastIndexOf('|');
            ownerKey = sepIdx === -1 ? evictKey : evictKey.slice(0, sepIdx);
          }
          const bucket = poolIndex.get(ownerKey);
          if (bucket) {
            bucket.delete(evictKey);
            if (bucket.size === 0) {
              poolIndex.delete(ownerKey);
            }
          }
        }
        closeAgentSafe(evicted);
      }
    }
    cache.set(cacheKey, pool);
    if (poolIndex && proxyKey) {
      let bucket = poolIndex.get(proxyKey);
      if (!bucket) {
        bucket = new Set();
        poolIndex.set(proxyKey, bucket);
      }
      bucket.add(cacheKey);
    }
    return { pool, ownsPool: false };
  }
  return { pool, ownsPool: true };
}

function removePoolFromCache(cache, poolIndex, cacheKey, proxyKey, pool) {
  if (cache && cache.get(cacheKey) === pool) {
    cache.delete(cacheKey);
  }
  if (poolIndex && proxyKey) {
    const bucket = poolIndex.get(proxyKey);
    if (bucket) {
      bucket.delete(cacheKey);
      if (bucket.size === 0) {
        poolIndex.delete(proxyKey);
      }
    }
  }
  destroyAgentSafe(pool);
}

function openTunnelStreamWithConnector(connectorFn, parsedTarget, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || createAbortError());
      return;
    }
    connectorFn(
      {
        hostname: parsedTarget.hostname,
        port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? '443' : '80'),
        protocol: parsedTarget.protocol,
        signal,
      },
      (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stream);
      }
    );
  });
}

function makeOnceCallback(fn) {
  if (typeof fn !== 'function') {
    return null;
  }
  let called = false;
  return (...args) => {
    if (called) {
      return;
    }
    called = true;
    fn(...args);
  };
}

async function openLenientProxyChunkStream(targetUrl, entry, options = {}) {
  if (typeof options.isClosed === 'function' && options.isClosed()) {
    throw createAbortError('Proxy manager closed');
  }
  const parsedTarget = new URL(targetUrl);
  const isTargetHttp = parsedTarget.protocol === 'http:';
  const isTargetHttps = parsedTarget.protocol === 'https:';
  const proxyKey = entry.key || entry.url;
  const forceConnectSet = options.forceConnectProxies;
  const useHttpForward =
    entry.protocol === 'http' &&
    isTargetHttp &&
    !options.forceConnect &&
    !(forceConnectSet && forceConnectSet.has(proxyKey));

  const onReleaseOnce = makeOnceCallback(options.onRelease);
  const connectPacer = options.connectPacer || globalConnectPacer;
  let pacerWaitMs = 0;
  const lenientPacerState = { tickets: [] };
  const pacerStartMs = Date.now();
  try {
    await connectPacer.acquire(options.signal, { priority: !options.isProbe });
  } catch (pacerErr) {
    if (onReleaseOnce) {
      onReleaseOnce(proxyKey);
    }
    throw pacerErr;
  }
  pacerWaitMs = Math.max(0, Date.now() - pacerStartMs);
  const lenientTicket = { used: false };
  lenientPacerState.tickets.push(lenientTicket);

  const { connectTimeoutMs, idleTimeoutMs, totalTimeoutMs } = resolveSplitTimeouts(options);
  const splitCtl = createSplitTimeoutController({
    connectTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    externalSignal: options.signal,
  });

  const startedAt = Date.now();
  let released = false;
  let req = null;
  let resStream = null;
  let tunnelSocket = null;

  const destroyTransport = () => {
    if (resStream && !resStream.destroyed) {
      try {
        resStream.destroy();
      } catch {}
    }
    if (req && !req.destroyed) {
      try {
        req.destroy();
      } catch {}
    }
    if (tunnelSocket && !tunnelSocket.destroyed) {
      try {
        tunnelSocket.destroy();
      } catch {}
    }
  };

  const release = (clean = true) => {
    if (released) {
      return;
    }
    released = true;
    splitCtl.cleanup();
    if (!clean) {
      destroyTransport();
    } else if (tunnelSocket && !tunnelSocket.destroyed) {
      try {
        tunnelSocket.destroy();
      } catch {}
    }
    if (onReleaseOnce) {
      onReleaseOnce(proxyKey);
    }
  };

  const method = options.method || 'GET';
  const reqHeaders = {
    'user-agent': 'Multi-Hoster-Upload',
    accept: '*/*',
    connection: 'close',
    ...(options.headers || {}),
  };

  let requestPath;
  if (useHttpForward) {
    requestPath = targetUrl;
    reqHeaders.host = parsedTarget.host;
    reqHeaders['proxy-connection'] = 'close';
    const proxyAuth = buildProxyAuthHeader(entry);
    if (proxyAuth) {
      reqHeaders['proxy-authorization'] = proxyAuth;
    }
  } else {
    requestPath = `${parsedTarget.pathname || '/'}${parsedTarget.search || ''}`;
    reqHeaders.host = parsedTarget.host;
  }

  try {
    if (useHttpForward) {
      lenientTicket.used = true;
    } else if (entry.protocol === 'socks5') {
      const connector = createSocks5Connector(entry, connectTimeoutMs, options.requestTls, connectPacer, lenientPacerState);
      tunnelSocket = await openTunnelStreamWithConnector(connector, parsedTarget, splitCtl.signal);
      if (tunnelSocket && typeof tunnelSocket.on === 'function') {
        tunnelSocket.on('error', noop);
      }
    } else {
      const connector = createConnectTunnelConnector(entry, connectTimeoutMs, options.requestTls, connectPacer, lenientPacerState);
      tunnelSocket = await openTunnelStreamWithConnector(connector, parsedTarget, splitCtl.signal);
      if (tunnelSocket && typeof tunnelSocket.on === 'function') {
        tunnelSocket.on('error', noop);
      }
    }

    const response = await new Promise((resolve, reject) => {
      if (splitCtl.signal && splitCtl.signal.aborted) {
        reject(splitCtl.signal.reason || createAbortError());
        return;
      }
      let settled = false;
      const onSignalAbort = () => {
        const abortErr = (splitCtl.signal && splitCtl.signal.reason) || createAbortError();
        if (resStream && !resStream.destroyed) {
          resStream.destroy(abortErr);
        }
        if (req && !req.destroyed) {
          req.destroy(abortErr);
        }
        if (tunnelSocket && !tunnelSocket.destroyed) {
          tunnelSocket.destroy(abortErr);
        }
        if (!settled) {
          settled = true;
          reject(abortErr);
        }
      };
      const detachAbort = () => {
        if (splitCtl.signal) {
          splitCtl.signal.removeEventListener('abort', onSignalAbort);
        }
      };
      if (splitCtl.signal) {
        splitCtl.signal.addEventListener('abort', onSignalAbort, { once: true });
      }

      const targetPort = Number(parsedTarget.port || (isTargetHttps ? 443 : 80));
      const reqOpts = useHttpForward
        ? {
          host: entry.host,
          port: entry.port,
          method,
          path: requestPath,
          headers: reqHeaders,
          agent: false,
          insecureHTTPParser: true,
        }
        : {
          host: parsedTarget.hostname,
          port: targetPort,
          method,
          path: requestPath,
          headers: reqHeaders,
          insecureHTTPParser: true,
          createConnection: () => tunnelSocket,
        };

      req = http.request(reqOpts, (res) => {
        resStream = res;
        res.on('error', noop);
        res.once('close', detachAbort);
        res.once('end', detachAbort);
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        resolve(res);
      });

      if (tunnelSocket) {
        req.once('socket', (sock) => {
          if (sock && typeof sock.resume === 'function') {
            sock.resume();
          }
        });
      }

      req.on('error', (err) => {
        if (!settled) {
          settled = true;
          detachAbort();
          reject(err);
        } else if (resStream && !resStream.destroyed) {
          resStream.destroy(err);
        }
      });

      if (options.body !== undefined && options.body !== null) {
        req.end(options.body);
      } else {
        req.end();
      }
    });

    const ttfbMs = Math.max(0, Date.now() - startedAt);
    if (typeof connectPacer.recordSuccess === 'function') {
      connectPacer.recordSuccess();
    }
    splitCtl.attachStream(response);
    splitCtl.markHeadersReceived();

    const headers = normalizeHeaders(response.headers);
    const status = response.statusCode || 0;

    if (
      useHttpForward &&
      (status === 400 || status === 405 || status === 501) &&
      !headers['x-mega-error']
    ) {
      if (forceConnectSet) {
        forceConnectSet.add(proxyKey);
      }
      response.destroy();
      splitCtl.cleanup();
      destroyTransport();
      released = true;
      return openLenientProxyChunkStream(targetUrl, entry, {
        ...options,
        onRelease: onReleaseOnce,
        forceConnect: true,
        insecureHTTPParser: true,
        _retriedLenient: true,
      });
    }

    const proxyAuthErr = isProxyAuthStatus(status, headers);
    return {
      status,
      headers,
      body: response,
      ttfbMs,
      pacerWaitMs,
      isProxyAuthError: proxyAuthErr,
      touchActivity: splitCtl.touchActivity,
      setIdlePaused: splitCtl.setIdlePaused,
      getTimeoutError: splitCtl.getTimeoutError,
      normalizeError: (err) => normalizeSplitError(err, splitCtl),
      destroyPool: destroyTransport,
      release,
    };
  } catch (err) {
    const ttfbMs = Math.max(0, Date.now() - startedAt);
    if (err && (err.proxyStatusCode === 407 || err.proxyStatusCode === 403)) {
      const proxyStatus = err.proxyStatusCode;
      splitCtl.cleanup();
      destroyTransport();
      released = true;
      const syntheticBody = createEmptyReadableStream();
      return {
        status: proxyStatus,
        headers: { 'x-proxy-auth-error': '1' },
        body: syntheticBody,
        ttfbMs,
        pacerWaitMs,
        isProxyAuthError: true,
        touchActivity: noop,
        getTimeoutError: () => null,
        normalizeError: (e) => e,
        destroyPool: noop,
        release: () => {
          if (onReleaseOnce) {
            onReleaseOnce(proxyKey);
          }
        },
      };
    }

    const normalizedErr = normalizeSplitError(err, splitCtl);
    const isCallerAbort = Boolean(options.signal && options.signal.aborted && !splitCtl.getTimeoutError());
    if (!isCallerAbort && !options.isProbe && typeof connectPacer.recordCongestion === 'function') {
      const errCode = (normalizedErr && (normalizedErr.code || (normalizedErr.cause && normalizedErr.cause.code))) || '';
      if (
        (errCode === 'ETIMEDOUT' && normalizedErr.phase === 'connect') ||
        errCode === 'ECONNRESET' ||
        errCode === 'UND_ERR_SOCKET'
      ) {
        connectPacer.recordCongestion(Date.now(), proxyKey);
      }
    }
    if (
      useHttpForward &&
      !options.forceConnect &&
      !(options.signal && options.signal.aborted) &&
      !splitCtl.getTimeoutError() &&
      isHttpParserError(normalizedErr)
    ) {
      if (forceConnectSet) {
        forceConnectSet.add(proxyKey);
      }
      splitCtl.cleanup();
      destroyTransport();
      released = true;
      return openLenientProxyChunkStream(targetUrl, entry, {
        ...options,
        onRelease: onReleaseOnce,
        forceConnect: true,
        insecureHTTPParser: true,
        _retriedLenient: true,
      });
    }

    release(false);
    throw normalizedErr;
  }
}

function createProxyPool(config, connectPacer, requestTls) {
  const { entry, useHttpForward, origin, connectTimeoutMs, poolConnections } = config;
  const pacerState = { tickets: [] };
  const connect = useHttpForward
    ? createPacedForwardConnector(connectTimeoutMs, connectPacer, pacerState)
    : entry.protocol === 'socks5'
      ? createSocks5Connector(entry, connectTimeoutMs, requestTls, connectPacer, pacerState)
      : createConnectTunnelConnector(entry, connectTimeoutMs, requestTls, connectPacer, pacerState);
  const pool = new Pool(origin, {
    connections: poolConnections,
    pipelining: 1,
    keepAliveTimeout: POOL_KEEPALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: POOL_KEEPALIVE_MAX_TIMEOUT_MS,
    keepAliveTimeoutThreshold: POOL_KEEPALIVE_TIMEOUT_THRESHOLD_MS,
    headersTimeout: 0,
    bodyTimeout: 0,
    connect,
  });
  pool._mhuPacerState = pacerState;
  return pool;
}

async function openProxyChunkStream(targetUrl, proxyEntry, options = {}) {
  if (typeof options.isClosed === 'function' && options.isClosed()) {
    throw createAbortError('Proxy manager closed');
  }
  const entry = typeof proxyEntry === 'string' ? parseProxyLine(proxyEntry) : proxyEntry;
  if (!entry || !entry.host || !entry.port) {
    throw new Error('Invalid proxy entry');
  }

  const onReleaseOnce = makeOnceCallback(options.onRelease);
  const useLenient = Boolean(options.insecureHTTPParser || options.useLenient || isLenientHttpHost(targetUrl));
  if (useLenient) {
    return openLenientProxyChunkStream(targetUrl, entry, {
      ...options,
      onRelease: onReleaseOnce,
      insecureHTTPParser: true,
    });
  }

  const parsedTarget = new URL(targetUrl);
  const isTargetHttp = parsedTarget.protocol === 'http:';
  const proxyKey = entry.key || entry.url;
  const forceConnectSet = options.forceConnectProxies;
  const useHttpForward =
    entry.protocol === 'http' &&
    isTargetHttp &&
    !options.forceConnect &&
    !(forceConnectSet && forceConnectSet.has(proxyKey));

  const { connectTimeoutMs, idleTimeoutMs, totalTimeoutMs } = resolveSplitTimeouts(options);
  const agentCache = options.agentCache || null;
  const poolIndex = options.poolIndex || null;
  const hostFormatted = entry.host.includes(':') ? `[${entry.host}]` : entry.host;
  const proxyOrigin = `${entry.protocol === 'https' ? 'https' : 'http'}://${hostFormatted}:${entry.port}`;
  const targetOrigin = parsedTarget.origin;

  const poolConnections = Number.isFinite(options.poolConnections) && options.poolConnections >= 1
    ? Math.floor(options.poolConnections)
    : (options.maxInFlightPerProxy === 1 ? 1 : 2);

  const connectPacer = options.connectPacer || globalConnectPacer;
  const cacheKey = useHttpForward ? proxyKey : `${proxyKey}|${targetOrigin}`;
  const createPoolFn = () => {
    const { host, port, protocol, username, password } = entry;
    const config = {
      entry: useHttpForward ? null : { host, port, protocol, username, password },
      useHttpForward,
      origin: useHttpForward ? proxyOrigin : targetOrigin,
      connectTimeoutMs,
      poolConnections,
    };
    const local = () => createProxyPool(config, connectPacer, options.requestTls);
    if (!options.reader || options.requestTls || !agentCache) return local();
    const state = { tickets: [] };
    const acquire = signal => consumePrePacedTicket(state) ? Promise.resolve() : connectPacer.acquire(signal);
    return options.reader.createPool(config, state, acquire, local);
  };

  const { pool, ownsPool } = getOrCreatePool(
    agentCache,
    poolIndex,
    cacheKey,
    proxyKey,
    createPoolFn,
    options.isClosed,
    poolConnections
  );

  let pacerWaitMs = 0;
  let prePacedTicket = null;
  const pacerState = pool && pool._mhuPacerState ? pool._mhuPacerState : null;
  const poolStats = pool && pool.stats ? pool.stats : null;
  const hasWarmIdleSocket = Boolean(
    poolStats &&
    (Number(poolStats.connected) || 0) >
      ((Number(poolStats.running) || 0) + (Number(poolStats.pending) || 0) + (Number(poolStats.queued) || 0))
  );
  if (!hasWarmIdleSocket) {
    const pacerStartMs = Date.now();
    try {
      await connectPacer.acquire(options.signal, { priority: !options.isProbe });
    } catch (pacerErr) {
      if (ownsPool) {
        destroyAgentSafe(pool);
      }
      if (onReleaseOnce) {
        onReleaseOnce(proxyKey);
      }
      throw pacerErr;
    }
    pacerWaitMs = Math.max(0, Date.now() - pacerStartMs);
    if (pacerState) {
      prePacedTicket = { used: false };
      pacerState.tickets.push(prePacedTicket);
    }
  }

  const cleanupPrePacedTicket = () => {
    if (!prePacedTicket) {
      return;
    }
    prePacedTicket.used = true;
    if (pacerState && Array.isArray(pacerState.tickets)) {
      const idx = pacerState.tickets.indexOf(prePacedTicket);
      if (idx !== -1) {
        pacerState.tickets.splice(idx, 1);
      }
    }
    prePacedTicket = null;
  };

  const splitCtl = createSplitTimeoutController({
    connectTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    externalSignal: options.signal,
  });

  const method = options.method || 'GET';
  const reqHeaders = {
    'user-agent': 'Multi-Hoster-Upload',
    accept: '*/*',
    connection: 'keep-alive',
    ...(options.headers || {}),
  };

  let requestPath;
  if (useHttpForward) {
    requestPath = targetUrl;
    reqHeaders.host = parsedTarget.host;
    reqHeaders['proxy-connection'] = 'keep-alive';
    const proxyAuth = buildProxyAuthHeader(entry);
    if (proxyAuth) {
      reqHeaders['proxy-authorization'] = proxyAuth;
    }
  } else {
    requestPath = `${parsedTarget.pathname || '/'}${parsedTarget.search || ''}`;
  }

  const startedAt = Date.now();
  let released = false;
  let responseBody = null;

  const destroyPool = () => {
    if (responseBody && typeof responseBody.destroy === 'function') {
      try {
        responseBody.destroy();
      } catch {}
    }
    if (ownsPool) {
      destroyAgentSafe(pool);
    } else {
      removePoolFromCache(agentCache, poolIndex, cacheKey, proxyKey, pool);
    }
  };

  const release = (clean = true) => {
    if (released) {
      return;
    }
    released = true;
    splitCtl.cleanup();
    if (!clean) {
      destroyPool();
    } else if (ownsPool) {
      destroyAgentSafe(pool);
    }
    if (onReleaseOnce) {
      onReleaseOnce(proxyKey);
    }
  };

  try {
    const response = await pool.request({
      path: requestPath,
      method,
      ...(pool.threaded ? { range: options.range } : {}),
      headers: reqHeaders,
      body: options.body,
      signal: splitCtl.signal,
      headersTimeout: connectTimeoutMs,
      bodyTimeout: 0,
    });
    cleanupPrePacedTicket();

    const ttfbMs = Math.max(0, Date.now() - startedAt);
    connectPacer.recordSuccess();
    responseBody = response.body;
    if (responseBody && typeof responseBody.on === 'function') {
      responseBody.on('error', noop);
    }
    splitCtl.attachStream(responseBody);
    splitCtl.markHeadersReceived();

    const headers = normalizeHeaders(response.headers);
    const status = response.statusCode;

    if (
      useHttpForward &&
      (status === 400 || status === 405 || status === 501) &&
      !headers['x-mega-error']
    ) {
      if (forceConnectSet) {
        forceConnectSet.add(proxyKey);
      }
      if (responseBody && typeof responseBody.dump === 'function') {
        await responseBody.dump().catch(() => {});
      }
      splitCtl.cleanup();
      destroyPool();
      released = true;
      return openProxyChunkStream(targetUrl, entry, {
        ...options,
        onRelease: onReleaseOnce,
        forceConnect: true,
      });
    }

    const proxyAuthErr = isProxyAuthStatus(status, headers);
    return {
      status,
      headers,
      body: responseBody,
      ttfbMs,
      pacerWaitMs,
      isProxyAuthError: proxyAuthErr,
      touchActivity: splitCtl.touchActivity,
      setIdlePaused: splitCtl.setIdlePaused,
      getTimeoutError: splitCtl.getTimeoutError,
      normalizeError: (err) => normalizeSplitError(err, splitCtl),
      destroyPool,
      release,
    };
  } catch (err) {
    cleanupPrePacedTicket();
    const ttfbMs = Math.max(0, Date.now() - startedAt);
    if (err && (err.proxyStatusCode === 407 || err.proxyStatusCode === 403)) {
      const proxyStatus = err.proxyStatusCode;
      splitCtl.cleanup();
      destroyPool();
      released = true;
      const syntheticBody = createEmptyReadableStream();
      return {
        status: proxyStatus,
        headers: { 'x-proxy-auth-error': '1' },
        body: syntheticBody,
        ttfbMs,
        pacerWaitMs,
        isProxyAuthError: true,
        touchActivity: noop,
        getTimeoutError: () => null,
        normalizeError: (e) => e,
        destroyPool: noop,
        release: () => {
          if (onReleaseOnce) {
            onReleaseOnce(proxyKey);
          }
        },
      };
    }

    const normalizedErr = normalizeSplitError(err, splitCtl);
    const isCallerAbort = Boolean(options.signal && options.signal.aborted && !splitCtl.getTimeoutError());
    if (!isCallerAbort && !options.isProbe && typeof connectPacer.recordCongestion === 'function') {
      const errCode = (normalizedErr && (normalizedErr.code || (normalizedErr.cause && normalizedErr.cause.code))) || '';
      if (
        (errCode === 'ETIMEDOUT' && normalizedErr.phase === 'connect') ||
        errCode === 'ECONNRESET' ||
        errCode === 'UND_ERR_SOCKET'
      ) {
        connectPacer.recordCongestion(Date.now(), proxyKey);
      }
    }

    if (
      !isCallerAbort &&
      !splitCtl.getTimeoutError() &&
      !options._retriedLenient &&
      (isHttpParserError(normalizedErr) || isContentLengthMismatchError(normalizedErr))
    ) {
      splitCtl.cleanup();
      destroyPool();
      released = true;
      const lenientRes = await openLenientProxyChunkStream(targetUrl, entry, {
        ...options,
        onRelease: onReleaseOnce,
        insecureHTTPParser: true,
        _retriedLenient: true,
      });
      if (lenientRes && (lenientRes.status === 200 || lenientRes.status === 206) && !lenientRes.isProxyAuthError) {
        markLenientHttpHost(targetUrl);
      }
      return lenientRes;
    }

    const preserveSharedPool = isCallerAbort && !ownsPool;
    release(preserveSharedPool);
    throw normalizedErr;
  }
}

function isEventedReadableStream(stream) {
  return Boolean(
    stream &&
    typeof stream.on === 'function' &&
    typeof stream.off === 'function' &&
    typeof stream.resume === 'function' &&
    typeof stream.read === 'function'
  );
}

function drainStreamChunks(bodyStream, onChunk) {
  if (!isEventedReadableStream(bodyStream)) {
    return (async () => {
      for await (const chunk of bodyStream) {
        onChunk(chunk);
      }
    })();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      bodyStream.off('data', onData);
      bodyStream.off('end', onEnd);
      bodyStream.off('error', onError);
      bodyStream.off('close', onClose);
    };
    const finishResolve = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const finishReject = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      if (settled) {
        return;
      }
      try {
        onChunk(chunk);
      } catch (err) {
        finishReject(err);
      }
    };
    const onEnd = () => finishResolve();
    const onError = (err) => finishReject(err);
    const onClose = () => {
      if (!settled) {
        finishReject(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
      }
    };
    if (bodyStream.errored) {
      finishReject(bodyStream.errored);
      return;
    }
    if (bodyStream.readableEnded) {
      finishResolve();
      return;
    }
    if (bodyStream.destroyed) {
      finishReject(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
      return;
    }
    bodyStream.on('data', onData);
    bodyStream.once('end', onEnd);
    bodyStream.once('error', onError);
    bodyStream.once('close', onClose);
    bodyStream.resume();
  });
}

async function fetchChunkViaProxy(url, proxyEntry, options = {}) {
  const stream = await openProxyChunkStream(url, proxyEntry, options);
  const bodyChunks = [];
  let receivedBytes = 0;
  let clean = true;

  try {
    if (stream.body) {
      await drainStreamChunks(stream.body, (chunk) => {
        stream.touchActivity();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        receivedBytes += buf.length;
        bodyChunks.push(buf);
        if (typeof options.onChunkBytes === 'function') {
          options.onChunkBytes(buf.length, receivedBytes);
        }
      });
    }

    const body = bodyChunks.length === 0
      ? Buffer.alloc(0)
      : bodyChunks.length === 1
        ? bodyChunks[0]
        : Buffer.concat(bodyChunks, receivedBytes);

    let proxyAuthErr = stream.isProxyAuthError;
    if (!proxyAuthErr && stream.status === 403 && body.length > 0 && body.length <= 8192) {
      proxyAuthErr = isProxyAuthStatus(stream.status, stream.headers, body.toString('utf8'));
    }

    if (stream.status === 407 || stream.status === 509 || proxyAuthErr) {
      clean = false;
    } else if (stream.status === 200 || stream.status === 206) {
      const expectedFromOpt = Number.isFinite(options.expectedLength) && options.expectedLength > 0
        ? options.expectedLength
        : null;
      const clHeader = stream.headers['content-length'];
      const expectedFromHeader = clHeader !== undefined && Number.isFinite(Number(clHeader))
        ? Number(clHeader)
        : null;
      if (expectedFromOpt !== null && body.length !== expectedFromOpt) {
        clean = false;
      } else if (expectedFromHeader !== null && body.length !== expectedFromHeader) {
        clean = false;
      }
    }

    return {
      status: stream.status,
      headers: stream.headers,
      body,
      ttfbMs: stream.ttfbMs,
      pacerWaitMs: stream.pacerWaitMs || 0,
      isProxyAuthError: proxyAuthErr,
    };
  } catch (err) {
    clean = false;
    throw stream.normalizeError(err);
  } finally {
    stream.release(clean);
  }
}

async function postMegaApiViaProxy(url, body, proxyEntry, options = {}) {
  const payload = Buffer.isBuffer(body)
    ? body
    : typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : Buffer.from(JSON.stringify(body), 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    ...(options.headers || {}),
  };
  const res = await fetchChunkViaProxy(url, proxyEntry, {
    ...options,
    method: 'POST',
    headers,
    body: payload,
  });
  const text = res.body ? res.body.toString('utf8') : '';
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {}
  }
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    text,
    json,
    ttfbMs: res.ttfbMs,
    isProxyAuthError: res.isProxyAuthError,
  };
}

function getProxySpeedTier(ewmaBpsOrManager, proxyKey) {
  let ewmaBps = 0;
  if (ewmaBpsOrManager && typeof ewmaBpsOrManager.getProxySpeedTier === 'function' && proxyKey) {
    return ewmaBpsOrManager.getProxySpeedTier(proxyKey);
  }
  if (typeof ewmaBpsOrManager === 'number') {
    ewmaBps = ewmaBpsOrManager;
  } else if (ewmaBpsOrManager && typeof ewmaBpsOrManager === 'object') {
    ewmaBps = Number(ewmaBpsOrManager.ewmaBps || 0);
  }
  if (ewmaBps >= TIER0_MIN_BPS) {
    return 0;
  }
  if (ewmaBps >= TIER1_MIN_BPS) {
    return 1;
  }
  return 2;
}

function roundDownChunkSize(bytes) {
  if (bytes >= 24 * 1024 * 1024) {
    return CHUNK_32_MIB;
  }
  if (bytes >= 12 * 1024 * 1024) {
    return CHUNK_16_MIB;
  }
  if (bytes >= 6 * 1024 * 1024) {
    return CHUNK_8_MIB;
  }
  if (bytes >= 3 * 1024 * 1024) {
    return CHUNK_4_MIB;
  }
  if (bytes >= Math.floor(1.5 * 1024 * 1024)) {
    return CHUNK_2_MIB;
  }
  if (bytes >= 768 * 1024) {
    return CHUNK_1_MIB;
  }
  return CHUNK_512_KIB;
}

function computeRecommendedChunkSize(ewmaBps, tierLabel, options = {}) {
  const isTail = Boolean(options && options.isTail);
  const fileSize = options && Number.isFinite(options.fileSize) && options.fileSize > 0
    ? options.fileSize
    : 0;
  const unassignedBytes = options && Number.isFinite(options.unassignedBytes) ? options.unassignedBytes : null;
  const activeSlots = options && Number.isFinite(options.activeSlots) && options.activeSlots > 0
    ? options.activeSlots
    : 32;

  if (ewmaBps > 0 && ewmaBps < SLOW_PROXY_MAX_BPS && tierLabel === 'public') {
    return CHUNK_512_KIB;
  }

  if (tierLabel === 'private' && fileSize >= MID_FILE_PRIVATE_THRESHOLD_BYTES) {
    let tierMax;
    if (ewmaBps >= TIER0_ULTRA_MIN_BPS) {
      if (fileSize >= VERY_LARGE_FILE_PRIVATE_THRESHOLD_BYTES) {
        tierMax = CHUNK_32_MIB;
      } else if (fileSize >= LARGE_FILE_PRIVATE_THRESHOLD_BYTES) {
        tierMax = CHUNK_16_MIB;
      } else {
        tierMax = CHUNK_8_MIB;
      }
    } else if (ewmaBps >= TIER0_MIN_BPS) {
      tierMax = fileSize >= LARGE_FILE_PRIVATE_THRESHOLD_BYTES ? CHUNK_16_MIB : CHUNK_8_MIB;
    } else if (ewmaBps >= TIER1_MIN_BPS) {
      tierMax = fileSize >= LARGE_FILE_PRIVATE_THRESHOLD_BYTES ? CHUNK_8_MIB : CHUNK_4_MIB;
    } else if (ewmaBps === 0) {
      tierMax = CHUNK_4_MIB;
    } else {
      tierMax = ewmaBps < SLOW_PROXY_MAX_BPS ? CHUNK_1_MIB : CHUNK_2_MIB;
    }

    const isFastOrUnmeasured = ewmaBps === 0 || ewmaBps >= TIER1_MIN_BPS;
    if (unassignedBytes !== null && unassignedBytes > 0) {
      const shareCap = roundDownChunkSize(unassignedBytes / activeSlots);
      let tailCap = CHUNK_32_MIB;
      let tailFloor = CHUNK_1_MIB;
      if (unassignedBytes <= 4 * 1024 * 1024) {
        tailCap = CHUNK_1_MIB;
        tailFloor = CHUNK_1_MIB;
      } else if (unassignedBytes <= FINAL_TAIL_THRESHOLD_BYTES) {
        tailCap = isFastOrUnmeasured ? CHUNK_2_MIB : CHUNK_1_MIB;
        tailFloor = isFastOrUnmeasured ? CHUNK_2_MIB : CHUNK_1_MIB;
      } else if (unassignedBytes <= TAIL_THRESHOLD_MAX_BYTES) {
        tailCap = isFastOrUnmeasured ? CHUNK_4_MIB : CHUNK_2_MIB;
        tailFloor = isFastOrUnmeasured ? CHUNK_2_MIB : CHUNK_1_MIB;
      } else {
        tailFloor = isFastOrUnmeasured ? CHUNK_2_MIB : CHUNK_1_MIB;
      }
      return Math.min(tierMax, tailCap, Math.max(shareCap, tailFloor));
    }

    if (isTail) {
      return isFastOrUnmeasured ? CHUNK_2_MIB : CHUNK_1_MIB;
    }
    return tierMax;
  }

  if (unassignedBytes !== null && unassignedBytes > 0 && unassignedBytes <= FINAL_TAIL_THRESHOLD_BYTES) {
    return CHUNK_512_KIB;
  }
  const tailThreshold = Math.min(activeSlots * CHUNK_2_MIB, TAIL_THRESHOLD_MAX_BYTES);
  if (isTail || (unassignedBytes !== null && unassignedBytes > 0 && unassignedBytes <= tailThreshold)) {
    return CHUNK_1_MIB;
  }
  if (ewmaBps >= TIER0_MIN_BPS) {
    return CHUNK_4_MIB;
  }
  if (ewmaBps >= TIER1_MIN_BPS) {
    return CHUNK_2_MIB;
  }
  return CHUNK_1_MIB;
}

function getRecommendedChunkSize(input, options = {}) {
  if (input && typeof input.getRecommendedChunkSize === 'function' && typeof options === 'string') {
    return input.getRecommendedChunkSize(options);
  }
  let ewmaBps = 0;
  let tierLabel = 'private';
  if (typeof input === 'number') {
    ewmaBps = input;
  } else if (input && typeof input === 'object') {
    ewmaBps = Number(input.ewmaBps || 0);
    tierLabel = input.tier === 'public' ? 'public' : 'private';
  }
  return computeRecommendedChunkSize(ewmaBps, tierLabel, options);
}

async function resolvePublicIp({ timeoutMs = 3000, signal = null, fetchImpl = null, force = false } = {}) {
  const now = Date.now();
  if (!force && cachedPublicIp && now - cachedPublicIpAt < PUBLIC_IP_CACHE_TTL_MS) {
    return cachedPublicIp;
  }
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return null;
  }
  const endpoints = [
    { url: 'https://api.ipify.org?format=json', json: true },
    { url: 'https://icanhazip.com', json: false },
  ];
  for (const endpoint of endpoints) {
    const ctl = createTimeoutController(timeoutMs, signal);
    try {
      const response = await fetchFn(endpoint.url, { method: 'GET', signal: ctl.signal });
      if (!response || !response.ok) {
        continue;
      }
      let ip = '';
      if (endpoint.json) {
        const parsed = await response.json();
        ip = String((parsed && parsed.ip) || '').trim();
      } else {
        ip = String(await response.text()).trim();
      }
      if (ip && net.isIP(ip) !== 0) {
        cachedPublicIp = ip;
        cachedPublicIpAt = Date.now();
        return ip;
      }
    } catch {
      if (signal && signal.aborted) {
        return null;
      }
    } finally {
      ctl.cleanup();
    }
  }
  return null;
}

function isReason509(reason) {
  const text = String(reason || '').toLowerCase();
  return text === '509' || text === 'http_509' || text === 'mega_bandwidth_exceeded' || text.includes('509');
}

function extractAuthFailureStatus(reason) {
  const text = String(reason || '').toLowerCase();
  if (text === '407' || text === 'http_407' || text === 'proxy_407' || text === 'proxy_auth_required') {
    return 407;
  }
  if (text === 'proxy_403' || text === 'auth_403' || text === 'proxy_forbidden') {
    return 403;
  }
  return null;
}

class MegaSmartProxyManager {
  constructor(options = {}) {
    this.blockDurationMs = Number.isFinite(options.blockDurationMs) && options.blockDurationMs > 0
      ? options.blockDurationMs
      : DEFAULT_BLOCK_DURATION_MS;
    this.ban509DurationMs = Number.isFinite(options.ban509DurationMs) && options.ban509DurationMs > 0
      ? options.ban509DurationMs
      : BAN_509_DURATION_MS;
    this.soft429CooldownMs = Number.isFinite(options.soft429CooldownMs) && options.soft429CooldownMs > 0
      ? options.soft429CooldownMs
      : SOFT_429_COOLDOWN_MS;
    this.refreshIntervalMs = Number.isFinite(options.refreshIntervalMs) ? options.refreshIntervalMs : 60000;
    const rawRefreshMin = Number.isFinite(options.proxyUrlRefreshMinutes)
      ? Math.round(options.proxyUrlRefreshMinutes)
      : DEFAULT_PROXY_URL_REFRESH_MINUTES;
    this.proxyUrlRefreshMinutes = Math.min(
      MAX_PROXY_URL_REFRESH_MINUTES,
      Math.max(MIN_PROXY_URL_REFRESH_MINUTES, rawRefreshMin)
    );
    this.proxyUrlRefreshMs = Number.isFinite(options.proxyUrlRefreshMs) && options.proxyUrlRefreshMs > 0
      ? options.proxyUrlRefreshMs
      : this.proxyUrlRefreshMinutes * 60 * 1000;
    this.softCooldownMs = Number.isFinite(options.softCooldownMs) && options.softCooldownMs > 0
      ? options.softCooldownMs
      : DEFAULT_SOFT_COOLDOWN_MS;
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
      ? options.connectTimeoutMs
      : DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS;
    this.totalTimeoutMs = Number.isFinite(options.totalTimeoutMs) && options.totalTimeoutMs > 0
      ? options.totalTimeoutMs
      : DEFAULT_TOTAL_TIMEOUT_MS;
    this.listFetchTimeoutMs = Number.isFinite(options.listFetchTimeoutMs) && options.listFetchTimeoutMs > 0
      ? options.listFetchTimeoutMs
      : Math.max(7000, this.connectTimeoutMs);
    this.maxInFlightPerProxy = Number.isFinite(options.maxInFlightPerProxy) && options.maxInFlightPerProxy >= 1
      ? Math.floor(options.maxInFlightPerProxy)
      : 1;
    this.fastProxyEmaThresholdBps = Number.isFinite(options.fastProxyEmaThresholdBps) && options.fastProxyEmaThresholdBps > 0
      ? options.fastProxyEmaThresholdBps
      : DEFAULT_FAST_PROXY_EMA_BPS;
    this._explicitMaxPortsPerIp = Number.isFinite(options.maxPortsPerIp) && options.maxPortsPerIp >= 1;
    this.maxPortsPerIp = this._explicitMaxPortsPerIp
      ? Math.floor(options.maxPortsPerIp)
      : DEFAULT_MAX_PORTS_PER_IP;
    this._explicitMaxPortsPerPrivateIp = Number.isFinite(options.maxPortsPerPrivateIp) && options.maxPortsPerPrivateIp >= 1;
    this.maxPortsPerPrivateIp = this._explicitMaxPortsPerPrivateIp
      ? Math.floor(options.maxPortsPerPrivateIp)
      : DEFAULT_MAX_PORTS_PER_PRIVATE_GATEWAY;
    this._explicitMaxPortsPerHostname = Number.isFinite(options.maxPortsPerHostname) && options.maxPortsPerHostname >= 1;
    this.maxPortsPerHostname = this._explicitMaxPortsPerHostname
      ? Math.floor(options.maxPortsPerHostname)
      : DEFAULT_MAX_PORTS_PER_PRIVATE_GATEWAY;
    this.minPrivateReserve = Number.isFinite(options.minPrivateReserve) && options.minPrivateReserve >= 0
      ? Math.floor(options.minPrivateReserve)
      : DEFAULT_MIN_PRIVATE_RESERVE;
    this.authFastFailThreshold = Number.isFinite(options.authFastFailThreshold) && options.authFastFailThreshold >= 1
      ? Math.floor(options.authFastFailThreshold)
      : DEFAULT_AUTH_FAST_FAIL_THRESHOLD;
    this.prewarmCooldownMs = Number.isFinite(options.prewarmCooldownMs) && options.prewarmCooldownMs >= 0
      ? options.prewarmCooldownMs
      : DEFAULT_PREWARM_COOLDOWN_MS;
    this.prewarmTargetHealthy = Number.isFinite(options.prewarmTargetHealthy) && options.prewarmTargetHealthy >= 1
      ? Math.floor(options.prewarmTargetHealthy)
      : DEFAULT_PREWARM_TARGET_HEALTHY;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.requestTls = options.requestTls || null;

    const privateInline = [];
    const seenInlineKeys = new Set();
    const privateListUrls = [];
    const seenPrivateUrls = new Set();

    const ingestPrivateConfig = (raw) => {
      if (!raw) {
        return;
      }
      const parsed = parseProxyConfig(raw, { tier: 'private' });
      for (const p of parsed.inlineProxies) {
        if (!seenInlineKeys.has(p.key)) {
          seenInlineKeys.add(p.key);
          privateInline.push(p);
        }
      }
      for (const u of parsed.listUrls) {
        if (!seenPrivateUrls.has(u)) {
          seenPrivateUrls.add(u);
          privateListUrls.push(u);
        }
      }
    };

    ingestPrivateConfig(options.customProxies);
    ingestPrivateConfig(options.rawProxyConfig);

    if (options.customProxyUrl) {
      const urlItems = Array.isArray(options.customProxyUrl)
        ? options.customProxyUrl
        : String(options.customProxyUrl).split(/[\r\n]+/);
      for (const item of urlItems) {
        const trimmed = String(item || '').replace(/^\uFEFF/, '').trim().replace(/^#\s*/, '');
        if (!trimmed) {
          continue;
        }
        try {
          const parsedUrl = new URL(trimmed);
          if ((parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') && parsedUrl.hostname) {
            if (!seenPrivateUrls.has(trimmed)) {
              seenPrivateUrls.add(trimmed);
              privateListUrls.push(trimmed);
            }
          }
        } catch {}
      }
    }

    this.privateListUrls = privateListUrls;
    this.hasPrivateConfig = privateInline.length > 0 || privateListUrls.length > 0;

    const hasLegacyRawOnly = Boolean(options.rawProxyConfig) &&
      options.customProxies === undefined &&
      options.customProxyUrl === undefined &&
      options.usePublicProxyFallback === undefined &&
      options.useDefaultProxyLists === undefined;

    if (options.usePublicProxyFallback !== undefined) {
      this.usePublicProxyFallback = Boolean(options.usePublicProxyFallback);
    } else if (options.useDefaultProxyLists !== undefined) {
      this.usePublicProxyFallback = Boolean(options.useDefaultProxyLists);
    } else if (hasLegacyRawOnly) {
      this.usePublicProxyFallback = !this.hasPrivateConfig;
    } else {
      this.usePublicProxyFallback = true;
    }

    this.publicListUrls = this.usePublicProxyFallback ? [...DEFAULT_PROXY_LIST_URLS] : [];
    this.listUrls = [...this.privateListUrls];
    if (this.usePublicProxyFallback && !this.hasPrivateConfig) {
      for (const defaultUrl of this.publicListUrls) {
        if (!this.listUrls.includes(defaultUrl)) {
          this.listUrls.push(defaultUrl);
        }
      }
    }

    this.proxies = new Map();
    this.proxyMeta = new Map();
    this._ipCounts = new Map();
    this._privateCount = 0;
    this._publicCount = 0;
    this._proxyListCache = null;
    this._prewarmOrder = [];
    this._prewarmOrderSet = new Set();
    this._prewarmOrderDirty = false;
    this.prewarmCursor = 0;

    this.blockedUntil = new Map();
    this.softExcludedUntil = new Map();
    this._blockedCount = 0;
    this._blockedPrivateCount = 0;
    this._banned509Count = 0;
    this._softExcludedCount = 0;
    this._softPrivateCount = 0;
    this._lastPurgeAt = 0;
    this._nextBlockExpiryAt = Infinity;
    this._nextSoftExpiryAt = Infinity;
    this._nextSingleConnExpiryAt = Infinity;
    this._verifiedHealthyCount = 0;
    this._activePrivateHealthyCount = 0;
    this._hotQualifyingCount = 0;
    this._measuredHealthyCount = 0;
    this._topLaneCount = 0;
    this._topLanePrivateCount = 0;
    this._aggregateBps = 0;
    this._statsCache = null;
    this._statsCacheAt = 0;
    this._statsDirty = true;
    this._poolGrowthListeners = new Set();
    this._privateGatewayIps = new Set();
    this._privateHostPorts = new Map();
    this._privateHostUsers = new Map();

    this.cursor = 0;
    this._exploreCursor = 0;
    this._dispatchCounter = 0;
    this._lastExploreAt = 0;
    this.healthyPool = new Set();
    this._topLaneKeys = new Set();
    this.proxyEmaBps = new Map();
    this.consecutiveFailures = new Map();
    this._consecutiveTrickles = new Map();
    this._recentFailureTimestamps = new Map();
    this._consecutive429s = new Map();
    this._singleConnLockedUntil = new Map();
    this.inFlightCounts = new Map();
    this._activeInFlightTotal = 0;
    this._activeDownloadSlots = new Map();
    this._totalRegisteredDownloadSlots = 0;

    this._authFailedKeys = new Set();
    this._consecutiveAuthFailures = 0;
    this._totalSuccesses = 0;
    this.authWarning = false;
    this.authErrorDetected = false;

    this.lastRefreshAt = 0;
    this.lastPrivateRefreshAt = 0;
    this.lastPublicRefreshAt = 0;
    this.lastPrewarmAt = 0;
    this.lastEmptyPassAt = 0;
    this.loadingPromise = null;
    this._publicLoadingPromise = null;
    this.prewarmPromise = null;
    this._lastPrewarmUrl = null;
    this._lastPrewarmProbeUrls = null;
    this._lastPrewarmMaxPerUrl = null;
    this._lastPrewarmProbeConcurrency = null;
    this._lastPrewarmTotalBytes = null;
    this._activePrewarmControllers = new Set();
    this._healthyWaiters = new Set();
    this._closed = false;
    this._retired = false;
    this._activeUsers = 0;
    this._inlinePrivateKeys = new Set(privateInline.map((p) => p.key));
    this._closeController = new AbortController();
    safeSetUnlimitedListeners(this._closeController.signal);
    this.agentCache = new Map();
    this._poolIndex = new Map();
    this._forceConnectProxies = new Set();
    this._connectPacer = createGlobalConnectPacer();
    this._autoRefreshTimer = null;

    this._detectPrivateGatewayIps(privateInline);

    const orderedInline = [];
    const socksInline = [];
    for (const proxy of privateInline) {
      if (proxy.protocol === 'socks5') {
        socksInline.push(proxy);
      } else {
        orderedInline.push(proxy);
      }
    }
    for (const proxy of orderedInline) {
      this._addProxyEntry(proxy);
    }
    for (const proxy of socksInline) {
      this._addProxyEntry(proxy);
    }

    if (this.privateListUrls.length > 0 && options.autoRefresh !== false) {
      this._startAutoRefreshTimer();
    }
  }

  _startAutoRefreshTimer() {
    if (this._autoRefreshTimer || this._closed || this._retired || this.privateListUrls.length === 0) {
      return;
    }
    this._autoRefreshTimer = setInterval(() => {
      if (this._closed || this._retired) {
        this._stopAutoRefreshTimer();
        return;
      }
      if (this._activeUsers <= 0 && this._activeInFlightTotal <= 0) {
        return;
      }
      this.refreshCustomProxyUrl().catch(() => {});
    }, this.proxyUrlRefreshMs);
    if (typeof this._autoRefreshTimer.unref === 'function') {
      this._autoRefreshTimer.unref();
    }
  }

  _stopAutoRefreshTimer() {
    if (this._autoRefreshTimer) {
      clearInterval(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
  }

  retain() {
    this._activeUsers += 1;
    return this._activeUsers;
  }

  releaseUse() {
    this._activeUsers = Math.max(0, this._activeUsers - 1);
    if (this._activeUsers === 0) {
      this.cancelPrewarm();
      if (this._retired && !this._closed) {
        return this.close();
      }
    }
    return Promise.resolve();
  }

  retire() {
    this._retired = true;
    this._stopAutoRefreshTimer();
    this.cancelPrewarm();
    if (this._activeUsers <= 0 && !this._closed) {
      return this.close();
    }
    return Promise.resolve();
  }

  cancelPrewarm() {
    this._lastPrewarmUrl = null;
    this._lastPrewarmProbeUrls = null;
    this._lastPrewarmMaxPerUrl = null;
    this._lastPrewarmProbeConcurrency = null;
    this._lastPrewarmTotalBytes = null;
    for (const ctl of this._activePrewarmControllers) {
      ctl.abort(createAbortError('Prewarm cancelled'));
    }
    this._activePrewarmControllers.clear();
  }

  _linkCloseSignal(externalSignal) {
    if (!externalSignal) {
      return { signal: this._closeController.signal, cleanup: noop };
    }
    const ctl = new AbortController();
    safeSetUnlimitedListeners(ctl.signal);
    const onCloseAbort = () => {
      ctl.abort(this._closeController.signal.reason || createAbortError('Proxy manager closed'));
    };
    const onExternalAbort = () => {
      ctl.abort(externalSignal.reason || createAbortError());
    };
    if (this._closeController.signal.aborted) {
      onCloseAbort();
      return { signal: ctl.signal, cleanup: noop };
    }
    if (externalSignal.aborted) {
      onExternalAbort();
      return { signal: ctl.signal, cleanup: noop };
    }
    this._closeController.signal.addEventListener('abort', onCloseAbort, { once: true });
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    return {
      signal: ctl.signal,
      cleanup: () => {
        this._closeController.signal.removeEventListener('abort', onCloseAbort);
        externalSignal.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  _detectPrivateGatewayIps(entries) {
    if (!Array.isArray(entries) || entries.length === 0 || this._explicitMaxPortsPerIp) {
      return;
    }
    for (const entry of entries) {
      if (!entry || entry.tier === 'public' || !entry.host || net.isIP(entry.host) === 0) {
        continue;
      }
      const hostKey = String(entry.host).toLowerCase();
      let ports = this._privateHostPorts.get(hostKey);
      if (!ports) {
        ports = new Set();
        this._privateHostPorts.set(hostKey, ports);
      }
      if (Number.isInteger(entry.port)) {
        ports.add(entry.port);
      }
      if (entry.username) {
        let users = this._privateHostUsers.get(hostKey);
        if (!users) {
          users = new Set();
          this._privateHostUsers.set(hostKey, users);
        }
        users.add(entry.username);
        if (users.size >= 2) {
          this._privateGatewayIps.add(hostKey);
        }
      }
      if (isPrivateLanIp(hostKey) && ports.size >= PRIVATE_LAN_GATEWAY_MIN_PORTS) {
        this._privateGatewayIps.add(hostKey);
      } else if (ports.size >= BACKCONNECT_GATEWAY_MIN_ENTRIES) {
        this._privateGatewayIps.add(hostKey);
      }
    }
  }

  _getPortLimitForHost(host, tier = 'private') {
    if (net.isIP(host) === 0) {
      if (tier === 'public' && !this._explicitMaxPortsPerHostname) {
        return DEFAULT_MAX_PORTS_PER_HOSTNAME;
      }
      return this.maxPortsPerHostname;
    }
    if (!this._explicitMaxPortsPerIp && isLoopbackHost(host)) {
      if (tier === 'public') {
        return this.maxPortsPerIp;
      }
      return this._explicitMaxPortsPerPrivateIp ? this.maxPortsPerPrivateIp : this.maxPortsPerHostname;
    }
    if (tier === 'private' && !this._explicitMaxPortsPerIp) {
      if (this._explicitMaxPortsPerPrivateIp) {
        return this.maxPortsPerPrivateIp;
      }
      if (this._privateGatewayIps.has(String(host || '').toLowerCase())) {
        return this.maxPortsPerPrivateIp;
      }
    }
    return this.maxPortsPerIp;
  }

  _invalidateStatsCache() {
    this._statsDirty = true;
    this._statsCache = null;
  }

  _syncHealthyStatsForKey(key, now = Date.now()) {
    const meta = this.proxyMeta.get(key);
    if (!meta) {
      return;
    }
    const proxy = this.proxies.get(key);
    const shouldBeActive =
      this.healthyPool.has(key) &&
      Boolean(proxy) &&
      !this._isBlocked(key, now) &&
      !this._isSoftExcluded(key, now);
    const isPrivate = Boolean(proxy && proxy.tier === 'private');
    const nextBps = shouldBeActive ? (this.proxyEmaBps.get(key) || 0) : 0;
    const nextMeasured = shouldBeActive && nextBps > 0;
    const nextTopLane = nextMeasured && nextBps >= TIER0_MIN_BPS;
    const nextPrivateActive = shouldBeActive && isPrivate;
    const nextHotQualifying = nextPrivateActive && !meta._isProbeOnly && nextBps >= TIER1_MIN_BPS;
    const nextTopLanePrivate = nextPrivateActive && !meta._isProbeOnly && nextBps >= TIER0_MIN_BPS;

    if (meta._inActiveHealthy && !shouldBeActive) {
      this._verifiedHealthyCount = Math.max(0, this._verifiedHealthyCount - 1);
      meta._inActiveHealthy = false;
    } else if (!meta._inActiveHealthy && shouldBeActive) {
      this._verifiedHealthyCount += 1;
      meta._inActiveHealthy = true;
    }

    if (meta._inActivePrivateHealthy && !nextPrivateActive) {
      this._activePrivateHealthyCount = Math.max(0, this._activePrivateHealthyCount - 1);
      meta._inActivePrivateHealthy = false;
    } else if (!meta._inActivePrivateHealthy && nextPrivateActive) {
      this._activePrivateHealthyCount += 1;
      meta._inActivePrivateHealthy = true;
    }

    if (meta._inHotQualifying && !nextHotQualifying) {
      this._hotQualifyingCount = Math.max(0, this._hotQualifyingCount - 1);
      meta._inHotQualifying = false;
    } else if (!meta._inHotQualifying && nextHotQualifying) {
      this._hotQualifyingCount += 1;
      meta._inHotQualifying = true;
    }

    const prevMeasured = meta._countedBps > 0;
    if (prevMeasured && !nextMeasured) {
      this._measuredHealthyCount = Math.max(0, this._measuredHealthyCount - 1);
    } else if (!prevMeasured && nextMeasured) {
      this._measuredHealthyCount += 1;
    }
    if (meta._countedBps !== nextBps) {
      this._aggregateBps += nextBps - meta._countedBps;
      if (this._aggregateBps < 0 || this._measuredHealthyCount === 0) {
        this._aggregateBps = 0;
      }
      meta._countedBps = nextBps;
    }

    if (meta._countedTopLane && !nextTopLane) {
      this._topLaneCount = Math.max(0, this._topLaneCount - 1);
      meta._countedTopLane = false;
    } else if (!meta._countedTopLane && nextTopLane) {
      this._topLaneCount += 1;
      meta._countedTopLane = true;
    }

    if (meta._countedTopLanePrivate && !nextTopLanePrivate) {
      this._topLanePrivateCount = Math.max(0, this._topLanePrivateCount - 1);
      meta._countedTopLanePrivate = false;
    } else if (!meta._countedTopLanePrivate && nextTopLanePrivate) {
      this._topLanePrivateCount += 1;
      meta._countedTopLanePrivate = true;
    }
    this._invalidateStatsCache();
  }

  onPoolGrown(listener) {
    if (typeof listener !== 'function') {
      return noop;
    }
    this._poolGrowthListeners.add(listener);
    return () => {
      this._poolGrowthListeners.delete(listener);
    };
  }

  _notifyPoolGrowth(added) {
    if (added <= 0 || this._closed || this._poolGrowthListeners.size === 0) {
      return;
    }
    const payload = { added, total: this.proxies.size };
    for (const listener of Array.from(this._poolGrowthListeners)) {
      try {
        listener(payload);
      } catch {}
    }
  }

  _ensureMeta(key, tier = 'private') {
    let meta = this.proxyMeta.get(key);
    if (!meta) {
      meta = {
        ewmaBps: 0,
        ewmaTtfbMs: 0,
        inFlight: 0,
        successCount: 0,
        consecutiveFails: 0,
        bannedUntil: 0,
        banCause: null,
        tier: tier === 'public' ? 'public' : 'private',
        _isProbeOnly: false,
        _inActiveHealthy: false,
        _inActivePrivateHealthy: false,
        _inHotQualifying: false,
        _countedBps: 0,
        _countedTopLane: false,
        _countedTopLanePrivate: false,
      };
      this.proxyMeta.set(key, meta);
    }
    return meta;
  }

  _addProxyEntry(entry) {
    if (!entry || !entry.key) {
      return false;
    }
    const normalizedTier = entry.tier === 'public' ? 'public' : 'private';
    const existing = this.proxies.get(entry.key);
    if (existing) {
      if (existing.tier === 'public' && normalizedTier === 'private') {
        existing.tier = 'private';
        this._publicCount = Math.max(0, this._publicCount - 1);
        this._privateCount += 1;
        if (this.blockedUntil.has(entry.key)) {
          this._blockedPrivateCount += 1;
        } else if (this.softExcludedUntil.has(entry.key)) {
          this._softPrivateCount += 1;
        }
        const meta = this._ensureMeta(entry.key, 'private');
        meta.tier = 'private';
        this._proxyListCache = null;
        this._prewarmOrderDirty = true;
        this._syncHealthyStatsForKey(entry.key);
      }
      return false;
    }

    const hostKey = String(entry.host || '').toLowerCase();
    const existingForHost = this._ipCounts.get(hostKey) || 0;
    const hostLimit = this._getPortLimitForHost(entry.host, normalizedTier);
    if (existingForHost >= hostLimit) {
      return false;
    }

    const stored = { ...entry, tier: normalizedTier };
    this.proxies.set(stored.key, stored);
    this._ensureMeta(stored.key, normalizedTier);
    this._ipCounts.set(hostKey, existingForHost + 1);
    if (normalizedTier === 'private') {
      this._privateCount += 1;
    } else {
      this._publicCount += 1;
    }
    this._proxyListCache = null;
    this._prewarmOrderDirty = true;

    const blockedEntry = this.blockedUntil.get(stored.key);
    if (blockedEntry) {
      this._blockedCount += 1;
      if (normalizedTier === 'private') {
        this._blockedPrivateCount += 1;
      }
      if (blockedEntry.banCause === '509') {
        this._banned509Count += 1;
      }
    } else if (this.softExcludedUntil.has(stored.key)) {
      this._softExcludedCount += 1;
      if (normalizedTier === 'private') {
        this._softPrivateCount += 1;
      }
    }
    this._syncHealthyStatsForKey(stored.key);
    return true;
  }

  _removeProxyEntry(key) {
    if (!key || (this.inFlightCounts.get(key) || 0) > 0) {
      return false;
    }
    const proxy = this.proxies.get(key);
    if (!proxy) {
      return false;
    }
    this.healthyPool.delete(key);
    this._topLaneKeys.delete(key);
    this._syncHealthyStatsForKey(key);
    this._deleteBlocked(key);
    this._deleteSoftExcluded(key);
    if (proxy.tier === 'private') {
      this._privateCount = Math.max(0, this._privateCount - 1);
    } else {
      this._publicCount = Math.max(0, this._publicCount - 1);
    }
    const hostKey = String(proxy.host || '').toLowerCase();
    const prevIpCount = this._ipCounts.get(hostKey) || 0;
    if (prevIpCount <= 1) {
      this._ipCounts.delete(hostKey);
    } else {
      this._ipCounts.set(hostKey, prevIpCount - 1);
    }
    this.proxies.delete(key);
    this.proxyMeta.delete(key);
    this.proxyEmaBps.delete(key);
    this.consecutiveFailures.delete(key);
    this._consecutiveTrickles.delete(key);
    this._recentFailureTimestamps.delete(key);
    this._consecutive429s.delete(key);
    this._singleConnLockedUntil.delete(key);
    this._authFailedKeys.delete(key);
    this._forceConnectProxies.delete(key);
    this._evictAgent(key);
    this._proxyListCache = null;
    this._prewarmOrderDirty = true;
    this._invalidateStatsCache();
    return true;
  }

  _getProxyList() {
    if (!this._proxyListCache) {
      const privHttp = [];
      const privSocks = [];
      const pubHttp = [];
      const pubSocks = [];
      for (const proxy of this.proxies.values()) {
        if (proxy.tier === 'public') {
          if (proxy.protocol === 'socks5') {
            pubSocks.push(proxy);
          } else {
            pubHttp.push(proxy);
          }
        } else if (proxy.protocol === 'socks5') {
          privSocks.push(proxy);
        } else {
          privHttp.push(proxy);
        }
      }
      this._proxyListCache = privHttp.concat(privSocks, pubHttp, pubSocks);
    }
    return this._proxyListCache;
  }

  _ensurePrewarmOrder() {
    if (!this._prewarmOrderDirty) {
      return this._prewarmOrder;
    }
    this._prewarmOrderDirty = false;
    const newPrivHttp = [];
    const newPrivSocks = [];
    const newPubHttp = [];
    const newPubSocks = [];
    for (const [key, proxy] of this.proxies.entries()) {
      if (this._prewarmOrderSet.has(key)) {
        continue;
      }
      this._prewarmOrderSet.add(key);
      if (proxy.tier === 'public') {
        if (proxy.protocol === 'socks5') {
          newPubSocks.push(key);
        } else {
          newPubHttp.push(key);
        }
      } else if (proxy.protocol === 'socks5') {
        newPrivSocks.push(key);
      } else {
        newPrivHttp.push(key);
      }
    }
    shuffleInPlace(newPrivHttp);
    shuffleInPlace(newPrivSocks);
    shuffleInPlace(newPubHttp);
    shuffleInPlace(newPubSocks);

    const newPriv = newPrivHttp.concat(newPrivSocks);
    const newPub = newPubHttp.concat(newPubSocks);

    if (this._prewarmOrder.length === 0) {
      this._prewarmOrder = newPriv.concat(newPub);
      this.prewarmCursor = 0;
    } else {
      if (newPriv.length > 0) {
        const insertAt = Math.min(this.prewarmCursor, this._prewarmOrder.length);
        this._prewarmOrder.splice(insertAt, 0, ...newPriv);
      }
      if (newPub.length > 0) {
        this._prewarmOrder.push(...newPub);
      }
    }
    return this._prewarmOrder;
  }

  _isBlocked(key, now = Date.now()) {
    const entry = this.blockedUntil.get(key);
    return Boolean(entry && entry.until > now);
  }

  _isSoftExcluded(key, now = Date.now()) {
    const until = this.softExcludedUntil.get(key);
    return Boolean(until && until > now);
  }

  _isSingleConnLocked(key, now = Date.now()) {
    const until = this._singleConnLockedUntil.get(key);
    if (!until) {
      return false;
    }
    if (until <= now) {
      this._singleConnLockedUntil.delete(key);
      return false;
    }
    return true;
  }

  _setBlocked(key, entry) {
    const now = Date.now();
    const prevBlocked = this.blockedUntil.get(key);
    const hadBlocked = Boolean(prevBlocked);
    const prevWas509 = Boolean(prevBlocked && prevBlocked.banCause === '509');
    if (
      prevWas509 &&
      prevBlocked.until > now &&
      entry.banCause !== '509' &&
      !String(entry.banCause || '').startsWith('auth_')
    ) {
      if (entry.until > prevBlocked.until) {
        prevBlocked.until = entry.until;
        const meta = this.proxyMeta.get(key);
        if (meta) {
          meta.bannedUntil = entry.until;
        }
      }
      return;
    }
    const nextIs509 = entry.banCause === '509';
    const hadSoft = this.softExcludedUntil.delete(key);
    this.blockedUntil.set(key, entry);
    if (entry.until < this._nextBlockExpiryAt) {
      this._nextBlockExpiryAt = entry.until;
    }

    const meta = this.proxyMeta.get(key);
    if (meta) {
      meta.bannedUntil = entry.until;
      meta.banCause = entry.banCause;
    }

    const proxy = this.proxies.get(key);
    if (proxy) {
      const isPrivate = proxy.tier === 'private';
      if (hadSoft) {
        this._softExcludedCount = Math.max(0, this._softExcludedCount - 1);
        if (isPrivate) {
          this._softPrivateCount = Math.max(0, this._softPrivateCount - 1);
        }
      }
      if (!hadBlocked) {
        this._blockedCount += 1;
        if (isPrivate) {
          this._blockedPrivateCount += 1;
        }
      }
      if (!prevWas509 && nextIs509) {
        this._banned509Count += 1;
      } else if (prevWas509 && !nextIs509) {
        this._banned509Count = Math.max(0, this._banned509Count - 1);
      }
    }
    this._syncHealthyStatsForKey(key, now);
  }

  _deleteBlocked(key) {
    const prev = this.blockedUntil.get(key);
    if (prev && this.blockedUntil.delete(key)) {
      const meta = this.proxyMeta.get(key);
      if (meta) {
        meta.bannedUntil = 0;
        meta.banCause = null;
      }
      const proxy = this.proxies.get(key);
      if (proxy) {
        this._blockedCount = Math.max(0, this._blockedCount - 1);
        if (proxy.tier === 'private') {
          this._blockedPrivateCount = Math.max(0, this._blockedPrivateCount - 1);
        }
        if (prev.banCause === '509') {
          this._banned509Count = Math.max(0, this._banned509Count - 1);
        }
      }
      this._syncHealthyStatsForKey(key);
    }
  }

  _setSoftExcluded(key, until) {
    if (this.blockedUntil.has(key)) {
      if (this._isBlocked(key)) {
        return;
      }
      this._deleteBlocked(key);
    }
    const hadSoft = this.softExcludedUntil.has(key);
    this.softExcludedUntil.set(key, until);
    if (until < this._nextSoftExpiryAt) {
      this._nextSoftExpiryAt = until;
    }
    if (!hadSoft) {
      const proxy = this.proxies.get(key);
      if (proxy) {
        this._softExcludedCount += 1;
        if (proxy.tier === 'private') {
          this._softPrivateCount += 1;
        }
      }
    }
    this._syncHealthyStatsForKey(key);
  }

  _deleteSoftExcluded(key) {
    if (this.softExcludedUntil.delete(key)) {
      const proxy = this.proxies.get(key);
      if (proxy) {
        this._softExcludedCount = Math.max(0, this._softExcludedCount - 1);
        if (proxy.tier === 'private') {
          this._softPrivateCount = Math.max(0, this._softPrivateCount - 1);
        }
      }
      this._syncHealthyStatsForKey(key);
    }
  }

  _evictAgent(proxyKey) {
    if (!proxyKey) {
      return;
    }
    const directAgent = this.agentCache.get(proxyKey);
    if (directAgent) {
      this.agentCache.delete(proxyKey);
      destroyAgentSafe(directAgent);
    }
    const indexedKeys = this._poolIndex.get(proxyKey);
    if (indexedKeys) {
      this._poolIndex.delete(proxyKey);
      for (const cacheKey of indexedKeys) {
        const agent = this.agentCache.get(cacheKey);
        if (agent) {
          this.agentCache.delete(cacheKey);
          destroyAgentSafe(agent);
        }
      }
    }
  }

  _closeIdlePoolForKey(proxyKey) {
    if (!proxyKey) {
      return;
    }
    const directAgent = this.agentCache.get(proxyKey);
    if (directAgent && !isPoolBusy(directAgent)) {
      this.agentCache.delete(proxyKey);
      closeAgentSafe(directAgent);
    }
    const indexedKeys = this._poolIndex.get(proxyKey);
    if (indexedKeys) {
      for (const cacheKey of Array.from(indexedKeys)) {
        const agent = this.agentCache.get(cacheKey);
        if (!agent) {
          indexedKeys.delete(cacheKey);
        } else if (!isPoolBusy(agent)) {
          this.agentCache.delete(cacheKey);
          indexedKeys.delete(cacheKey);
          closeAgentSafe(agent);
        }
      }
      if (indexedKeys.size === 0) {
        this._poolIndex.delete(proxyKey);
      }
    }
  }

  _hasWarmSocket(proxyKey) {
    if (!proxyKey) {
      return false;
    }
    const directAgent = this.agentCache.get(proxyKey);
    if (directAgent && directAgent.stats && (Number(directAgent.stats.connected) || 0) > 0) {
      return true;
    }
    const indexedKeys = this._poolIndex.get(proxyKey);
    if (indexedKeys) {
      for (const cacheKey of indexedKeys) {
        const agent = this.agentCache.get(cacheKey);
        if (agent && agent.stats && (Number(agent.stats.connected) || 0) > 0) {
          return true;
        }
      }
    }
    return false;
  }

  evictPool(proxyKey) {
    this._evictAgent(proxyKey);
  }

  evictAgent(proxyKey) {
    this._evictAgent(proxyKey);
  }

  _notifyHealthyWaiters() {
    if (this._healthyWaiters.size === 0) {
      return;
    }
    const activeCount = this.getActiveHealthyCount();
    for (const waiter of Array.from(this._healthyWaiters)) {
      if (this.authErrorDetected || this._closed || activeCount >= waiter.target) {
        this._healthyWaiters.delete(waiter);
        waiter.cleanup();
        waiter.resolve(activeCount);
      }
    }
  }

  _maybeResumePrewarm() {
    if (this._closed || this._retired || !this._lastPrewarmUrl || this.prewarmPromise || this.authErrorDetected) {
      return;
    }
    if (this.getActiveHealthyCount() >= this.prewarmTargetHealthy) {
      return;
    }
    const now = Date.now();
    if (this.lastEmptyPassAt > 0 && now - this.lastEmptyPassAt < this.prewarmCooldownMs) {
      return;
    }
    Promise.resolve(
      this.prewarm(this._lastPrewarmUrl, null, {
        targetHealthy: this.prewarmTargetHealthy,
        totalBytes: this._lastPrewarmTotalBytes,
        probeUrls: this._lastPrewarmProbeUrls,
        maxPerUrl: this._lastPrewarmMaxPerUrl,
        probeConcurrency: this._lastPrewarmProbeConcurrency,
      })
    ).catch(() => {});
  }

  _maybeTriggerPublicFallback(signal) {
    if (!this.usePublicProxyFallback || this.publicListUrls.length === 0 || this._closed) {
      return;
    }
    if (this.hasPrivateConfig && this.getAvailablePrivateCount() >= this.minPrivateReserve) {
      return;
    }
    const now = Date.now();
    if (this.lastPublicRefreshAt > 0 && now - this.lastPublicRefreshAt < this.refreshIntervalMs && this._publicCount > 0) {
      return;
    }
    if (this._publicLoadingPromise) {
      return;
    }
    const linked = this._linkCloseSignal(signal);
    this._publicLoadingPromise = this._fetchUrlsAndMerge(this.publicListUrls, 'public', linked.signal)
      .then(() => {
        if (!this._closed) {
          this.lastPublicRefreshAt = Date.now();
        }
      })
      .catch(() => {})
      .finally(() => {
        linked.cleanup();
        this._publicLoadingPromise = null;
      });
  }

  purgeExpired(now = Date.now(), force = false) {
    const dueByExpiry =
      now >= this._nextBlockExpiryAt ||
      now >= this._nextSoftExpiryAt ||
      now >= this._nextSingleConnExpiryAt;
    if (!force && !dueByExpiry && this._lastPurgeAt > 0 && now - this._lastPurgeAt < PURGE_RATE_LIMIT_MS) {
      return;
    }
    this._lastPurgeAt = now;
    let nextBlock = Infinity;
    let purgedAny = false;
    for (const [key, entry] of this.blockedUntil.entries()) {
      if (entry.until <= now) {
        this.blockedUntil.delete(key);
        purgedAny = true;
        const meta = this.proxyMeta.get(key);
        if (meta) {
          meta.bannedUntil = 0;
          meta.banCause = null;
        }
        const proxy = this.proxies.get(key);
        if (proxy) {
          this._blockedCount = Math.max(0, this._blockedCount - 1);
          if (proxy.tier === 'private') {
            this._blockedPrivateCount = Math.max(0, this._blockedPrivateCount - 1);
          }
          if (entry.banCause === '509') {
            this._banned509Count = Math.max(0, this._banned509Count - 1);
          }
        }
        this._syncHealthyStatsForKey(key, now);
      } else if (entry.until < nextBlock) {
        nextBlock = entry.until;
      }
    }
    this._nextBlockExpiryAt = nextBlock;

    let nextSoft = Infinity;
    for (const [key, until] of this.softExcludedUntil.entries()) {
      if (until <= now) {
        this.softExcludedUntil.delete(key);
        purgedAny = true;
        const proxy = this.proxies.get(key);
        if (proxy) {
          this._softExcludedCount = Math.max(0, this._softExcludedCount - 1);
          if (proxy.tier === 'private') {
            this._softPrivateCount = Math.max(0, this._softPrivateCount - 1);
          }
        }
        this._syncHealthyStatsForKey(key, now);
      } else if (until < nextSoft) {
        nextSoft = until;
      }
    }
    this._nextSoftExpiryAt = nextSoft;

    let nextSingleConn = Infinity;
    for (const [key, until] of this._singleConnLockedUntil.entries()) {
      if (until <= now) {
        this._singleConnLockedUntil.delete(key);
      } else if (until < nextSingleConn) {
        nextSingleConn = until;
      }
    }
    this._nextSingleConnExpiryAt = nextSingleConn;

    if (purgedAny) {
      this._invalidateStatsCache();
    }
  }

  getAvailablePrivateCount(now = Date.now()) {
    if (this._privateCount === 0) {
      return 0;
    }
    this.purgeExpired(now);
    return Math.max(0, this._privateCount - this._blockedPrivateCount - this._softPrivateCount);
  }

  async _fetchUrlsAndMerge(urls, tier, signal) {
    const fetchFn = this.fetchImpl;
    if (typeof fetchFn !== 'function' || !urls || urls.length === 0) {
      return 0;
    }
    const results = await Promise.allSettled(
      urls.map(async (listUrl) => {
        const timeoutCtl = createTimeoutController(this.listFetchTimeoutMs, signal);
        try {
          const response = await fetchFn(listUrl, {
            method: 'GET',
            signal: timeoutCtl.signal,
          });
          if (!response || !response.ok) {
            return { ok: false, entries: [] };
          }
          const text = await response.text();
          const defaultProto = inferDefaultProtocolForListUrl(listUrl);
          const parsed = [];
          for (const line of text.split(/[\r\n]+/)) {
            const entry = parseProxyLine(line, defaultProto, { tier });
            if (entry) {
              parsed.push(entry);
            }
          }
          return { ok: true, entries: parsed };
        } finally {
          timeoutCtl.cleanup();
        }
      })
    );

    const httpEntries = [];
    const socksEntries = [];
    const latestKeys = new Set();
    let succeededUrls = 0;
    for (const result of results) {
      if (result.status !== 'fulfilled' || !result.value || !result.value.ok) {
        continue;
      }
      succeededUrls += 1;
      for (const entry of result.value.entries) {
        latestKeys.add(entry.key);
        if (entry.protocol === 'socks5') {
          socksEntries.push(entry);
        } else {
          httpEntries.push(entry);
        }
      }
    }

    const normalizedTier = tier === 'public' ? 'public' : 'private';
    if (succeededUrls === urls.length && latestKeys.size > 0) {
      let removedAny = false;
      for (const [key, proxy] of Array.from(this.proxies.entries())) {
        if (proxy.tier !== normalizedTier) {
          continue;
        }
        if (normalizedTier === 'private' && this._inlinePrivateKeys.has(key)) {
          continue;
        }
        if (!latestKeys.has(key) && this._removeProxyEntry(key)) {
          removedAny = true;
        }
      }
      if (removedAny) {
        this._prewarmOrder = this._prewarmOrder.filter((k) => this.proxies.has(k));
        this._prewarmOrderSet = new Set(this._prewarmOrder);
        this.prewarmCursor = this._prewarmOrder.length > 0
          ? this.prewarmCursor % this._prewarmOrder.length
          : 0;
      }
    }

    if (tier !== 'public') {
      this._detectPrivateGatewayIps(httpEntries.concat(socksEntries));
    }
    let added = 0;
    for (const entry of httpEntries) {
      if (this._addProxyEntry(entry)) {
        added += 1;
      }
    }
    for (const entry of socksEntries) {
      if (this._addProxyEntry(entry)) {
        added += 1;
      }
    }
    if (added > 0) {
      this._notifyPoolGrowth(added);
    }
    return added;
  }

  async refreshCustomProxyUrl(signal) {
    if (signal && signal.aborted) {
      throw createAbortError();
    }
    if (this._closed || this.privateListUrls.length === 0) {
      return { added: 0, total: this.proxies.size };
    }
    const linked = this._linkCloseSignal(signal);
    try {
      const added = await this._fetchUrlsAndMerge(this.privateListUrls, 'private', linked.signal);
      if (!this._closed) {
        this.lastPrivateRefreshAt = Date.now();
        this.lastRefreshAt = this.lastPrivateRefreshAt;
      }
      return { added, total: this.proxies.size };
    } finally {
      linked.cleanup();
    }
  }

  async ensureLoaded(signal, { forceRefresh = false } = {}) {
    if (signal && signal.aborted) {
      throw createAbortError();
    }
    if (this._closed) {
      return this.getStats();
    }
    const now = Date.now();
    this.purgeExpired(now);

    const needsPrivateFetch = this.privateListUrls.length > 0 && (
      forceRefresh ||
      this.lastPrivateRefreshAt === 0 ||
      now - this.lastPrivateRefreshAt >= this.proxyUrlRefreshMs
    );

    const shouldCheckPublic = this.usePublicProxyFallback && this.publicListUrls.length > 0;
    const needsPublicBeforePrivate = shouldCheckPublic && !this.hasPrivateConfig && (
      forceRefresh ||
      this.lastPublicRefreshAt === 0 ||
      (now - this.lastPublicRefreshAt >= this.refreshIntervalMs && this._publicCount === 0)
    );

    if (!needsPrivateFetch && !needsPublicBeforePrivate) {
      const privateShortage = shouldCheckPublic &&
        this.hasPrivateConfig &&
        this.getAvailablePrivateCount(now) < this.minPrivateReserve &&
        (this.lastPublicRefreshAt === 0 || now - this.lastPublicRefreshAt >= this.refreshIntervalMs);
      if (!privateShortage) {
        return this.getStats();
      }
    }

    if (this.loadingPromise) {
      const waitLinked = this._linkCloseSignal(signal);
      try {
        return await awaitWithSignal(this.loadingPromise, waitLinked.signal);
      } finally {
        waitLinked.cleanup();
      }
    }

    const linked = this._linkCloseSignal(signal);
    this.loadingPromise = (async () => {
      try {
        if (needsPrivateFetch) {
          await this._fetchUrlsAndMerge(this.privateListUrls, 'private', linked.signal);
          if (!this._closed) {
            this.lastPrivateRefreshAt = Date.now();
          }
        }

        const afterPrivateNow = Date.now();
        const privateAvailable = this.getAvailablePrivateCount(afterPrivateNow);
        const shouldFetchPublic =
          !this._closed &&
          this.usePublicProxyFallback &&
          this.publicListUrls.length > 0 &&
          (!this.hasPrivateConfig || privateAvailable < this.minPrivateReserve) &&
          (forceRefresh || this.lastPublicRefreshAt === 0 || afterPrivateNow - this.lastPublicRefreshAt >= this.refreshIntervalMs);

        if (shouldFetchPublic) {
          if (this._publicLoadingPromise) {
            await awaitWithSignal(this._publicLoadingPromise, linked.signal);
          } else {
            await this._fetchUrlsAndMerge(this.publicListUrls, 'public', linked.signal);
            if (!this._closed) {
              this.lastPublicRefreshAt = Date.now();
            }
          }
        }

        if (!this._closed) {
          this.lastRefreshAt = Date.now();
        }
        return this.getStats();
      } finally {
        linked.cleanup();
      }
    })();

    try {
      return await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  registerActiveDownloadSlots(downloadId, slots) {
    if (downloadId === null || downloadId === undefined) {
      return this._totalRegisteredDownloadSlots;
    }
    const key = String(downloadId);
    const normalized = Number.isFinite(Number(slots)) && Number(slots) > 0
      ? Math.floor(Number(slots))
      : 0;
    const prev = this._activeDownloadSlots.get(key) || 0;
    if (normalized <= 0) {
      if (this._activeDownloadSlots.delete(key)) {
        this._totalRegisteredDownloadSlots = Math.max(0, this._totalRegisteredDownloadSlots - prev);
        this._invalidateStatsCache();
      }
      return this._totalRegisteredDownloadSlots;
    }
    if (prev !== normalized) {
      this._activeDownloadSlots.set(key, normalized);
      this._totalRegisteredDownloadSlots = Math.max(0, this._totalRegisteredDownloadSlots - prev + normalized);
      this._invalidateStatsCache();
    }
    return this._totalRegisteredDownloadSlots;
  }

  unregisterActiveDownloadSlots(downloadId) {
    if (downloadId === null || downloadId === undefined) {
      return this._totalRegisteredDownloadSlots;
    }
    const key = String(downloadId);
    const prev = this._activeDownloadSlots.get(key) || 0;
    if (this._activeDownloadSlots.delete(key)) {
      this._totalRegisteredDownloadSlots = Math.max(0, this._totalRegisteredDownloadSlots - prev);
      this._invalidateStatsCache();
    }
    return this._totalRegisteredDownloadSlots;
  }

  getTotalActiveDownloadSlots() {
    return this._totalRegisteredDownloadSlots;
  }

  _resolveEffectiveActiveSlots(explicitSlots) {
    const localSlots = Number.isFinite(explicitSlots) && explicitSlots > 0
      ? Math.floor(explicitSlots)
      : 0;
    if (this._totalRegisteredDownloadSlots > 0) {
      return Math.max(localSlots, this._totalRegisteredDownloadSlots);
    }
    return localSlots;
  }

  getInFlightCount(proxyKey) {
    return this.inFlightCounts.get(proxyKey) || 0;
  }

  getMaxInFlightForProxy(proxyKey, options = null) {
    if (this._isSingleConnLocked(proxyKey)) {
      return 1;
    }
    const base = this.maxInFlightPerProxy;
    const explicitSlots = options && Number.isFinite(options.totalActiveSlots) && options.totalActiveSlots > 0
      ? Math.floor(options.totalActiveSlots)
      : 0;
    const effectiveSlots = this._resolveEffectiveActiveSlots(explicitSlots);
    if (effectiveSlots > 0) {
      const available = options && Number.isFinite(options.availableHealthy)
        ? options.availableHealthy
        : Math.max(0, this.proxies.size - this._blockedCount - this._softExcludedCount);
      if (available >= effectiveSlots) {
        return 1;
      }
      const ema = this.proxyEmaBps.get(proxyKey) || 0;
      if (ema >= POOL_DEMAND_TWO_CONN_MIN_BPS) {
        const demandRatio = available > 0 ? Math.ceil(effectiveSlots / available) : 2;
        const maxPerFastProxy = ema >= TIER0_ULTRA_MIN_BPS ? 6 : 4;
        return Math.min(maxPerFastProxy, Math.max(2, demandRatio));
      }
      if (this._totalRegisteredDownloadSlots > 0 && available > 0 && effectiveSlots > available && ema >= SLOW_PROXY_MAX_BPS) {
        return 2;
      }
      return 1;
    }
    if (base >= 2) {
      return base;
    }
    const ema = this.proxyEmaBps.get(proxyKey) || 0;
    if (ema > this.fastProxyEmaThresholdBps) {
      return 2;
    }
    return base;
  }

  getProxySpeedTier(proxyKey) {
    const ema = this.proxyEmaBps.get(proxyKey) || 0;
    return getProxySpeedTier(ema);
  }

  getRecommendedChunkSize(proxyKey, options = {}) {
    const meta = this.proxyMeta.get(proxyKey);
    const ema = meta && meta._isProbeOnly ? 0 : (this.proxyEmaBps.get(proxyKey) || 0);
    const proxy = this.proxies.get(proxyKey);
    const tierLabel = proxy && proxy.tier === 'public' ? 'public' : 'private';
    return computeRecommendedChunkSize(ema, tierLabel, options);
  }

  releaseProxy(proxyKey) {
    if (!proxyKey) {
      return;
    }
    const current = this.inFlightCounts.get(proxyKey) || 0;
    if (current <= 0) {
      return;
    }
    if (current === 1) {
      this.inFlightCounts.delete(proxyKey);
    } else {
      this.inFlightCounts.set(proxyKey, current - 1);
    }
    this._activeInFlightTotal = Math.max(0, this._activeInFlightTotal - 1);
    const meta = this.proxyMeta.get(proxyKey);
    if (meta) {
      meta.inFlight = Math.max(0, current - 1);
    }
    if (current === 1 && meta && !meta._isProbeOnly && meta.tier === 'private') {
      const ema = this.proxyEmaBps.get(proxyKey) || 0;
      const effectiveSlots = this._resolveEffectiveActiveSlots(0) || 16;
      if (ema > 0 && ema < TIER1_MIN_BPS && this._hotQualifyingCount >= Math.max(16, effectiveSlots)) {
        this._closeIdlePoolForKey(proxyKey);
      }
    }
    this._invalidateStatsCache();
  }

  getActiveHealthyCount(now = Date.now()) {
    this.purgeExpired(now);
    return this._verifiedHealthyCount;
  }

  async waitForHealthyProxies({ minReady = 4, maxWaitMs = 3000, signal } = {}) {
    const target = Number.isFinite(minReady) && minReady >= 1 ? Math.floor(minReady) : 4;
    const waitMs = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 3000;
    const current = this.getActiveHealthyCount();
    if (this.authErrorDetected || current >= target) {
      return current;
    }
    if (signal && signal.aborted) {
      throw signal.reason || createAbortError();
    }
    if (this._closed || waitMs === 0) {
      return current;
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        target,
        resolve,
        reject,
        cleanup: () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
        },
      };

      const onAbort = () => {
        this._healthyWaiters.delete(waiter);
        waiter.cleanup();
        reject(signal.reason || createAbortError());
      };

      timer = setTimeout(() => {
        this._healthyWaiters.delete(waiter);
        waiter.cleanup();
        resolve(this.getActiveHealthyCount());
      }, waitMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._healthyWaiters.add(waiter);
    });
  }

  acquireProxy(excludeSetOrOpts, maybeOpts) {
    let excludeSet = null;
    let opts = {};

    if (excludeSetOrOpts === null || excludeSetOrOpts === undefined) {
      opts = (maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {};
    } else if (excludeSetOrOpts instanceof Set) {
      excludeSet = excludeSetOrOpts;
      opts = (maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {};
    } else if (Array.isArray(excludeSetOrOpts)) {
      excludeSet = new Set(excludeSetOrOpts);
      opts = (maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {};
    } else if (excludeSetOrOpts && typeof excludeSetOrOpts === 'object') {
      opts = excludeSetOrOpts;
      if (opts.excludeKeys instanceof Set) {
        excludeSet = opts.excludeKeys;
      } else if (Array.isArray(opts.excludeKeys)) {
        excludeSet = new Set(opts.excludeKeys);
      } else if (opts.excludeSet instanceof Set) {
        excludeSet = opts.excludeSet;
      } else if (Array.isArray(opts.excludeSet)) {
        excludeSet = new Set(opts.excludeSet);
      }
    }

    const preferFast = Boolean(opts.preferFast);
    const verifiedOnly = Boolean(opts.verifiedOnly) || (Number.isFinite(opts.minEwmaBps) && opts.minEwmaBps > 0);
    const minEwmaBps = Number.isFinite(opts.minEwmaBps) && opts.minEwmaBps > 0 ? opts.minEwmaBps : 0;
    const allowExplore = opts.allowExplore !== undefined ? Boolean(opts.allowExplore) : !preferFast && !verifiedOnly;
    const explicitTotalActiveSlots = Number.isFinite(opts.totalActiveSlots) && opts.totalActiveSlots > 0
      ? Math.floor(opts.totalActiveSlots)
      : 0;
    const totalActiveSlots = this._resolveEffectiveActiveSlots(explicitTotalActiveSlots);

    const now = Date.now();
    this.purgeExpired(now);

    if (this.usePublicProxyFallback && this.hasPrivateConfig && this.getAvailablePrivateCount(now) < this.minPrivateReserve) {
      this._maybeTriggerPublicFallback();
    }

    const isEligible = (key) => {
      if (this._isBlocked(key, now) || this._isSoftExcluded(key, now)) {
        return false;
      }
      if (excludeSet && excludeSet.has(key)) {
        return false;
      }
      return true;
    };

    const claim = (candidate) => {
      const current = this.inFlightCounts.get(candidate.key) || 0;
      this.inFlightCounts.set(candidate.key, current + 1);
      this._activeInFlightTotal += 1;
      const meta = this.proxyMeta.get(candidate.key);
      if (meta) {
        meta.inFlight = current + 1;
      }
      this._invalidateStatsCache();
      return candidate;
    };

    const list = this._getProxyList();
    const count = list.length;
    if (count === 0) {
      return null;
    }

    const availableTotal = Math.max(0, count - this._blockedCount - this._softExcludedCount);
    const maxCapOpts = totalActiveSlots > 0
      ? { totalActiveSlots, availableHealthy: availableTotal }
      : null;

    this._dispatchCounter += 1;

    const findIdleUnmeasured = (tierFilter) => {
      for (let offset = 0; offset < count; offset += 1) {
        const idx = (this.cursor + offset) % count;
        const candidate = list[idx];
        if (tierFilter && candidate.tier !== tierFilter) {
          continue;
        }
        if (this.healthyPool.has(candidate.key)) {
          continue;
        }
        if (!isEligible(candidate.key)) {
          continue;
        }
        if ((this.inFlightCounts.get(candidate.key) || 0) > 0) {
          continue;
        }
        this.cursor = (idx + 1) % count;
        return candidate;
      }
      return null;
    };

    const pickBestHealthy = (tierFilter, idleOnly) => {
      let best = null;
      let bestScore = -1;
      let bestEma = -1;
      let bestLoad = Infinity;

      for (const key of this.healthyPool) {
        const candidate = this.proxies.get(key);
        if (!candidate) {
          this.healthyPool.delete(key);
          this._topLaneKeys.delete(key);
          this._syncHealthyStatsForKey(key, now);
          continue;
        }
        if (tierFilter && candidate.tier !== tierFilter) {
          continue;
        }
        if (!isEligible(key)) {
          continue;
        }
        const ema = this.proxyEmaBps.get(key) || 0;
        if (minEwmaBps > 0 && ema < minEwmaBps) {
          continue;
        }
        const load = this.inFlightCounts.get(key) || 0;
        if (idleOnly && load > 0) {
          continue;
        }
        if (!idleOnly) {
          const cap = this.getMaxInFlightForProxy(key, maxCapOpts);
          if (load >= cap) {
            continue;
          }
        }
        const meta = this.proxyMeta.get(key);
        const isProbeOnly = Boolean(meta && (meta._isProbeOnly || ema === 0));
        const baseScore = isProbeOnly && minEwmaBps === 0 && !preferFast
          ? Math.max(ema, TIER1_MIN_BPS)
          : ema;
        const ewmaTtfbMs = meta && Number.isFinite(meta.ewmaTtfbMs) ? meta.ewmaTtfbMs : 0;
        const ttfbFactor = ewmaTtfbMs > 400
          ? Math.max(0.75, 1 / (1 + (ewmaTtfbMs - 400) / 2000))
          : 1;
        const hasWarm = this._hasWarmSocket(key);
        const warmBonus = hasWarm
          ? (!isProbeOnly && ema >= TIER1_MIN_BPS ? WARM_SOCKET_AFFINITY_BONUS : WARM_SLOW_SOCKET_AFFINITY_BONUS)
          : 1;
        const score = baseScore * ttfbFactor * warmBonus;
        if (
          !best ||
          score > bestScore ||
          (score === bestScore && (ema > bestEma || (ema === bestEma && load < bestLoad)))
        ) {
          best = candidate;
          bestScore = score;
          bestEma = ema;
          bestLoad = load;
        }
      }
      return best;
    };

    const effectiveSlots = totalActiveSlots > 0 ? totalActiveSlots : 16;
    const availablePriv = this.getAvailablePrivateCount(now);
    const pacerCongested = Boolean(this._connectPacer && this._connectPacer.isCongested(now));
    const hotSetTarget = Math.min(
      availablePriv,
      Math.max(HOT_SET_MIN_SIZE, Math.min(HOT_SET_MAX_SIZE, Math.ceil(effectiveSlots * HOT_SET_SLOT_MULTIPLIER)))
    );
    const fastHotTarget = Math.min(
      availablePriv,
      Math.max(FAST_HOT_MIN_SIZE, Math.ceil(effectiveSlots * FAST_HOT_SLOT_MULTIPLIER))
    );
    const discoveryCap = pacerCongested
      ? Math.min(
        availablePriv,
        Math.max(
          DISCOVERY_CONGESTED_CAP_MIN,
          Math.min(DISCOVERY_CONGESTED_CAP_MAX, Math.ceil(effectiveSlots * DISCOVERY_CONGESTED_CAP_SLOT_MULTIPLIER))
        )
      )
      : Math.min(
        availablePriv,
        Math.max(
          DISCOVERY_CAP_MIN,
          Math.min(DISCOVERY_CAP_MAX, Math.ceil(effectiveSlots * DISCOVERY_CAP_SLOT_MULTIPLIER))
        )
      );

    const idlePrivHealthy = this.healthyPool.size > 0 ? pickBestHealthy('private', true) : null;

    if (idlePrivHealthy) {
      if (allowExplore && !verifiedOnly && availablePriv > this._activePrivateHealthyCount) {
        const bestMeta = this.proxyMeta.get(idlePrivHealthy.key);
        const bestEma = this.proxyEmaBps.get(idlePrivHealthy.key) || 0;
        const bestIsProbe = Boolean(bestMeta && (bestMeta._isProbeOnly || bestEma === 0));
        const isBestTier0 = !bestIsProbe && bestEma >= TIER0_MIN_BPS;
        const isBestSlow = !bestIsProbe && bestEma > 0 && bestEma < TIER1_MIN_BPS;
        const bestHasWarm = this._hasWarmSocket(idlePrivHealthy.key);
        const needsDegradedReplenish = this._hotQualifyingCount < Math.min(effectiveSlots, availablePriv);
        const canDiscover =
          isBestSlow ||
          (this._topLanePrivateCount < fastHotTarget && this._hotQualifyingCount < discoveryCap) ||
          this._activePrivateHealthyCount < hotSetTarget ||
          needsDegradedReplenish;

        if (!isBestTier0 && canDiscover) {
          let shouldProbeCold = false;
          if (isBestSlow) {
            shouldProbeCold =
              !pacerCongested ||
              this._hotQualifyingCount < effectiveSlots ||
              now - this._lastExploreAt >= DISCOVERY_SLOW_REPLACE_INTERVAL_MS;
          } else if (pacerCongested) {
            shouldProbeCold =
              this._dispatchCounter % 16 === 0 &&
              now - this._lastExploreAt >= DISCOVERY_CONGESTED_INTERVAL_MS;
          } else if (
            this._activePrivateHealthyCount < hotSetTarget ||
            this._hotQualifyingCount < Math.min(hotSetTarget, Math.ceil(effectiveSlots * 1.25))
          ) {
            const fillMod = bestHasWarm ? 8 : 4;
            const fillInterval = bestHasWarm ? DISCOVERY_WARM_FILL_INTERVAL_MS : DISCOVERY_FILL_INTERVAL_MS;
            shouldProbeCold =
              this._dispatchCounter % fillMod === 0 &&
              now - this._lastExploreAt >= fillInterval;
          } else {
            const upgradeMod = bestHasWarm ? 16 : 12;
            shouldProbeCold =
              this._dispatchCounter % upgradeMod === 0 &&
              now - this._lastExploreAt >= DISCOVERY_UPGRADE_INTERVAL_MS;
          }

          if (shouldProbeCold) {
            const explorePriv = findIdleUnmeasured('private');
            if (explorePriv) {
              this._lastExploreAt = now;
              return claim(explorePriv);
            }
          }
        }
      }
      return claim(idlePrivHealthy);
    }

    if (!verifiedOnly) {
      const idlePrivCold = findIdleUnmeasured('private');
      if (idlePrivCold) {
        return claim(idlePrivCold);
      }
    }

    if (this.healthyPool.size > 0) {
      const busyPrivHealthy = pickBestHealthy('private', false);
      if (busyPrivHealthy) {
        return claim(busyPrivHealthy);
      }
    }

    if (this.healthyPool.size > 0) {
      const idlePubHealthy = pickBestHealthy('public', true);
      if (idlePubHealthy) {
        return claim(idlePubHealthy);
      }
    }

    if (!verifiedOnly) {
      const idlePubCold = findIdleUnmeasured('public');
      if (idlePubCold) {
        return claim(idlePubCold);
      }
    }

    if (this.healthyPool.size > 0) {
      const busyPubHealthy = pickBestHealthy('public', false);
      if (busyPubHealthy) {
        return claim(busyPubHealthy);
      }
    }

    if (verifiedOnly) {
      return null;
    }

    if (totalActiveSlots > 0 && availableTotal >= totalActiveSlots) {
      return null;
    }

    let fallbackBest = null;
    let fallbackLoad = Infinity;
    let fallbackTierRank = 2;
    let fallbackEma = -1;
    for (let i = 0; i < count; i += 1) {
      const idx = (this.cursor + i) % count;
      const candidate = list[idx];
      if (!isEligible(candidate.key)) {
        continue;
      }
      const load = this.inFlightCounts.get(candidate.key) || 0;
      const cap = this.getMaxInFlightForProxy(candidate.key, maxCapOpts);
      if (totalActiveSlots > 0 && load >= cap) {
        continue;
      }
      const tierRank = candidate.tier === 'private' ? 0 : 1;
      const ema = this.proxyEmaBps.get(candidate.key) || 0;
      if (
        !fallbackBest ||
        tierRank < fallbackTierRank ||
        (tierRank === fallbackTierRank && load < fallbackLoad) ||
        (tierRank === fallbackTierRank && load === fallbackLoad && ema > fallbackEma)
      ) {
        fallbackBest = candidate;
        fallbackLoad = load;
        fallbackTierRank = tierRank;
        fallbackEma = ema;
      }
    }
    if (fallbackBest) {
      this.cursor = (this.cursor + 1) % count;
      return claim(fallbackBest);
    }

    return null;
  }

  markSuccess(proxyKey, telemetry) {
    if (!proxyKey || !this.proxies.has(proxyKey)) {
      return;
    }
    if (this._isBlocked(proxyKey)) {
      return;
    }
    if (this.blockedUntil.has(proxyKey)) {
      this._deleteBlocked(proxyKey);
    }
    this._deleteSoftExcluded(proxyKey);
    this.consecutiveFailures.delete(proxyKey);
    this._consecutive429s.delete(proxyKey);
    this.healthyPool.add(proxyKey);

    this._consecutiveAuthFailures = 0;
    this._totalSuccesses += 1;
    if (this.authErrorDetected) {
      this.authErrorDetected = false;
    }

    const proxy = this.proxies.get(proxyKey);
    const meta = this._ensureMeta(proxyKey, proxy ? proxy.tier : 'private');
    meta.successCount += 1;
    meta.consecutiveFails = 0;
    meta.bannedUntil = 0;
    meta.banCause = null;

    const hasByteSample = Boolean(
      telemetry &&
      typeof telemetry === 'object' &&
      Number.isFinite(telemetry.bytes) &&
      telemetry.bytes > 0 &&
      Number.isFinite(telemetry.elapsedMs) &&
      telemetry.elapsedMs >= 0
    );
    const isProbeSample = Boolean(telemetry && typeof telemetry === 'object' && telemetry.isProbe === true);

    if (hasByteSample) {
      const bps = telemetry.bytes / Math.max(0.05, telemetry.elapsedMs / 1000);
      const prevEmaBps = this.proxyEmaBps.get(proxyKey);
      if (isProbeSample) {
        if (!Number.isFinite(prevEmaBps) || prevEmaBps <= 0 || meta._isProbeOnly) {
          this.proxyEmaBps.set(proxyKey, bps);
          meta.ewmaBps = bps;
          meta._isProbeOnly = true;
          if (bps >= TIER0_MIN_BPS) {
            this._topLaneKeys.add(proxyKey);
          } else {
            this._topLaneKeys.delete(proxyKey);
          }
        }
      } else {
        const replaceProbe = meta._isProbeOnly && telemetry.bytes >= PROBE_REAL_CHUNK_MIN_BYTES;
        const isSevereCollapse =
          !replaceProbe &&
          Number.isFinite(prevEmaBps) &&
          prevEmaBps > 0 &&
          telemetry.bytes >= PROBE_REAL_CHUNK_MIN_BYTES &&
          bps < SLOW_PROXY_MAX_BPS &&
          bps < prevEmaBps * 0.25;
        const alpha = isSevereCollapse ? EWMA_ALPHA_COLLAPSE : EWMA_ALPHA;
        const nextEmaBps = (!replaceProbe && Number.isFinite(prevEmaBps))
          ? (alpha * bps) + ((1 - alpha) * prevEmaBps)
          : bps;
        if (telemetry.bytes >= PROBE_REAL_CHUNK_MIN_BYTES || !meta._isProbeOnly) {
          meta._isProbeOnly = false;
        }
        if (bps >= TIER1_MIN_BPS) {
          this._consecutiveTrickles.delete(proxyKey);
          const recentFails = this._recentFailureTimestamps.get(proxyKey);
          if (recentFails && recentFails.length > 0) {
            recentFails.shift();
            if (recentFails.length === 0) {
              this._recentFailureTimestamps.delete(proxyKey);
            }
          }
        }
        this.proxyEmaBps.set(proxyKey, nextEmaBps);
        meta.ewmaBps = nextEmaBps;
        if (nextEmaBps >= TIER0_MIN_BPS) {
          this._topLaneKeys.add(proxyKey);
        } else {
          this._topLaneKeys.delete(proxyKey);
        }
      }
    } else if (!Number.isFinite(this.proxyEmaBps.get(proxyKey)) || (this.proxyEmaBps.get(proxyKey) || 0) <= 0) {
      meta._isProbeOnly = true;
    }

    if (telemetry && typeof telemetry === 'object' && Number.isFinite(telemetry.ttfbMs) && telemetry.ttfbMs >= 0) {
      meta.ewmaTtfbMs = meta.ewmaTtfbMs > 0
        ? (EWMA_ALPHA * telemetry.ttfbMs) + ((1 - EWMA_ALPHA) * meta.ewmaTtfbMs)
        : telemetry.ttfbMs;
    }

    this._syncHealthyStatsForKey(proxyKey);
    this._notifyHealthyWaiters();
  }

  recordAuthFailure(proxyKey, status = 407) {
    if (!proxyKey) {
      return;
    }
    const statusCode = status === 403 ? 403 : 407;
    this._authFailedKeys.add(proxyKey);
    this._consecutiveAuthFailures += 1;
    this.authWarning = true;

    const effectiveThreshold = this.proxies.size > 0
      ? Math.min(this.authFastFailThreshold, this.proxies.size)
      : this.authFastFailThreshold;
    if (
      this._totalSuccesses === 0 &&
      (this._consecutiveAuthFailures >= this.authFastFailThreshold ||
        this._authFailedKeys.size >= effectiveThreshold)
    ) {
      this.authErrorDetected = true;
    }

    this.healthyPool.delete(proxyKey);
    this._topLaneKeys.delete(proxyKey);
    this.proxyEmaBps.delete(proxyKey);
    this.consecutiveFailures.delete(proxyKey);
    this._consecutiveTrickles.delete(proxyKey);
    this._recentFailureTimestamps.delete(proxyKey);
    const meta = this.proxyMeta.get(proxyKey);
    if (meta) {
      meta.ewmaBps = 0;
      meta._isProbeOnly = false;
      meta.consecutiveFails += 1;
    }
    this._setBlocked(proxyKey, {
      until: Date.now() + this.blockDurationMs,
      reason: `http_${statusCode}`,
      banCause: `auth_${statusCode}`,
    });
    this._invalidateStatsCache();
    this._evictAgent(proxyKey);
    if (this.authErrorDetected) {
      this._notifyHealthyWaiters();
    }
  }

  isAuthErrorDetected() {
    return this.authErrorDetected;
  }

  blockProxy(proxyKey, reason = 'blocked', customDurationMs = null) {
    if (!proxyKey) {
      return;
    }
    const authStatus = extractAuthFailureStatus(reason);
    if (authStatus !== null) {
      this.recordAuthFailure(proxyKey, authStatus);
      return;
    }
    const is509 = isReason509(reason);
    const durationMs = Number.isFinite(customDurationMs) && customDurationMs > 0
      ? customDurationMs
      : is509
        ? this.ban509DurationMs
        : this.blockDurationMs;
    const banCause = is509 ? '509' : String(reason || 'blocked');

    this.healthyPool.delete(proxyKey);
    this._topLaneKeys.delete(proxyKey);
    this.proxyEmaBps.delete(proxyKey);
    this.consecutiveFailures.delete(proxyKey);
    this._consecutiveTrickles.delete(proxyKey);
    this._recentFailureTimestamps.delete(proxyKey);
    const meta = this.proxyMeta.get(proxyKey);
    if (meta) {
      meta.ewmaBps = 0;
      meta._isProbeOnly = false;
      meta.consecutiveFails += 1;
    }
    this._setBlocked(proxyKey, {
      until: Date.now() + durationMs,
      reason: String(reason || 'blocked'),
      banCause,
    });
    this._evictAgent(proxyKey);
    if (this.usePublicProxyFallback && this.hasPrivateConfig && this.getAvailablePrivateCount() < this.minPrivateReserve) {
      this._maybeTriggerPublicFallback();
    }
    this._maybeResumePrewarm();
  }

  record429(proxyKey, durationMs = this.soft429CooldownMs) {
    if (!proxyKey || this._isBlocked(proxyKey)) {
      return;
    }
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : this.soft429CooldownMs;
    const lockUntil = Date.now() + LOCK_SINGLE_CONN_429_MS;
    this._singleConnLockedUntil.set(proxyKey, lockUntil);
    if (lockUntil < this._nextSingleConnExpiryAt) {
      this._nextSingleConnExpiryAt = lockUntil;
    }
    if ((this.inFlightCounts.get(proxyKey) || 0) <= 1) {
      const directAgent = this.agentCache.get(proxyKey);
      let hasMultiConnPool = Boolean(directAgent && Number.isFinite(directAgent._mhuConnections) && directAgent._mhuConnections > 1);
      if (!hasMultiConnPool) {
        const indexedKeys = this._poolIndex.get(proxyKey);
        if (indexedKeys) {
          for (const cacheKey of indexedKeys) {
            const agent = this.agentCache.get(cacheKey);
            if (agent && Number.isFinite(agent._mhuConnections) && agent._mhuConnections > 1) {
              hasMultiConnPool = true;
              break;
            }
          }
        }
      }
      if (hasMultiConnPool) {
        this._evictAgent(proxyKey);
      }
    }
    const count429 = (this._consecutive429s.get(proxyKey) || 0) + 1;
    this._consecutive429s.set(proxyKey, count429);
    this._setSoftExcluded(proxyKey, Date.now() + ms);
  }

  softExclude(proxyKey, durationMs = this.softCooldownMs, options = null) {
    if (!proxyKey || this._isBlocked(proxyKey)) {
      return;
    }
    const reason = options && typeof options === 'object' ? String(options.reason || '') : '';
    if (reason === '429' || reason === 'http_429') {
      const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : this.soft429CooldownMs;
      this.record429(proxyKey, ms);
      return;
    }
    if ((this.inFlightCounts.get(proxyKey) || 0) <= 1) {
      this._evictAgent(proxyKey);
    }
    const meta = this.proxyMeta.get(proxyKey);
    const now = Date.now();
    const baseMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : this.softCooldownMs;
    let effectiveMs = baseMs;
    let emaDegradeFactor = 0.5;

    if (reason === 'trickle') {
      const trickleCount = (this._consecutiveTrickles.get(proxyKey) || 0) + 1;
      this._consecutiveTrickles.set(proxyKey, trickleCount);
      if (trickleCount >= 2) {
        emaDegradeFactor = 0.35;
      }
      if (baseMs >= 1000) {
        effectiveMs = Math.min(MAX_TRICKLE_COOLDOWN_MS, baseMs * Math.min(8, 2 ** (trickleCount - 1)));
      }
    } else {
      const failures = (this.consecutiveFailures.get(proxyKey) || 0) + 1;
      this.consecutiveFailures.set(proxyKey, failures);
      if (meta) {
        meta.consecutiveFails = failures;
      }
      if (failures >= 2) {
        this.blockProxy(proxyKey, 'consecutive_failures');
        return;
      }
      let recentFails = this._recentFailureTimestamps.get(proxyKey);
      if (!recentFails) {
        recentFails = [];
        this._recentFailureTimestamps.set(proxyKey, recentFails);
      }
      const flapCutoff = now - FLAP_FAILURE_WINDOW_MS;
      while (recentFails.length > 0 && recentFails[0] < flapCutoff) {
        recentFails.shift();
      }
      recentFails.push(now);
      if (recentFails.length >= FLAP_FAILURE_BLOCK_THRESHOLD) {
        this.blockProxy(proxyKey, 'flapping_failures');
        return;
      }
      if (recentFails.length >= 2 && baseMs >= 1000) {
        effectiveMs = Math.min(60000, baseMs * 2);
      }
    }
    const prevEmaBps = this.proxyEmaBps.get(proxyKey);
    if (Number.isFinite(prevEmaBps) && prevEmaBps > 0) {
      const degraded = prevEmaBps * emaDegradeFactor;
      this.proxyEmaBps.set(proxyKey, degraded);
      if (meta) {
        meta.ewmaBps = degraded;
      }
      if (degraded < TIER0_MIN_BPS) {
        this._topLaneKeys.delete(proxyKey);
      }
    }
    this._setSoftExcluded(proxyKey, now + effectiveMs);
    this._maybeResumePrewarm();
  }

  async prewarm(gUrlOrOpts, _signal, rawOpts = {}) {
    const opts = (gUrlOrOpts && typeof gUrlOrOpts === 'object' && !Array.isArray(gUrlOrOpts))
      ? { ...gUrlOrOpts, ...(rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) }
      : (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
    const {
      targetHealthy = this.prewarmTargetHealthy,
      maxCandidates,
      probeConcurrency = DEFAULT_PROBE_CONCURRENCY,
      probeTimeoutMs,
      totalBytes,
      maxPerUrl,
    } = opts;

    const rawUrlList = [];
    if (Array.isArray(opts.probeUrls)) {
      for (const u of opts.probeUrls) {
        if (typeof u === 'string' && u.trim()) {
          rawUrlList.push(u.trim());
        }
      }
    }
    if (Array.isArray(gUrlOrOpts)) {
      for (const u of gUrlOrOpts) {
        if (typeof u === 'string' && u.trim()) {
          rawUrlList.push(u.trim());
        }
      }
    } else if (typeof gUrlOrOpts === 'string' && gUrlOrOpts.trim()) {
      rawUrlList.push(gUrlOrOpts.trim());
    } else if (typeof opts.gUrl === 'string' && opts.gUrl.trim()) {
      rawUrlList.push(opts.gUrl.trim());
    }

    const uniqueBaseUrls = Array.from(new Set(rawUrlList));
    if (uniqueBaseUrls.length === 0) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), skipped: true };
    }
    const explicitOptSignal = opts.signal || null;
    if (
      this._closed ||
      this._retired ||
      this.authErrorDetected ||
      (_signal && _signal.aborted) ||
      (explicitOptSignal && explicitOptSignal.aborted)
    ) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), aborted: true };
    }

    const requestedMaxPerUrl = Number.isFinite(Number(maxPerUrl)) && Number(maxPerUrl) >= 1
      ? Math.floor(Number(maxPerUrl))
      : DEFAULT_PREWARM_MAX_PER_URL;
    const effectiveMaxPerUrl = Math.min(HARD_MAX_PREWARM_PER_URL, Math.max(1, requestedMaxPerUrl));
    const requestedConcurrency = Number.isFinite(Number(probeConcurrency)) && Number(probeConcurrency) >= 1
      ? Math.floor(Number(probeConcurrency))
      : DEFAULT_PROBE_CONCURRENCY;
    const liveCap = this._activeInFlightTotal > 0 ? LIVE_PREWARM_CONCURRENCY_CAP : requestedConcurrency;
    const effectiveConcurrency = Math.min(requestedConcurrency, liveCap, uniqueBaseUrls.length * effectiveMaxPerUrl);

    this._lastPrewarmUrl = uniqueBaseUrls[0];
    this._lastPrewarmProbeUrls = uniqueBaseUrls.slice();
    this._lastPrewarmMaxPerUrl = effectiveMaxPerUrl;
    this._lastPrewarmProbeConcurrency = effectiveConcurrency;
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      this._lastPrewarmTotalBytes = totalBytes;
    }
    if (this.prewarmPromise) {
      return this.prewarmPromise;
    }

    const now = Date.now();
    this.purgeExpired(now);
    const initialHealthy = this.getActiveHealthyCount(now);
    if (initialHealthy >= targetHealthy) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: initialHealthy, skipped: true };
    }
    if (this.lastEmptyPassAt > 0 && now - this.lastEmptyPassAt < this.prewarmCooldownMs) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: initialHealthy, skipped: true };
    }

    const effectiveConnectTimeoutMs = Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
      ? probeTimeoutMs
      : Math.min(DEFAULT_CONNECT_TIMEOUT_MS, this.connectTimeoutMs > 0 ? this.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS);
    const effectiveIdleTimeoutMs = Math.max(effectiveConnectTimeoutMs, Math.min(this.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS));
    const effectiveTotalTimeoutMs = Math.min(this.totalTimeoutMs, Math.max(10000, effectiveConnectTimeoutMs * 4));
    const probeEnd = Number.isFinite(totalBytes) && totalBytes >= 1
      ? Math.min(DEFAULT_PROBE_BYTES - 1, Math.floor(totalBytes) - 1)
      : DEFAULT_PROBE_BYTES - 1;
    const expectedProbeBytes = probeEnd + 1;
    const probeUrlList = uniqueBaseUrls.map((u) => `${u.replace(/\/+$/, '')}/0-${probeEnd}`);
    const inFlightPerUrl = new Array(probeUrlList.length).fill(0);
    let urlCursor = 0;

    const acquireProbeUrlSlot = () => {
      const len = probeUrlList.length;
      for (let offset = 0; offset < len; offset += 1) {
        const idx = (urlCursor + offset) % len;
        if (inFlightPerUrl[idx] < effectiveMaxPerUrl) {
          inFlightPerUrl[idx] += 1;
          urlCursor = (idx + 1) % len;
          return { idx, url: probeUrlList[idx] };
        }
      }
      return null;
    };

    const prewarmCtl = new AbortController();
    safeSetUnlimitedListeners(prewarmCtl.signal);
    this._activePrewarmControllers.add(prewarmCtl);
    const onOptSignalAbort = () => {
      prewarmCtl.abort((explicitOptSignal && explicitOptSignal.reason) || createAbortError('Prewarm aborted'));
    };
    if (explicitOptSignal) {
      if (explicitOptSignal.aborted) {
        onOptSignalAbort();
      } else {
        explicitOptSignal.addEventListener('abort', onOptSignalAbort, { once: true });
      }
    }

    const run = (async () => {
      if (this.proxies.size === 0 && (this.privateListUrls.length > 0 || this.usePublicProxyFallback)) {
        await this.ensureLoaded(prewarmCtl.signal);
      }
      if (prewarmCtl.signal.aborted || this._closed) {
        return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), aborted: true };
      }

      const order = this._ensurePrewarmOrder();
      const totalOrderLen = order.length;
      if (totalOrderLen === 0) {
        this.lastPrewarmAt = Date.now();
        this.lastEmptyPassAt = Date.now();
        return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), skipped: false };
      }

      const scanLimit = Number.isFinite(maxCandidates) && maxCandidates > 0
        ? Math.min(Math.floor(maxCandidates), totalOrderLen)
        : totalOrderLen;

      let scanned = 0;
      let probed = 0;
      let promoted = 0;
      let blocked = 0;

      const workerCount = Math.min(Math.max(1, effectiveConcurrency), scanLimit);
      const workers = [];
      for (let i = 0; i < workerCount; i += 1) {
        workers.push((async () => {
          while (
            !prewarmCtl.signal.aborted &&
            !this._closed &&
            !this.authErrorDetected &&
            this.getActiveHealthyCount() < targetHealthy &&
            scanned < scanLimit
          ) {
            const idx = this.prewarmCursor % order.length;
            this.prewarmCursor = (idx + 1) % order.length;
            scanned += 1;
            const key = order[idx];
            const proxy = this.proxies.get(key);
            if (!proxy) {
              continue;
            }
            if (
              this.healthyPool.has(key) ||
              this._isBlocked(key) ||
              this._isSoftExcluded(key) ||
              (this.inFlightCounts.get(key) || 0) > 0
            ) {
              continue;
            }
            const urlSlot = acquireProbeUrlSlot();
            if (!urlSlot) {
              break;
            }
            const prevInFlight = this.inFlightCounts.get(key) || 0;
            this.inFlightCounts.set(key, prevInFlight + 1);
            this._activeInFlightTotal += 1;
            const probeMeta = this.proxyMeta.get(key);
            if (probeMeta) {
              probeMeta.inFlight = prevInFlight + 1;
            }
            this._invalidateStatsCache();
            probed += 1;
            const reqStartMs = Date.now();
            try {
              const res = await fetchChunkViaProxy(urlSlot.url, proxy, {
                reader: this.transferReader,
                signal: prewarmCtl.signal,
                connectTimeoutMs: effectiveConnectTimeoutMs,
                idleTimeoutMs: effectiveIdleTimeoutMs,
                totalTimeoutMs: effectiveTotalTimeoutMs,
                expectedLength: expectedProbeBytes,
                maxInFlightPerProxy: this.maxInFlightPerProxy,
                poolConnections: this.maxInFlightPerProxy === 1 ? 1 : Math.max(2, this.maxInFlightPerProxy),
                agentCache: this._closed ? null : this.agentCache,
                poolIndex: this._closed ? null : this._poolIndex,
                isClosed: () => this._closed,
                forceConnectProxies: this._forceConnectProxies,
                connectPacer: this._connectPacer,
                isProbe: true,
                requestTls: this.requestTls,
              });
              if (prewarmCtl.signal.aborted || this._closed) {
                break;
              }
              const megaErr = res.headers && (res.headers['x-mega-error'] || '');
              if (res.status === 407 || res.isProxyAuthError) {
                this.recordAuthFailure(proxy.key, res.status === 403 ? 403 : 407);
                blocked += 1;
                if (this.authErrorDetected) {
                  prewarmCtl.abort(createAbortError('Proxy auth required'));
                  break;
                }
              } else if (res.status === 509 || String(megaErr) === '509') {
                this.blockProxy(proxy.key, '509');
                blocked += 1;
              } else if (res.status === 429) {
                this.record429(proxy.key);
              } else if (res.status === 403 || res.status === 404 || res.status === 410) {
                this._lastPrewarmUrl = null;
                this._lastPrewarmProbeUrls = null;
                prewarmCtl.abort(createAbortError(`Prewarm probe URL expired (HTTP ${res.status})`));
                break;
              } else if ((res.status === 200 || res.status === 206) && res.body && res.body.length === expectedProbeBytes) {
                const elapsedMs = Math.max(1, Date.now() - reqStartMs);
                this.markSuccess(proxy.key, {
                  bytes: res.body.length,
                  elapsedMs,
                  ttfbMs: res.ttfbMs,
                  isProbe: true,
                });
                promoted += 1;
              } else {
                const reason = res.status === 200 || res.status === 206 ? 'probe_short_body' : `http_${res.status}`;
                this.blockProxy(proxy.key, reason);
                blocked += 1;
              }
            } catch (err) {
              if (prewarmCtl.signal.aborted || this._closed) {
                break;
              }
              const errCode = (err && (err.code || (err.cause && err.cause.code))) || '';
              const isConnectTimeout = Boolean(err && err.code === 'ETIMEDOUT' && err.phase === 'connect');
              if (
                isConnectTimeout ||
                errCode === 'ECONNREFUSED' ||
                errCode === 'ENOTFOUND' ||
                errCode === 'EHOSTUNREACH'
              ) {
                this.blockProxy(proxy.key, isConnectTimeout ? 'connect_timeout' : errCode);
                blocked += 1;
              } else if (
                (err && (err.code === 'ETIMEDOUT' || err.name === 'AbortError')) ||
                isHttpParserError(err) ||
                isContentLengthMismatchError(err)
              ) {
                this.softExclude(proxy.key, 10000);
              } else {
                this.blockProxy(proxy.key, errCode || 'probe_error');
                blocked += 1;
              }
            } finally {
              this.releaseProxy(key);
              inFlightPerUrl[urlSlot.idx] = Math.max(0, inFlightPerUrl[urlSlot.idx] - 1);
            }
          }
        })());
      }

      await Promise.allSettled(workers);
      if (!prewarmCtl.signal.aborted && !this._closed) {
        const doneAt = Date.now();
        this.lastPrewarmAt = doneAt;
        if (promoted === 0 && scanned >= totalOrderLen) {
          this.lastEmptyPassAt = doneAt;
        } else if (promoted > 0) {
          this.lastEmptyPassAt = 0;
        }
      }
      return {
        probed,
        promoted,
        blocked,
        healthyCount: this.getActiveHealthyCount(),
        authErrorDetected: this.authErrorDetected,
        skipped: false,
      };
    })();

    this.prewarmPromise = run;
    try {
      return await run;
    } finally {
      if (explicitOptSignal) {
        explicitOptSignal.removeEventListener('abort', onOptSignalAbort);
      }
      this._activePrewarmControllers.delete(prewarmCtl);
      if (this.prewarmPromise === run) {
        this.prewarmPromise = null;
      }
    }
  }

  _resolvePoolConnectionsForProxy(proxyKey, explicitConnections) {
    if (Number.isFinite(explicitConnections) && explicitConnections >= 1) {
      return Math.floor(explicitConnections);
    }
    const maxAllowed = proxyKey ? this.getMaxInFlightForProxy(proxyKey) : this.maxInFlightPerProxy;
    if (this.maxInFlightPerProxy === 1 && maxAllowed === 1) {
      return 1;
    }
    return Math.max(4, this.maxInFlightPerProxy, maxAllowed);
  }

  async openProxyChunkStream(url, proxyEntry, options = {}) {
    const proxyKey = typeof proxyEntry === 'string'
      ? (parseProxyLine(proxyEntry) || {}).key
      : (proxyEntry && proxyEntry.key);
    const linked = this._linkCloseSignal(options.signal);
    let released = false;
    const onRelease = () => {
      if (released) {
        return;
      }
      released = true;
      linked.cleanup();
      if (proxyKey) {
        this.releaseProxy(proxyKey);
      }
    };
    const poolConnections = this._resolvePoolConnectionsForProxy(proxyKey, options.poolConnections);
    try {
      return await openProxyChunkStream(url, proxyEntry, {
        ...options,
        reader: this.transferReader,
        signal: linked.signal,
        connectTimeoutMs: options.connectTimeoutMs || options.timeoutMs || this.connectTimeoutMs,
        idleTimeoutMs: options.idleTimeoutMs || this.idleTimeoutMs,
        totalTimeoutMs: options.totalTimeoutMs || this.totalTimeoutMs,
        maxInFlightPerProxy: this.maxInFlightPerProxy,
        poolConnections,
        hasSibling: () => Boolean(proxyKey && (this.inFlightCounts.get(proxyKey) || 0) > 1),
        agentCache: this._closed ? null : this.agentCache,
        poolIndex: this._closed ? null : this._poolIndex,
        isClosed: () => this._closed,
        forceConnectProxies: this._forceConnectProxies,
        connectPacer: this._connectPacer,
        requestTls: options.requestTls || this.requestTls,
        onRelease,
      });
    } catch (err) {
      onRelease();
      throw err;
    }
  }

  async fetchChunkViaProxy(url, proxyEntry, options = {}) {
    const proxyKey = typeof proxyEntry === 'string'
      ? (parseProxyLine(proxyEntry) || {}).key
      : (proxyEntry && proxyEntry.key);
    const linked = this._linkCloseSignal(options.signal);
    const poolConnections = this._resolvePoolConnectionsForProxy(proxyKey, options.poolConnections);
    try {
      return await fetchChunkViaProxy(url, proxyEntry, {
        signal: linked.signal,
        connectTimeoutMs: options.connectTimeoutMs || options.timeoutMs || this.connectTimeoutMs,
        idleTimeoutMs: options.idleTimeoutMs || this.idleTimeoutMs,
        totalTimeoutMs: options.totalTimeoutMs || this.totalTimeoutMs,
        expectedLength: options.expectedLength,
        onChunkBytes: options.onChunkBytes,
        headers: options.headers,
        method: options.method,
        body: options.body,
        maxInFlightPerProxy: this.maxInFlightPerProxy,
        poolConnections,
        hasSibling: () => Boolean(proxyKey && (this.inFlightCounts.get(proxyKey) || 0) > 1),
        agentCache: this._closed ? null : this.agentCache,
        poolIndex: this._closed ? null : this._poolIndex,
        isClosed: () => this._closed,
        forceConnectProxies: this._forceConnectProxies,
        connectPacer: this._connectPacer,
        isProbe: Boolean(options.isProbe),
        requestTls: options.requestTls || this.requestTls,
        insecureHTTPParser: options.insecureHTTPParser,
        useLenient: options.useLenient,
      });
    } finally {
      linked.cleanup();
      if (proxyKey) {
        this.releaseProxy(proxyKey);
      }
    }
  }

  async postMegaApiViaProxy(url, body, options = {}) {
    if (options.signal && options.signal.aborted) {
      throw options.signal.reason || createAbortError();
    }
    if (this._closed) {
      throw createAbortError('Proxy manager closed');
    }
    if (this.proxies.size === 0) {
      await this.ensureLoaded(options.signal);
    }

    if (options.proxyEntry) {
      const entry = typeof options.proxyEntry === 'string'
        ? parseProxyLine(options.proxyEntry)
        : options.proxyEntry;
      const linked = this._linkCloseSignal(options.signal);
      try {
        const res = await postMegaApiViaProxy(url, body, entry, {
          signal: linked.signal,
          connectTimeoutMs: options.connectTimeoutMs || this.connectTimeoutMs,
          idleTimeoutMs: options.idleTimeoutMs || this.idleTimeoutMs,
          totalTimeoutMs: options.totalTimeoutMs || this.totalTimeoutMs,
          headers: options.headers,
          maxInFlightPerProxy: this.maxInFlightPerProxy,
          poolConnections: this.maxInFlightPerProxy === 1 ? 1 : Math.max(2, this.maxInFlightPerProxy),
          agentCache: this._closed ? null : this.agentCache,
          poolIndex: this._closed ? null : this._poolIndex,
          isClosed: () => this._closed,
          forceConnectProxies: this._forceConnectProxies,
          connectPacer: this._connectPacer,
          requestTls: options.requestTls || this.requestTls,
        });
        return { ...res, proxyKey: entry ? entry.key : null };
      } finally {
        linked.cleanup();
      }
    }

    const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts >= 1
      ? Math.floor(options.maxAttempts)
      : Math.min(16, Math.max(4, this.proxies.size));
    const excludeKeys = new Set();
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (options.signal && options.signal.aborted) {
        throw options.signal.reason || createAbortError();
      }
      if (this._closed) {
        throw createAbortError('Proxy manager closed');
      }
      if (this.authErrorDetected) {
        const err = new Error('Proxy authentication or IP whitelist required');
        err.code = 'MEGA_PROXY_AUTH_REQUIRED';
        throw err;
      }

      const proxy = this.acquireProxy(excludeKeys, { allowExplore: true });
      if (!proxy) {
        break;
      }
      excludeKeys.add(proxy.key);
      const linked = this._linkCloseSignal(options.signal);
      let proxyReleased = false;
      const releaseOnce = () => {
        if (proxyReleased) {
          return;
        }
        proxyReleased = true;
        this.releaseProxy(proxy.key);
      };
      try {
        let res;
        try {
          res = await postMegaApiViaProxy(url, body, proxy, {
            signal: linked.signal,
            connectTimeoutMs: options.connectTimeoutMs || this.connectTimeoutMs,
            idleTimeoutMs: options.idleTimeoutMs || this.idleTimeoutMs,
            totalTimeoutMs: options.totalTimeoutMs || this.totalTimeoutMs,
            headers: options.headers,
            maxInFlightPerProxy: this.maxInFlightPerProxy,
            poolConnections: this.maxInFlightPerProxy === 1 ? 1 : Math.max(2, this.maxInFlightPerProxy),
            agentCache: this._closed ? null : this.agentCache,
            poolIndex: this._closed ? null : this._poolIndex,
            isClosed: () => this._closed,
            forceConnectProxies: this._forceConnectProxies,
            connectPacer: this._connectPacer,
            requestTls: options.requestTls || this.requestTls,
          });
        } finally {
          releaseOnce();
          linked.cleanup();
        }

        const megaErr = res.headers && (res.headers['x-mega-error'] || '');
        const isMegaOverQuota = res.json === -17 ||
          (Array.isArray(res.json) && res.json.length > 0 && res.json[0] === -17);

        if (res.status === 407 || res.isProxyAuthError) {
          this.recordAuthFailure(proxy.key, res.status === 403 ? 403 : 407);
          if (this.authErrorDetected) {
            const err = new Error('Proxy authentication or IP whitelist required');
            err.code = 'MEGA_PROXY_AUTH_REQUIRED';
            throw err;
          }
          continue;
        }
        if (res.status === 509 || String(megaErr) === '509' || isMegaOverQuota) {
          this.blockProxy(proxy.key, '509');
          lastError = new Error('MEGA API quota exceeded via proxy (-17 / 509)');
          lastError.code = 'MEGA_BANDWIDTH_EXCEEDED';
          continue;
        }
        if (res.status === 429) {
          this.record429(proxy.key);
          lastError = new Error('MEGA API rate limited via proxy (429)');
          continue;
        }
        if (res.status >= 200 && res.status < 300) {
          this.markSuccess(proxy.key, {
            ttfbMs: res.ttfbMs,
          });
          return {
            status: res.status,
            headers: res.headers,
            body: res.body,
            text: res.text,
            json: res.json,
            proxyKey: proxy.key,
          };
        }
        this.softExclude(proxy.key, this.softCooldownMs);
        lastError = new Error(`MEGA API proxy request returned HTTP ${res.status}`);
      } catch (err) {
        releaseOnce();
        linked.cleanup();
        if (options.signal && options.signal.aborted) {
          throw err;
        }
        if (this._closed) {
          throw createAbortError('Proxy manager closed');
        }
        if (err && err.code === 'MEGA_PROXY_AUTH_REQUIRED') {
          throw err;
        }
        if (isHttpParserError(err) || isContentLengthMismatchError(err)) {
          this.evictPool(proxy.key);
        }
        this.softExclude(proxy.key, this.softCooldownMs);
        lastError = err;
      }
    }

    if (lastError) {
      throw lastError;
    }
    const err = new Error('No healthy proxies available for MEGA API request');
    err.code = 'MEGA_NO_HEALTHY_PROXIES';
    throw err;
  }

  async testProxies({
    sampleSize = 40,
    concurrency = 24,
    connectTimeoutMs = 3000,
    idleTimeoutMs = 4000,
    totalTimeoutMs = 8000,
    probeUrl = null,
    maxParallelSlots = 32,
    signal = null,
    onProgress = null,
  } = {}) {
    const startedAt = Date.now();
    if ((signal && signal.aborted) || this._closed) {
      return {
        ok: false,
        aborted: true,
        durationMs: 0,
        totalConfigured: this.proxies.size,
        privateCount: this._privateCount,
        publicCount: this._publicCount,
        tested: 0,
        active: 0,
        avgMbps: 0,
        estimatedBundledMbps: 0,
        effectiveSlots: 0,
        topLaneCount: 0,
        banned509: 0,
        authFailed: 0,
        failedOther: 0,
        authErrorDetected: false,
        needsWhitelist: false,
        sampleErrors: [],
      };
    }

    try {
      await this.ensureLoaded(signal);
    } catch {
      if ((signal && signal.aborted) || this._closed) {
        return {
          ok: false,
          aborted: true,
          durationMs: Math.max(0, Date.now() - startedAt),
          totalConfigured: this.proxies.size,
          privateCount: this._privateCount,
          publicCount: this._publicCount,
          tested: 0,
          active: 0,
          avgMbps: 0,
          estimatedBundledMbps: 0,
          effectiveSlots: 0,
          topLaneCount: 0,
          banned509: 0,
          authFailed: 0,
          failedOther: 0,
          authErrorDetected: false,
          needsWhitelist: false,
          sampleErrors: [],
        };
      }
    }

    const totalConfigured = this.proxies.size;
    const privateCount = this._privateCount;
    const publicCount = this._publicCount;

    const privateList = [];
    const publicList = [];
    for (const proxy of this.proxies.values()) {
      if (proxy.tier === 'public') {
        publicList.push(proxy);
      } else {
        privateList.push(proxy);
      }
    }
    shuffleInPlace(privateList);
    shuffleInPlace(publicList);

    const effectiveSampleSize = Number.isFinite(sampleSize) && sampleSize >= 1
      ? Math.floor(sampleSize)
      : 40;
    const candidates = privateList.concat(publicList).slice(0, effectiveSampleSize);
    const targetUrl = probeUrl || DEFAULT_TEST_PROBE_URL;
    let skipPoolCache = false;
    try {
      skipPoolCache = new URL(targetUrl).hostname.toLowerCase() === 'speed.cloudflare.com';
    } catch {}

    let tested = 0;
    let active = 0;
    let banned509 = 0;
    let authFailed = 0;
    let failedOther = 0;
    let topLaneCount = 0;
    let totalActiveBps = 0;
    const sampleErrors = [];
    const seenErrorCodes = new Set();

    const recordErrorSample = (label) => {
      if (sampleErrors.length < 5 && !seenErrorCodes.has(label)) {
        seenErrorCodes.add(label);
        sampleErrors.push(label);
      }
    };

    const fastFailCtl = new AbortController();
    safeSetUnlimitedListeners(fastFailCtl.signal);
    const onExternalAbort = () => {
      fastFailCtl.abort((signal && signal.reason) || createAbortError());
    };
    const onCloseAbort = () => {
      fastFailCtl.abort(this._closeController.signal.reason || createAbortError('Proxy manager closed'));
    };
    if (this._closeController.signal.aborted) {
      onCloseAbort();
    } else {
      this._closeController.signal.addEventListener('abort', onCloseAbort, { once: true });
    }
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let cursor = 0;
    const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, candidates.length));
    const workers = [];

    for (let i = 0; i < workerCount; i += 1) {
      workers.push((async () => {
        while (!fastFailCtl.signal.aborted && !this._closed && cursor < candidates.length) {
          const proxy = candidates[cursor];
          cursor += 1;
          const reqStartMs = Date.now();
          try {
            const res = await fetchChunkViaProxy(targetUrl, proxy, {
              signal: fastFailCtl.signal,
              connectTimeoutMs,
              idleTimeoutMs,
              totalTimeoutMs,
              maxInFlightPerProxy: this.maxInFlightPerProxy,
              poolConnections: this.maxInFlightPerProxy === 1 ? 1 : Math.max(2, this.maxInFlightPerProxy),
              agentCache: (skipPoolCache || this._closed) ? null : this.agentCache,
              poolIndex: (skipPoolCache || this._closed) ? null : this._poolIndex,
              isClosed: () => this._closed,
              forceConnectProxies: this._forceConnectProxies,
              connectPacer: this._connectPacer,
              isProbe: true,
              requestTls: this.requestTls,
            });
            if ((signal && signal.aborted) || this._closed) {
              break;
            }
            tested += 1;
            const megaErr = res.headers && (res.headers['x-mega-error'] || '');
            if (res.status === 407 || res.isProxyAuthError) {
              authFailed += 1;
              this.recordAuthFailure(proxy.key, res.status === 403 ? 403 : 407);
              recordErrorSample(`HTTP ${res.status}`);
              if (authFailed >= this.authFastFailThreshold && active === 0) {
                fastFailCtl.abort(createAbortError('Auth fast-fail'));
              }
            } else if (res.status === 509 || String(megaErr) === '509') {
              banned509 += 1;
              this.blockProxy(proxy.key, '509');
              recordErrorSample('HTTP 509');
            } else if (res.status === 200 || res.status === 206) {
              active += 1;
              const elapsedMs = Math.max(1, Date.now() - reqStartMs);
              const bytes = res.body ? res.body.length : 0;
              const bps = bytes > 0 ? bytes / Math.max(0.01, elapsedMs / 1000) : 0;
              totalActiveBps += bps;
              this.markSuccess(proxy.key, {
                bytes: Math.max(1, bytes),
                elapsedMs,
                ttfbMs: res.ttfbMs,
              });
              if (bps >= TIER0_MIN_BPS) {
                topLaneCount += 1;
              }
            } else if (res.status === 429) {
              failedOther += 1;
              this.record429(proxy.key);
              recordErrorSample('HTTP 429');
            } else {
              failedOther += 1;
              recordErrorSample(`HTTP ${res.status}`);
            }
          } catch (err) {
            if ((signal && signal.aborted) || this._closed) {
              break;
            }
            if (fastFailCtl.signal.aborted) {
              break;
            }
            tested += 1;
            failedOther += 1;
            const code = (err && (err.code || (err.cause && err.cause.code))) || 'ERROR';
            recordErrorSample(String(code));
          }

          if (typeof onProgress === 'function') {
            try {
              onProgress({
                tested,
                total: candidates.length,
                active,
                banned509,
                authFailed,
                failedOther,
              });
            } catch {}
          }
        }
      })());
    }

    try {
      await Promise.allSettled(workers);
    } finally {
      this._closeController.signal.removeEventListener('abort', onCloseAbort);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }

    const aborted = Boolean((signal && signal.aborted) || this._closed);
    const avgBps = active > 0 ? totalActiveBps / active : 0;
    const avgMbps = Number((avgBps / 1000000).toFixed(2));
    const slotCap = Number.isFinite(maxParallelSlots) && maxParallelSlots >= 1
      ? Math.floor(maxParallelSlots)
      : 32;
    const estimatedActivePool = tested > 0 && active > 0
      ? Math.max(active, Math.round((active / tested) * totalConfigured))
      : 0;
    const effectiveSlots = Math.min(slotCap, estimatedActivePool);
    const estimatedBundledMbps = Number((avgMbps * effectiveSlots).toFixed(1));
    const authErrorDetected = !aborted && authFailed > 0 && (
      active === 0 ||
      authFailed >= Math.min(this.authFastFailThreshold, Math.max(1, tested))
    );

    if (authErrorDetected) {
      this.authWarning = true;
      this.authErrorDetected = true;
      this._invalidateStatsCache();
      this._notifyHealthyWaiters();
    }

    return {
      ok: !aborted,
      aborted,
      durationMs: Math.max(0, Date.now() - startedAt),
      totalConfigured,
      privateCount,
      publicCount,
      tested,
      active,
      avgMbps,
      estimatedBundledMbps,
      effectiveSlots,
      topLaneCount,
      banned509,
      authFailed,
      failedOther,
      authErrorDetected,
      needsWhitelist: authErrorDetected,
      sampleErrors,
    };
  }

  getStats() {
    const now = Date.now();
    this.purgeExpired(now);
    if (
      !this._statsDirty &&
      this._statsCache &&
      now - this._statsCacheAt < STATS_CACHE_TTL_MS &&
      now < this._nextBlockExpiryAt &&
      now < this._nextSoftExpiryAt
    ) {
      return this._statsCache;
    }
    const total = this.proxies.size;
    const privateTotal = this._privateCount;
    const publicTotal = this._publicCount;
    const blocked = this._blockedCount;
    const banned509 = this._banned509Count;
    const softExcluded = this._softExcludedCount;
    const authFailed = this._authFailedKeys.size;
    const verifiedHealthy = this._verifiedHealthyCount;
    const topLaneCount = this._topLaneCount;
    const aggregateBps = this._aggregateBps;
    const healthy = Math.max(0, total - blocked - softExcluded);
    const avgBps = this._measuredHealthyCount > 0 ? aggregateBps / this._measuredHealthyCount : 0;
    const avgMbps = Number((avgBps / 1000000).toFixed(2));

    const snapshot = {
      total,
      privateTotal,
      publicTotal,
      healthy,
      verifiedHealthy,
      activeHealthy: verifiedHealthy,
      activeInFlight: this._activeInFlightTotal,
      registeredDownloadSlots: this._totalRegisteredDownloadSlots,
      topLaneCount,
      blocked,
      banned509,
      authFailed,
      authErrorDetected: this.authErrorDetected,
      authWarning: this.authWarning,
      softExcluded,
      avgMbps,
      aggregateBps: Math.round(aggregateBps),
    };
    this._statsCache = snapshot;
    this._statsCacheAt = now;
    this._statsDirty = false;
    return snapshot;
  }

  getPacerState(now = Date.now()) {
    return this._connectPacer && typeof this._connectPacer.getState === 'function'
      ? this._connectPacer.getState(now)
      : null;
  }

  async close() {
    this._closed = true;
    this._invalidateStatsCache();
    this._poolGrowthListeners.clear();
    this._stopAutoRefreshTimer();
    if (!this._closeController.signal.aborted) {
      this._closeController.abort(createAbortError('Proxy manager closed'));
    }
    this.cancelPrewarm();
    for (const waiter of Array.from(this._healthyWaiters)) {
      this._healthyWaiters.delete(waiter);
      waiter.cleanup();
      waiter.resolve(this.getActiveHealthyCount());
    }
    const destroyers = [];
    for (const agent of this.agentCache.values()) {
      destroyers.push(destroyAgentSafe(agent));
    }
    this.agentCache.clear();
    this._poolIndex.clear();
    this.inFlightCounts.clear();
    this._consecutiveTrickles.clear();
    this._recentFailureTimestamps.clear();
    this._activeInFlightTotal = 0;
    this._activeDownloadSlots.clear();
    this._totalRegisteredDownloadSlots = 0;
    this._invalidateStatsCache();
    await Promise.all(destroyers);
  }

  async destroy() {
    return this.close();
  }
}

module.exports = {
  createProxyPool,
  createGlobalConnectPacer,
  DEFAULT_PROXY_LIST_URLS,
  BAN_509_DURATION_MS,
  SOFT_429_COOLDOWN_MS,
  MegaSmartProxyManager,
  parseProxyLine,
  parseProxyConfig,
  fetchChunkViaProxy,
  openProxyChunkStream,
  postMegaApiViaProxy,
  resolvePublicIp,
  getProxySpeedTier,
  getRecommendedChunkSize,
  acquireGlobalConnectSlot,
};
