'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const { setMaxListeners } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { Worker } = require('node:worker_threads');
const { Agent, request: undiciRequest } = require('undici');
const { MEGA_API_BASE_URL, decodeMegaKey, requestMegaDownloadUrl } = require('./mega-metadata');
const { MegaSmartProxyManager } = require('./mega-smart-proxy');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isLenientHttpHost,
  markLenientHttpHost,
} = require('./http-error-utils');

const execFileAsync = promisify(execFile);

const DEFAULT_REAL_DEBRID_API_BASE = 'https://api.real-debrid.com/rest/1.0';
const REAL_DEBRID_UNRESTRICT_TIMEOUT_MS = 15000;
const REAL_DEBRID_STREAM_TIMEOUT_MS = 30000;
const DEFAULT_DIRECT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const DEFAULT_DIRECT_CONCURRENCY = 8;
const DEFAULT_PROXY_CHUNK_SIZE_BYTES = 512 * 1024;
const DEFAULT_PROXY_CONCURRENCY = 16;
const DEFAULT_PROXY_MAX_PARALLEL_SLOTS = 32;
const MIN_PROXY_PARALLEL_SLOTS = 4;
const MAX_PROXY_PARALLEL_SLOTS = 64;
const HYBRID_MAX_DIRECT_SLOTS = 6;
const MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const WRITE_COALESCE_BYTES = 4 * 1024 * 1024;
const PROXY_STREAM_WRITE_BUF_BYTES = 512 * 1024;
const STREAM_BACKPRESSURE_HIGH_WATER_BUFFERS = 4;
const STREAM_BACKPRESSURE_LOW_WATER_BUFFERS = 2;
const GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES = 320 * 1024 * 1024;
const GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES = 160 * 1024 * 1024;
const CRYPTO_ARRAY_BUFFER_POOL_MAX = 256;
const SHARED_BUFFER_POOL_IDLE_MS = 15000;
const PROXY_WORKER_SPAWN_WAVE_SIZE = 8;
const PROXY_WORKER_SPAWN_WAVE_DELAY_MS = 10;
const SPARSE_WORKER_IDLE_MS = 30000;
const SPARSE_FSUTIL_TIMEOUT_MS = 1500;
const CRYPTO_WORKER_POOL_SIZE = Math.min(6, Math.max(2, Math.floor((os.cpus().length || 4) / 2)));
const CRYPTO_WORKER_MIN_BYTES = 64 * 1024;
const CRYPTO_WORKER_IDLE_MS = 30000;
const CRYPTO_WORKER_FALLBACK_COOLDOWN_MS = 30000;
const CRYPTO_WORKER_REQUEST_TIMEOUT_MS = 30000;
const TAIL_THRESHOLD_MAX_BYTES = 64 * 1024 * 1024;
const MAX_INFLIGHT_BUFFERED_BYTES = 64 * 1024 * 1024;
const WRITE_FLUSH_INTERVAL_MS = 500;
const SPARSE_MIN_FILE_BYTES = 16 * 1024 * 1024;
const PROGRESS_MIN_INTERVAL_MS = 250;
const SPEED_WINDOW_MS = 3000;
const DEFAULT_RECHECK_509_WINDOW_MS = 3600000;
const DEFAULT_DIRECT_TIMEOUT_MS = 30000;
const HYBRID_DIRECT_TIMEOUT_MS = 12000;
const IDLE_SWEEP_INTERVAL_MS = 250;
const GLOBAL_DIRECT_SOCKET_CAP = 24;
const GLOBAL_DIRECT_SOCKET_MIN = 2;
const GLOBAL_DIRECT_AIMD_WINDOW_MS = 5000;
const GLOBAL_DIRECT_AIMD_HOLD_MS = 15000;
const GLOBAL_DIRECT_AIMD_CLEAN_STEP = 6;
const GLOBAL_DISK_WRITE_LIMIT = 20;
const DIRECT_MAX_CONSECUTIVE_RETRIES = 6;
const DIRECT_MAX_TOTAL_ATTEMPTS = 16;
const HYBRID_DIRECT_MAX_CONSECUTIVE_RETRIES = 2;
const HYBRID_DIRECT_MAX_TOTAL_ATTEMPTS = 4;
const DIRECT_RETRY_BASE_DELAY_MS = 250;
const DIRECT_RETRY_MAX_DELAY_MS = 8000;
const HYBRID_DIRECT_RETRY_MAX_DELAY_MS = 1500;
const HYBRID_DIRECT_HEDGE_STALL_MS = 3000;
const MAX_DISK_WRITE_PAUSE_MS = 20000;
const MAX_PAUSED_CHUNK_ELAPSED_MS = 30000;
const MAX_GURL_REFRESHES = 6;
const MIN_GURL_REFRESH_INTERVAL_MS = 8000;
const MAX_CONNS_PER_GURL_TOKEN = 6;
const HARD_MAX_CONNS_PER_GURL_TOKEN = 7;
const MAX_GURL_TOKEN_POOL_SIZE = 12;
const PROXY_CONNECT_TIMEOUT_MS = 2500;
const PROXY_IDLE_TIMEOUT_MS = 8000;
const PROXY_TOTAL_TIMEOUT_MS = 30000;
const PROXY_SOFT_EXCLUDE_MS = 10000;
const PROXY_429_COOLDOWN_MS = 20000;
const PROXY_COLD_START_MIN_READY = 4;
const PROXY_COLD_START_MAX_WAIT_MS = 3000;
const PROXY_TRICKLE_MIN_ELAPSED_MS = 2500;
const PROXY_TRICKLE_MIN_BPS = 256 * 1024;
const PROXY_TRICKLE_RATIO = 0.15;
const PROXY_TRICKLE_MIN_SAMPLES = 4;
const HEDGE_MIN_AGE_MS = 2500;
const HEDGE_P50_MULTIPLIER = 2.5;
const HEDGE_TAIL_MIN_AGE_MS = 400;
const HEDGE_TAIL_MIN_REMAINING_BYTES = 256 * 1024;
const HEDGE_MAX_PER_CHUNK = 2;
const MAX_CONCURRENT_BONUS_HEDGES = 4;
const TIER0_BPS_THRESHOLD = 8 * 1024 * 1024;
const TIER1_BPS_THRESHOLD = 2 * 1024 * 1024;
const SLOW_PROXY_BPS_THRESHOLD = 1024 * 1024;
const TAIL_FINAL_SLICE_BYTES = 16 * 1024 * 1024;
const CHUNK_512_KIB = 512 * 1024;
const CHUNK_1_MIB = 1024 * 1024;
const CHUNK_2_MIB = 2 * 1024 * 1024;
const CHUNK_4_MIB = 4 * 1024 * 1024;
const CHUNK_8_MIB = 8 * 1024 * 1024;
const CHUNK_16_MIB = 16 * 1024 * 1024;

const VALID_DOWNLOAD_MODES = new Set(['auto', 'proxy-swarm', 'hybrid', 'direct-only']);
const MEGA_CDN_HOST_SUFFIX = '.userstorage.mega.co.nz';

const TRANSIENT_DIRECT_ERROR_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

const TRANSIENT_DIRECT_MESSAGE_PATTERNS = [
  'econnreset',
  'und_err_socket',
  'epipe',
  'etimedout',
  'econnrefused',
  'eai_again',
  'other side closed',
  'terminated',
  'socket hang up',
  'premature close',
  'fetch failed',
  'response does not match',
  'http/1.1 protocol',
  'missing expected cr',
  'content-length header',
  'invalid header',
];

const PROXY_SOFT_ERROR_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'UND_ERR_DESTROYED',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400];
const OPEN_PART_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN']);
const OPEN_PART_RETRY_DELAYS_MS = [50, 150, 400, 800, 1500];

const PROXY_SOFT_MESSAGE_PATTERNS = [
  'econnreset',
  'und_err_socket',
  'epipe',
  'etimedout',
  'other side closed',
  'terminated',
  'socket hang up',
  'premature close',
  'response does not match',
  'http/1.1 protocol',
  'missing expected cr',
  'content-length header',
  'invalid header',
];

const noop = () => {};

let sharedDirectAgent = null;
let proxyApiReqSeq = Math.floor(Math.random() * 1000000) + 1;
let downloadSlotRegSeq = 0;

function nextProxyApiReqSeq() {
  proxyApiReqSeq += 1;
  return proxyApiReqSeq;
}

function attachStreamErrorGuard(bodyStream) {
  if (bodyStream && typeof bodyStream.on === 'function') {
    bodyStream.on('error', noop);
  }
}

function getDirectAgent() {
  if (!sharedDirectAgent) {
    sharedDirectAgent = new Agent({
      connections: 32,
      pipelining: 1,
      keepAliveTimeout: 4000,
      keepAliveMaxTimeout: 10000,
      headersTimeout: 25000,
      bodyTimeout: 30000,
      connect: {
        keepAlive: true,
        keepAliveInitialDelay: 4000,
      },
    });
  }
  return sharedDirectAgent;
}

function createDirectSocketGovernor(opts = {}) {
  const maxLimit = Math.max(1, Number(opts.maxLimit) || GLOBAL_DIRECT_SOCKET_CAP);
  const minLimit = Math.max(1, Math.min(maxLimit, Number(opts.minLimit) || GLOBAL_DIRECT_SOCKET_MIN));
  const resetWindowMs = Number.isFinite(opts.resetWindowMs) && opts.resetWindowMs > 0
    ? opts.resetWindowMs
    : GLOBAL_DIRECT_AIMD_WINDOW_MS;
  const holdMs = Number.isFinite(opts.holdMs) && opts.holdMs >= 0
    ? opts.holdMs
    : GLOBAL_DIRECT_AIMD_HOLD_MS;
  const cleanStepChunks = Math.max(1, Number(opts.cleanStepChunks) || GLOBAL_DIRECT_AIMD_CLEAN_STEP);

  let currentLimit = maxLimit;
  let inFlight = 0;
  let holdUntilMs = 0;
  let cleanChunksSinceStep = 0;
  const resetTimestamps = [];
  const waiters = [];

  const createRelease = () => {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      pump();
    };
  };

  const pump = () => {
    while (inFlight < currentLimit && waiters.length > 0) {
      const next = waiters.shift();
      if (next.done) {
        continue;
      }
      next.done = true;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      inFlight += 1;
      next.resolve(createRelease());
    }
  };

  const acquire = (signal) => {
    if (signal && signal.aborted) {
      return Promise.reject(signal.reason || createAbortError());
    }
    if (inFlight < currentLimit) {
      inFlight += 1;
      return Promise.resolve(createRelease());
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null, done: false };
      if (signal) {
        entry.onAbort = () => {
          if (entry.done) {
            return;
          }
          entry.done = true;
          const idx = waiters.indexOf(entry);
          if (idx !== -1) {
            waiters.splice(idx, 1);
          }
          reject(signal.reason || createAbortError());
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      waiters.push(entry);
    });
  };

  const recordReset = (now = Date.now()) => {
    const cutoff = now - resetWindowMs;
    while (resetTimestamps.length > 0 && resetTimestamps[0] < cutoff) {
      resetTimestamps.shift();
    }
    resetTimestamps.push(now);
    if (resetTimestamps.length >= 2) {
      currentLimit = Math.max(minLimit, currentLimit - 2);
      holdUntilMs = now + holdMs;
      cleanChunksSinceStep = 0;
      resetTimestamps.length = 0;
    }
  };

  const recordCleanChunk = (now = Date.now()) => {
    if (currentLimit >= maxLimit) {
      cleanChunksSinceStep = 0;
      return;
    }
    if (now < holdUntilMs) {
      return;
    }
    cleanChunksSinceStep += 1;
    if (cleanChunksSinceStep >= cleanStepChunks) {
      cleanChunksSinceStep = 0;
      currentLimit = Math.min(maxLimit, currentLimit + 1);
      pump();
    }
  };

  const getState = () => ({
    maxLimit,
    minLimit,
    currentLimit,
    inFlight,
    queued: waiters.length,
    holdUntilMs,
    cleanChunksSinceStep,
  });

  const reset = () => {
    currentLimit = maxLimit;
    holdUntilMs = 0;
    cleanChunksSinceStep = 0;
    resetTimestamps.length = 0;
    pump();
  };

  return {
    acquire,
    recordReset,
    recordCleanChunk,
    getState,
    reset,
  };
}

const globalDirectSocketGovernor = createDirectSocketGovernor();

function getGlobalDirectSocketGovernor() {
  return globalDirectSocketGovernor;
}

function createConcurrencyLimiter(maxConcurrent) {
  let active = 0;
  const waiters = [];
  const acquire = () => {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  };
  const release = () => {
    active = Math.max(0, active - 1);
    if (waiters.length > 0 && active < maxConcurrent) {
      active += 1;
      const next = waiters.shift();
      next();
    }
  };
  const run = async (fn) => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const getState = () => ({ active, queued: waiters.length, maxConcurrent });
  return { run, getState };
}

const globalDiskWriteLimiter = createConcurrencyLimiter(GLOBAL_DISK_WRITE_LIMIT);

function createSharedArrayBufferPool(bufferSizeBytes, maxBuffers, idleShrinkMs = SHARED_BUFFER_POOL_IDLE_MS) {
  const free = [];
  let activeCount = 0;
  let idleTimer = null;

  const shrinkStep = () => {
    idleTimer = null;
    if (activeCount > 0 || free.length === 0) {
      return;
    }
    if (free.length <= 8) {
      free.length = 0;
      return;
    }
    free.length = Math.floor(free.length / 2);
    if (free.length > 0) {
      idleTimer = setTimeout(shrinkStep, idleShrinkMs);
      if (typeof idleTimer.unref === 'function') {
        idleTimer.unref();
      }
    }
  };

  const acquire = () => {
    activeCount += 1;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (free.length > 0) {
      return free.pop();
    }
    return Buffer.allocUnsafeSlow(bufferSizeBytes).buffer;
  };

  const release = (ab) => {
    activeCount = Math.max(0, activeCount - 1);
    if (ab instanceof ArrayBuffer && ab.byteLength === bufferSizeBytes && free.length < maxBuffers) {
      free.push(ab);
    }
    if (activeCount === 0 && free.length > 0 && !idleTimer && Number.isFinite(idleShrinkMs) && idleShrinkMs > 0) {
      idleTimer = setTimeout(shrinkStep, idleShrinkMs);
      if (typeof idleTimer.unref === 'function') {
        idleTimer.unref();
      }
    }
  };

  const clear = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    free.length = 0;
  };

  return { acquire, release, clear };
}

const sharedCryptoArrayBufferPool = createSharedArrayBufferPool(
  PROXY_STREAM_WRITE_BUF_BYTES,
  CRYPTO_ARRAY_BUFFER_POOL_MAX
);

let globalStreamInFlightBytes = 0;
const globallyPausedStreamResumers = new Set();

function wakeGloballyPausedStreams() {
  if (
    globalStreamInFlightBytes >= GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES ||
    globallyPausedStreamResumers.size === 0
  ) {
    return;
  }
  for (const resumeFn of Array.from(globallyPausedStreamResumers)) {
    if (globalStreamInFlightBytes >= GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES) {
      break;
    }
    resumeFn();
  }
}

function normalizeDownloadMode(options = {}) {
  const rawMode = typeof options.downloadMode === 'string' ? options.downloadMode.trim().toLowerCase() : '';
  if (VALID_DOWNLOAD_MODES.has(rawMode)) {
    return rawMode;
  }
  const stageMode = typeof options.stageMode === 'string' ? options.stageMode.trim().toLowerCase() : '';
  if (stageMode === 'proxy-only' || stageMode === 'proxy-swarm') {
    return 'proxy-swarm';
  }
  if (stageMode === 'direct-only') {
    return 'direct-only';
  }
  if (stageMode === 'hybrid') {
    return 'hybrid';
  }
  if (options.smartProxyEnabled === false && !options.realDebridApiKey) {
    return 'direct-only';
  }
  return 'auto';
}

function resolveProxyParallelSlots(options = {}) {
  const explicitSlots = Number(options.proxyMaxParallelSlots);
  if (Number.isFinite(explicitSlots) && explicitSlots > 0) {
    return Math.min(MAX_PROXY_PARALLEL_SLOTS, Math.max(MIN_PROXY_PARALLEL_SLOTS, Math.floor(explicitSlots)));
  }
  const legacyConcurrency = Number(options.proxyConcurrency);
  if (Number.isFinite(legacyConcurrency) && legacyConcurrency > 0) {
    return Math.min(MAX_PROXY_PARALLEL_SLOTS, Math.max(1, Math.floor(legacyConcurrency)));
  }
  return DEFAULT_PROXY_MAX_PARALLEL_SLOTS;
}

function resolveCdnUrlForProxy(baseUrl, proxy) {
  if (typeof baseUrl !== 'string' || !baseUrl) {
    return baseUrl;
  }
  if (proxy && proxy.protocol === 'http' && baseUrl.startsWith('https://')) {
    const slashIdx = baseUrl.indexOf('/', 8);
    const hostPort = (slashIdx === -1 ? baseUrl.slice(8) : baseUrl.slice(8, slashIdx)).toLowerCase();
    const host = hostPort.includes(':') ? hostPort.split(':')[0] : hostPort;
    if (host.startsWith('gfs') && host.endsWith(MEGA_CDN_HOST_SUFFIX)) {
      return `http://${baseUrl.slice(8)}`;
    }
  }
  return baseUrl;
}

function createRollingMedian(maxSamples = 64) {
  const fifo = [];
  const sorted = [];
  let cachedMedian = 0;

  const binarySearch = (arr, value) => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < value) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };

  const recompute = () => {
    const len = sorted.length;
    if (len === 0) {
      cachedMedian = 0;
      return;
    }
    const mid = len >>> 1;
    cachedMedian = len % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  };

  const push = (value) => {
    if (fifo.length >= maxSamples) {
      const oldest = fifo.shift();
      const removeIdx = binarySearch(sorted, oldest);
      if (removeIdx < sorted.length && sorted[removeIdx] === oldest) {
        sorted.splice(removeIdx, 1);
      }
    }
    fifo.push(value);
    const insertIdx = binarySearch(sorted, value);
    sorted.splice(insertIdx, 0, value);
    recompute();
  };

  return {
    push,
    getMedian: () => cachedMedian,
    size: () => fifo.length,
  };
}

function unwrapErrorInfo(err) {
  const codes = [];
  const names = [];
  const messages = [];
  let status = 0;
  let proxyStatusCode = 0;
  let megaErrorCode = 0;
  let current = err;
  const seen = new Set();
  for (let depth = 0; current && typeof current === 'object' && depth < 6 && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current.code === 'string' && current.code) {
      codes.push(current.code);
    }
    if (typeof current.name === 'string' && current.name) {
      names.push(current.name);
    }
    if (typeof current.message === 'string' && current.message) {
      messages.push(current.message);
    }
    if (!status) {
      const s = Number(current.status || current.statusCode || 0);
      if (Number.isFinite(s) && s > 0) {
        status = s;
      }
    }
    if (!proxyStatusCode) {
      const ps = Number(current.proxyStatusCode || 0);
      if (Number.isFinite(ps) && ps > 0) {
        proxyStatusCode = ps;
      }
    }
    if (!megaErrorCode && typeof current.megaErrorCode === 'number' && current.megaErrorCode < 0) {
      megaErrorCode = current.megaErrorCode;
    }
    current = current.cause;
  }
  return {
    code: codes[0] || '',
    codes,
    names,
    messages,
    status,
    proxyStatusCode,
    megaErrorCode,
    combinedMessage: messages.join(' | ').toLowerCase(),
    isHttpParserError: isHttpParserError(err),
    isContentLengthMismatch: isContentLengthMismatchError(err),
  };
}

function isMegaOverQuotaApiError(err) {
  if (!err) {
    return false;
  }
  const info = unwrapErrorInfo(err);
  if (info.megaErrorCode === -17 || info.status === 509) {
    return true;
  }
  if (info.codes.includes('MEGA_EOVERQUOTA') || info.codes.includes('MEGA_BANDWIDTH_EXCEEDED')) {
    return true;
  }
  return info.combinedMessage.includes('mega_eoverquota') || info.combinedMessage.includes('(-17)');
}

function isProxyAuthErrorObject(errInfo, err) {
  if (err && err.isProxyAuthError === true) {
    return true;
  }
  if (errInfo.status === 407 || errInfo.proxyStatusCode === 407 || errInfo.proxyStatusCode === 403) {
    return true;
  }
  if (errInfo.codes.includes('PROXY_AUTH_REQUIRED') || errInfo.codes.includes('MEGA_PROXY_AUTH_REQUIRED')) {
    return true;
  }
  return (
    /\bhttp(?:\/\d\.\d)?\s+407\b/i.test(errInfo.combinedMessage) ||
    /\bstatus(?:\scode)?[:=]\s*407\b/i.test(errInfo.combinedMessage) ||
    /\bstatus(?:\scode)?\s+407\b/i.test(errInfo.combinedMessage) ||
    errInfo.combinedMessage.includes('proxy authentication') ||
    errInfo.combinedMessage.includes('proxy auth')
  );
}

function createProxyAuthError(message = 'Proxy authentication or IP whitelist required (HTTP 407/403)') {
  const err = new Error(message);
  err.code = 'MEGA_PROXY_AUTH_REQUIRED';
  err.status = 407;
  err.isMegaStageError = true;
  err.authErrorDetected = true;
  return err;
}

function isTransientDirectFailure(outcome) {
  if (!outcome) {
    return false;
  }
  if (outcome.status === 'truncated') {
    return true;
  }
  if (outcome.status === 'http-error') {
    return Number(outcome.httpStatus) >= 500 && Number(outcome.httpStatus) < 600;
  }
  if (outcome.status === 'error' && outcome.error) {
    const info = unwrapErrorInfo(outcome.error);
    if (info.isHttpParserError || info.isContentLengthMismatch) {
      return true;
    }
    if (info.status >= 500 && info.status < 600) {
      return true;
    }
    if (info.codes.some((c) => TRANSIENT_DIRECT_ERROR_CODES.has(c))) {
      return true;
    }
    if (TRANSIENT_DIRECT_MESSAGE_PATTERNS.some((p) => info.combinedMessage.includes(p))) {
      return true;
    }
  }
  return false;
}

function computeDirectRetryDelayMs(failureNumber, options = {}) {
  const baseMs = Number.isFinite(options.directRetryBaseDelayMs) && options.directRetryBaseDelayMs >= 0
    ? options.directRetryBaseDelayMs
    : DIRECT_RETRY_BASE_DELAY_MS;
  const maxMs = Number.isFinite(options.directRetryMaxDelayMs) && options.directRetryMaxDelayMs >= 0
    ? options.directRetryMaxDelayMs
    : DIRECT_RETRY_MAX_DELAY_MS;
  const n = Math.max(1, Math.floor(Number(failureNumber) || 1));
  const expDelay = Math.min(maxMs, baseMs * (2 ** (n - 1)));
  if (expDelay <= 0) {
    return 0;
  }
  const jitterFactor = 0.75 + (Math.random() * 0.5);
  return Math.max(1, Math.round(expDelay * jitterFactor));
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) {
    if (signal && signal.aborted) {
      return Promise.reject(signal.reason || createAbortError());
    }
    return Promise.resolve();
  }
  if (signal && signal.aborted) {
    return Promise.reject(signal.reason || createAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || createAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function evictProxyAgent(proxyManager, proxyKey) {
  if (!proxyManager || !proxyKey) {
    return;
  }
  if (typeof proxyManager.evictPool === 'function') {
    proxyManager.evictPool(proxyKey);
    return;
  }
  if (typeof proxyManager.evictAgent === 'function') {
    proxyManager.evictAgent(proxyKey);
    return;
  }
  if (proxyManager.agentCache && typeof proxyManager.agentCache.get === 'function') {
    const cached = proxyManager.agentCache.get(proxyKey);
    if (cached) {
      proxyManager.agentCache.delete(proxyKey);
      if (typeof cached.destroy === 'function') {
        Promise.resolve(cached.destroy()).catch(() => {});
      } else if (typeof cached.close === 'function') {
        Promise.resolve(cached.close()).catch(() => {});
      }
    }
  }
}

async function closeDirectAgent() {
  if (!sharedDirectAgent) {
    return;
  }
  const agent = sharedDirectAgent;
  sharedDirectAgent = null;
  await agent.close().catch(() => {});
}

function align16Floor(value) {
  return Math.max(16, Math.floor(value / 16) * 16);
}

function align16Ceil(value) {
  return Math.max(16, Math.ceil(value / 16) * 16);
}

function computeDirectChunkSize(totalBytes, directConcurrency, baseDirectChunkSize) {
  const safeBase = align16Floor(baseDirectChunkSize);
  if (
    safeBase >= MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES &&
    totalBytes > MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES &&
    totalBytes < directConcurrency * safeBase
  ) {
    const shrunk = Math.max(
      MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES,
      align16Ceil(Math.ceil(totalBytes / directConcurrency))
    );
    return Math.min(safeBase, shrunk);
  }
  return safeBase;
}

function createAbortError(message = 'Download aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function safeSetUnlimitedListeners(signal) {
  if (!signal || typeof setMaxListeners !== 'function') {
    return;
  }
  try {
    setMaxListeners(0, signal);
  } catch {}
}

function normalizeKey16(fileKey16) {
  if (Buffer.isBuffer(fileKey16)) {
    if (fileKey16.length === 16) {
      return fileKey16;
    }
    if (fileKey16.length === 32) {
      return decodeMegaKey(fileKey16).fileKey16;
    }
    throw new Error(`Invalid fileKey16 buffer length: ${fileKey16.length}`);
  }
  if (typeof fileKey16 === 'string') {
    if (/^[0-9a-f]{32}$/i.test(fileKey16)) {
      return Buffer.from(fileKey16, 'hex');
    }
    return decodeMegaKey(fileKey16).fileKey16;
  }
  throw new Error('Invalid fileKey16');
}

function normalizeNonce8(nonce8) {
  if (Buffer.isBuffer(nonce8)) {
    if (nonce8.length === 8) {
      return nonce8;
    }
    throw new Error(`Invalid nonce8 buffer length: ${nonce8.length}`);
  }
  if (typeof nonce8 === 'string' && /^[0-9a-f]{16}$/i.test(nonce8)) {
    return Buffer.from(nonce8, 'hex');
  }
  throw new Error('Invalid nonce8');
}

function ivForOffset(nonce8, byteOffset = 0) {
  let offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));
  if (offsetBig < 0n) {
    offsetBig = 0n;
  }
  const blockIndex = offsetBig / 16n;
  const iv = Buffer.alloc(16);
  nonce8.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(blockIndex, 8);
  return iv;
}

function createDecipherAtOffset(fileKey16, nonce8, byteOffset = 0) {
  let offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));
  if (offsetBig < 0n) {
    offsetBig = 0n;
  }
  const intraBlockOffset = Number(offsetBig % 16n);
  const decipher = crypto.createDecipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, offsetBig));
  if (intraBlockOffset > 0) {
    decipher.update(Buffer.alloc(intraBlockOffset));
  }
  return decipher;
}

function decryptMegaChunk(cipherBuf, fileKey16, nonce8, byteOffset = 0) {
  const key16 = normalizeKey16(fileKey16);
  const nonce = normalizeNonce8(nonce8);
  const input = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf);
  if (input.length === 0) {
    return Buffer.alloc(0);
  }
  const decipher = createDecipherAtOffset(key16, nonce, byteOffset);
  const plain = decipher.update(input);
  decipher.final();
  return plain;
}

const CRYPTO_WORKER_SCRIPT = [
  "'use strict';",
  "const { parentPort } = require('node:worker_threads');",
  "const crypto = require('node:crypto');",
  'parentPort.on("message", ({ id, ab, length, key16, nonce8, byteOffset }) => {',
  '  try {',
  '    let offsetBig = typeof byteOffset === "bigint" ? byteOffset : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));',
  '    if (offsetBig < 0n) { offsetBig = 0n; }',
  '    const blockIndex = offsetBig / 16n;',
  '    const intraBlock = Number(offsetBig % 16n);',
  '    const iv = Buffer.alloc(16);',
  '    Buffer.from(nonce8).copy(iv, 0, 0, 8);',
  '    iv.writeBigUInt64BE(blockIndex, 8);',
  '    const decipher = crypto.createDecipheriv("aes-128-ctr", Buffer.from(key16), iv);',
  '    if (intraBlock > 0) {',
  '      decipher.update(Buffer.alloc(intraBlock));',
  '    }',
  '    const view = Buffer.from(ab, 0, length);',
  '    const plain = decipher.update(view);',
  '    decipher.final();',
  '    plain.copy(view, 0, 0, length);',
  '    parentPort.postMessage({ id, ok: true, ab, length }, [ab]);',
  '  } catch (err) {',
  '    const msg = err && err.message ? err.message : "Crypto worker decrypt failed";',
  '    parentPort.postMessage({ id, ok: false, error: msg, ab }, ab && ab.byteLength ? [ab] : []);',
  '  }',
  '});',
].join('\n');

const cryptoWorkerSlots = new Array(CRYPTO_WORKER_POOL_SIZE).fill(null);
let cryptoWorkerReqSeq = 0;
let cryptoWorkerIdleTimer = null;
let cryptoWorkerRoundRobin = 0;
let cryptoWorkerSpawnBlockedUntil = 0;

function decryptSyncIntoArrayBuffer(ab, length, key16, nonce8, byteOffset = 0) {
  if (length <= 0) {
    return ab;
  }
  const view = Buffer.from(ab, 0, length);
  const decipher = createDecipherAtOffset(key16, nonce8, byteOffset);
  const plain = decipher.update(view);
  decipher.final();
  plain.copy(view, 0, 0, length);
  return ab;
}

function getCryptoPoolPendingTotal() {
  let total = 0;
  for (let i = 0; i < cryptoWorkerSlots.length; i += 1) {
    const slot = cryptoWorkerSlots[i];
    if (slot) {
      total += slot.pending.size;
    }
  }
  return total;
}

function teardownCryptoWorkerSlot(slotIndex, reasonErr) {
  const slot = cryptoWorkerSlots[slotIndex];
  if (!slot) {
    return;
  }
  cryptoWorkerSlots[slotIndex] = null;
  const err = reasonErr || new Error('Crypto worker exited');
  for (const entry of slot.pending.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.reject(err);
  }
  slot.pending.clear();
  slot.worker.terminate().catch(() => {});
}

function teardownCryptoWorkerPool() {
  if (cryptoWorkerIdleTimer) {
    clearTimeout(cryptoWorkerIdleTimer);
    cryptoWorkerIdleTimer = null;
  }
  for (let i = 0; i < cryptoWorkerSlots.length; i += 1) {
    if (cryptoWorkerSlots[i]) {
      teardownCryptoWorkerSlot(i);
    }
  }
}

function scheduleCryptoPoolIdleCheck() {
  if (cryptoWorkerIdleTimer) {
    clearTimeout(cryptoWorkerIdleTimer);
    cryptoWorkerIdleTimer = null;
  }
  if (getCryptoPoolPendingTotal() > 0) {
    return;
  }
  let anyActive = false;
  for (let i = 0; i < cryptoWorkerSlots.length; i += 1) {
    const slot = cryptoWorkerSlots[i];
    if (slot) {
      anyActive = true;
      if (typeof slot.worker.unref === 'function') {
        slot.worker.unref();
      }
    }
  }
  if (!anyActive) {
    return;
  }
  cryptoWorkerIdleTimer = setTimeout(() => {
    cryptoWorkerIdleTimer = null;
    if (getCryptoPoolPendingTotal() === 0) {
      teardownCryptoWorkerPool();
    }
  }, CRYPTO_WORKER_IDLE_MS);
  if (typeof cryptoWorkerIdleTimer.unref === 'function') {
    cryptoWorkerIdleTimer.unref();
  }
}

function spawnCryptoWorkerSlot(slotIndex) {
  if (Date.now() < cryptoWorkerSpawnBlockedUntil) {
    return null;
  }
  try {
    const worker = new Worker(CRYPTO_WORKER_SCRIPT, { eval: true });
    if (typeof worker.unref === 'function') {
      worker.unref();
    }
    const slot = { index: slotIndex, worker, pending: new Map() };
    worker.on('message', (msg) => {
      if (!msg || typeof msg.id !== 'number') {
        return;
      }
      const entry = slot.pending.get(msg.id);
      if (entry) {
        slot.pending.delete(msg.id);
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        if (msg.ok && msg.ab instanceof ArrayBuffer) {
          entry.resolve(msg.ab);
        } else {
          const err = new Error(msg.error || 'Crypto worker decrypt failed');
          err.ab = msg.ab;
          entry.reject(err);
        }
      }
      if (slot.pending.size === 0 && typeof worker.unref === 'function') {
        worker.unref();
      }
      if (getCryptoPoolPendingTotal() === 0) {
        scheduleCryptoPoolIdleCheck();
      }
    });
    worker.on('error', (err) => {
      if (cryptoWorkerSlots[slotIndex] === slot) {
        teardownCryptoWorkerSlot(slotIndex, err);
      }
    });
    worker.on('exit', () => {
      if (cryptoWorkerSlots[slotIndex] === slot) {
        teardownCryptoWorkerSlot(slotIndex, new Error('Crypto worker exited unexpectedly'));
      }
    });
    cryptoWorkerSlots[slotIndex] = slot;
    return slot;
  } catch {
    cryptoWorkerSpawnBlockedUntil = Date.now() + CRYPTO_WORKER_FALLBACK_COOLDOWN_MS;
    return null;
  }
}

function acquireCryptoWorkerSlot() {
  let bestSlot = null;
  let bestLoad = Infinity;
  let emptyIndex = -1;
  for (let offset = 0; offset < CRYPTO_WORKER_POOL_SIZE; offset += 1) {
    const idx = (cryptoWorkerRoundRobin + offset) % CRYPTO_WORKER_POOL_SIZE;
    const slot = cryptoWorkerSlots[idx];
    if (!slot) {
      if (emptyIndex === -1) {
        emptyIndex = idx;
      }
      continue;
    }
    if (slot.pending.size < bestLoad) {
      bestLoad = slot.pending.size;
      bestSlot = slot;
    }
  }
  if (!bestSlot || (bestLoad > 0 && emptyIndex !== -1)) {
    const spawned = spawnCryptoWorkerSlot(emptyIndex !== -1 ? emptyIndex : 0);
    if (spawned) {
      cryptoWorkerRoundRobin = (spawned.index + 1) % CRYPTO_WORKER_POOL_SIZE;
      return spawned;
    }
  }
  if (bestSlot) {
    cryptoWorkerRoundRobin = (bestSlot.index + 1) % CRYPTO_WORKER_POOL_SIZE;
  }
  return bestSlot;
}

function decryptArrayBufferViaPool(ab, length, key16, nonce8, byteOffset = 0) {
  if (length <= 0) {
    return Promise.resolve(ab);
  }
  if (length < CRYPTO_WORKER_MIN_BYTES) {
    return Promise.resolve(decryptSyncIntoArrayBuffer(ab, length, key16, nonce8, byteOffset));
  }
  const slot = acquireCryptoWorkerSlot();
  if (!slot) {
    return Promise.resolve(decryptSyncIntoArrayBuffer(ab, length, key16, nonce8, byteOffset));
  }
  if (cryptoWorkerIdleTimer) {
    clearTimeout(cryptoWorkerIdleTimer);
    cryptoWorkerIdleTimer = null;
  }
  if (typeof slot.worker.ref === 'function') {
    slot.worker.ref();
  }
  cryptoWorkerReqSeq += 1;
  const reqId = cryptoWorkerReqSeq;
  const offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));

  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (slot.pending.has(reqId)) {
        const timeoutErr = new Error(`Crypto worker request timed out after ${CRYPTO_WORKER_REQUEST_TIMEOUT_MS}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        if (cryptoWorkerSlots[slot.index] === slot) {
          teardownCryptoWorkerSlot(slot.index, timeoutErr);
        } else {
          slot.pending.delete(reqId);
          reject(timeoutErr);
        }
      }
    }, CRYPTO_WORKER_REQUEST_TIMEOUT_MS);
    if (typeof entry.timer.unref === 'function') {
      entry.timer.unref();
    }
    slot.pending.set(reqId, entry);
    try {
      slot.worker.postMessage(
        { id: reqId, ab, length, key16, nonce8, byteOffset: offsetBig },
        [ab]
      );
    } catch (err) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      slot.pending.delete(reqId);
      if (slot.pending.size === 0 && typeof slot.worker.unref === 'function') {
        slot.worker.unref();
      }
      if (getCryptoPoolPendingTotal() === 0) {
        scheduleCryptoPoolIdleCheck();
      }
      if (ab instanceof ArrayBuffer && ab.byteLength >= length) {
        try {
          resolve(decryptSyncIntoArrayBuffer(ab, length, key16, nonce8, byteOffset));
          return;
        } catch (syncErr) {
          reject(syncErr);
          return;
        }
      }
      reject(err);
    }
  }).catch((err) => {
    if (err && err.ab instanceof ArrayBuffer && err.ab.byteLength >= length) {
      return decryptSyncIntoArrayBuffer(err.ab, length, key16, nonce8, byteOffset);
    }
    throw err;
  });
}

async function decryptMegaChunkAsync(cipherBuf, fileKey16, nonce8, byteOffset = 0) {
  const key16 = normalizeKey16(fileKey16);
  const nonce = normalizeNonce8(nonce8);
  const input = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf);
  if (input.length === 0) {
    return Buffer.alloc(0);
  }
  if (input.length < CRYPTO_WORKER_MIN_BYTES) {
    const decipher = createDecipherAtOffset(key16, nonce, byteOffset);
    const plain = decipher.update(input);
    decipher.final();
    return plain;
  }
  const ab = Buffer.allocUnsafeSlow(input.length).buffer;
  input.copy(Buffer.from(ab), 0, 0, input.length);
  try {
    const decryptedAb = await decryptArrayBufferViaPool(ab, input.length, key16, nonce, byteOffset);
    return Buffer.from(decryptedAb, 0, input.length);
  } catch {
    const decipher = createDecipherAtOffset(key16, nonce, byteOffset);
    const plain = decipher.update(input);
    decipher.final();
    return plain;
  }
}

function resolveCryptoMaterial(meta) {
  if (meta.fileKey16 && meta.nonce8) {
    return {
      fileKey16: normalizeKey16(meta.fileKey16),
      nonce8: normalizeNonce8(meta.nonce8),
    };
  }
  if (meta.fileKeyHex && meta.nonceHex) {
    return {
      fileKey16: normalizeKey16(meta.fileKeyHex),
      nonce8: normalizeNonce8(meta.nonceHex),
    };
  }
  throw new Error('Missing Mega decryption key material (fileKeyHex/nonceHex)');
}

function createLinkedController(externalSignal) {
  const controller = new AbortController();
  safeSetUnlimitedListeners(controller.signal);
  const onAbort = () => {
    controller.abort(externalSignal.reason || createAbortError());
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || createAbortError());
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup: () => {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    },
  };
}

function createByteRangeDispenser(totalBytes) {
  const ranges = totalBytes > 0 ? [{ start: 0, end: totalBytes - 1 }] : [];
  let remainingBytes = Math.max(0, totalBytes);
  let nextIndex = 0;

  const carve = (requestedBytes) => {
    if (ranges.length === 0) {
      return null;
    }
    const first = ranges[0];
    const segStart = first.start;
    const avail = first.end - segStart + 1;
    const req = Math.max(16, Math.floor(Number(requestedBytes) || 16));
    let take = avail <= req ? avail : align16Floor(req);
    if (take >= avail) {
      take = avail;
      ranges.shift();
    } else {
      first.start = segStart + take;
    }
    const segEnd = segStart + take - 1;
    remainingBytes = Math.max(0, remainingBytes - take);
    const chunk = { index: nextIndex, start: segStart, end: segEnd, size: take };
    nextIndex += 1;
    return chunk;
  };

  const pushBack = (start, end) => {
    if (start > end) {
      return;
    }
    let inserted = false;
    for (let i = 0; i < ranges.length; i += 1) {
      if (start < ranges[i].start) {
        ranges.splice(i, 0, { start, end });
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      ranges.push({ start, end });
    }
    let writeIdx = 0;
    for (let i = 1; i < ranges.length; i += 1) {
      if (ranges[writeIdx].end + 1 >= ranges[i].start) {
        if (ranges[i].end > ranges[writeIdx].end) {
          ranges[writeIdx].end = ranges[i].end;
        }
      } else {
        writeIdx += 1;
        ranges[writeIdx] = ranges[i];
      }
    }
    ranges.length = writeIdx + 1;
    let sum = 0;
    for (let i = 0; i < ranges.length; i += 1) {
      sum += (ranges[i].end - ranges[i].start + 1);
    }
    remainingBytes = sum;
  };

  return {
    carve,
    pushBack,
    isEmpty: () => ranges.length === 0,
    getRemainingBytes: () => remainingBytes,
  };
}

function createCommittedRangeGuard() {
  const ranges = [];
  let totalCommitted = 0;

  const findFirstEndingAtOrAfter = (target) => {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid].end < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };

  const getUncommittedSlices = (start, end) => {
    if (start > end) {
      return [];
    }
    const slices = [];
    let cursor = start;
    const startIdx = findFirstEndingAtOrAfter(start);
    for (let i = startIdx; i < ranges.length && cursor <= end; i += 1) {
      const r = ranges[i];
      if (r.start > end) {
        break;
      }
      if (cursor < r.start) {
        slices.push({ start: cursor, end: Math.min(end, r.start - 1) });
      }
      cursor = Math.max(cursor, r.end + 1);
    }
    if (cursor <= end) {
      slices.push({ start: cursor, end });
    }
    return slices;
  };

  const claimUncommittedSlices = (start, end) => {
    const slices = getUncommittedSlices(start, end);
    if (slices.length === 0) {
      return [];
    }
    for (let i = 0; i < slices.length; i += 1) {
      totalCommitted += (slices[i].end - slices[i].start + 1);
    }
    const mergeTarget = start > 0 ? start - 1 : 0;
    const firstIdx = findFirstEndingAtOrAfter(mergeTarget);
    let mergedStart = start;
    let mergedEnd = end;
    let lastIdx = firstIdx;
    while (lastIdx < ranges.length && ranges[lastIdx].start <= end + 1) {
      if (ranges[lastIdx].start < mergedStart) {
        mergedStart = ranges[lastIdx].start;
      }
      if (ranges[lastIdx].end > mergedEnd) {
        mergedEnd = ranges[lastIdx].end;
      }
      lastIdx += 1;
    }
    if (lastIdx === firstIdx + 1) {
      ranges[firstIdx].start = mergedStart;
      ranges[firstIdx].end = mergedEnd;
    } else if (lastIdx === firstIdx && firstIdx === ranges.length) {
      ranges.push({ start: mergedStart, end: mergedEnd });
    } else {
      ranges.splice(firstIdx, lastIdx - firstIdx, { start: mergedStart, end: mergedEnd });
    }
    return slices;
  };

  const isRangeCommitted = (start, end) => {
    if (start > end) {
      return true;
    }
    const idx = findFirstEndingAtOrAfter(start);
    if (idx >= ranges.length) {
      return false;
    }
    return ranges[idx].start <= start && ranges[idx].end >= end;
  };

  const getFirstUncommittedOffset = (start, end) => {
    if (start > end) {
      return end + 1;
    }
    let cursor = start;
    const startIdx = findFirstEndingAtOrAfter(start);
    for (let i = startIdx; i < ranges.length && cursor <= end; i += 1) {
      const r = ranges[i];
      if (r.start > cursor) {
        return cursor;
      }
      cursor = r.end + 1;
    }
    return cursor;
  };

  const releaseClaimedSlices = (slices) => {
    if (!Array.isArray(slices) || slices.length === 0) {
      return;
    }
    for (let s = 0; s < slices.length; s += 1) {
      const { start: uStart, end: uEnd } = slices[s];
      if (uStart > uEnd) {
        continue;
      }
      const nextRanges = [];
      for (let i = 0; i < ranges.length; i += 1) {
        const r = ranges[i];
        if (r.end < uStart || r.start > uEnd) {
          nextRanges.push(r);
          continue;
        }
        const overlapStart = Math.max(r.start, uStart);
        const overlapEnd = Math.min(r.end, uEnd);
        totalCommitted = Math.max(0, totalCommitted - (overlapEnd - overlapStart + 1));
        if (r.start < uStart) {
          nextRanges.push({ start: r.start, end: uStart - 1 });
        }
        if (r.end > uEnd) {
          nextRanges.push({ start: uEnd + 1, end: r.end });
        }
      }
      ranges.length = 0;
      for (let i = 0; i < nextRanges.length; i += 1) {
        ranges.push(nextRanges[i]);
      }
    }
  };

  return {
    getUncommittedSlices,
    claimUncommittedSlices,
    releaseClaimedSlices,
    isRangeCommitted,
    getFirstUncommittedOffset,
    getTotalCommitted: () => totalCommitted,
    isFullyCommitted: (expectedBytes) =>
      expectedBytes === 0 || (ranges.length === 1 && ranges[0].start === 0 && ranges[0].end === expectedBytes - 1),
  };
}

async function unlinkIfExists(filePath) {
  if (!filePath) {
    return;
  }
  try {
    await fs.promises.unlink(filePath);
  } catch {}
}

async function renameWithRetry(srcPath, dstPath) {
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await fs.promises.rename(srcPath, dstPath);
      return;
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (!RENAME_RETRY_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function writeAllAt(fileHandle, buf, offset, length, position) {
  return globalDiskWriteLimiter.run(async () => {
    try {
      let written = 0;
      while (written < length) {
        const res = await fileHandle.write(buf, offset + written, length - written, position + written);
        if (!res || res.bytesWritten <= 0) {
          const shortErr = new Error(`Short file write at offset ${position + written}`);
          shortErr.code = 'ESHORTWRITE';
          shortErr.isDiskWriteError = true;
          throw shortErr;
        }
        written += res.bytesWritten;
      }
    } catch (err) {
      if (err && typeof err === 'object') {
        err.isDiskWriteError = true;
      }
      throw err;
    }
  });
}

const SPARSE_WORKER_SCRIPT = [
  "'use strict';",
  "const { parentPort } = require('node:worker_threads');",
  "const { execFile } = require('node:child_process');",
  'parentPort.on("message", ({ id, partPath, timeoutMs }) => {',
  '  execFile("fsutil.exe", ["sparse", "setflag", partPath], { windowsHide: true, timeout: timeoutMs }, (err) => {',
  '    parentPort.postMessage({ id, ok: !err });',
  '  });',
  '});',
].join('\n');

let sparseWorker = null;
let sparseWorkerReqSeq = 0;
let sparseWorkerIdleTimer = null;
const sparseWorkerPending = new Map();

function teardownSparseWorker() {
  if (sparseWorkerIdleTimer) {
    clearTimeout(sparseWorkerIdleTimer);
    sparseWorkerIdleTimer = null;
  }
  const active = sparseWorker;
  sparseWorker = null;
  for (const resolve of sparseWorkerPending.values()) {
    resolve(false);
  }
  sparseWorkerPending.clear();
  if (active) {
    active.terminate().catch(() => {});
  }
}

function scheduleSparseWorkerIdleCheck() {
  if (sparseWorkerIdleTimer) {
    clearTimeout(sparseWorkerIdleTimer);
    sparseWorkerIdleTimer = null;
  }
  if (!sparseWorker || sparseWorkerPending.size > 0) {
    return;
  }
  if (typeof sparseWorker.unref === 'function') {
    sparseWorker.unref();
  }
  sparseWorkerIdleTimer = setTimeout(() => {
    sparseWorkerIdleTimer = null;
    if (sparseWorkerPending.size === 0) {
      teardownSparseWorker();
    }
  }, SPARSE_WORKER_IDLE_MS);
  if (typeof sparseWorkerIdleTimer.unref === 'function') {
    sparseWorkerIdleTimer.unref();
  }
}

function getSparseWorker() {
  if (sparseWorker) {
    return sparseWorker;
  }
  const worker = new Worker(SPARSE_WORKER_SCRIPT, { eval: true });
  worker.on('message', (msg) => {
    if (!msg || typeof msg.id !== 'number') {
      return;
    }
    const resolve = sparseWorkerPending.get(msg.id);
    if (resolve) {
      sparseWorkerPending.delete(msg.id);
      resolve(Boolean(msg.ok));
    }
    scheduleSparseWorkerIdleCheck();
  });
  worker.on('error', () => {
    if (sparseWorker === worker) {
      teardownSparseWorker();
    }
  });
  worker.on('exit', () => {
    if (sparseWorker === worker) {
      teardownSparseWorker();
    }
  });
  sparseWorker = worker;
  return worker;
}

async function setNtfsSparseFlag(partPath) {
  try {
    const worker = getSparseWorker();
    if (sparseWorkerIdleTimer) {
      clearTimeout(sparseWorkerIdleTimer);
      sparseWorkerIdleTimer = null;
    }
    if (typeof worker.ref === 'function') {
      worker.ref();
    }
    sparseWorkerReqSeq += 1;
    const reqId = sparseWorkerReqSeq;
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(guardTimer);
        sparseWorkerPending.delete(reqId);
        scheduleSparseWorkerIdleCheck();
        resolve(ok);
      };
      const guardTimer = setTimeout(() => finish(false), SPARSE_FSUTIL_TIMEOUT_MS + 500);
      if (typeof guardTimer.unref === 'function') {
        guardTimer.unref();
      }
      sparseWorkerPending.set(reqId, finish);
      try {
        worker.postMessage({ id: reqId, partPath, timeoutMs: SPARSE_FSUTIL_TIMEOUT_MS });
      } catch {
        finish(false);
      }
    });
  } catch {
    try {
      await execFileAsync('fsutil.exe', ['sparse', 'setflag', partPath], {
        windowsHide: true,
        timeout: SPARSE_FSUTIL_TIMEOUT_MS,
      });
      return true;
    } catch {
      return false;
    }
  }
}

async function openFileWithRetry(filePath, flags, signal = null) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fs.promises.open(filePath, flags);
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (!OPEN_PART_RETRY_CODES.has(code) || attempt >= OPEN_PART_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleepAbortable(OPEN_PART_RETRY_DELAYS_MS[attempt], signal);
    }
  }
}

async function openPartFile(partPath, totalBytes, options = {}) {
  const allowSparse = options.sparse !== false;
  const signal = options.signal || null;
  if (allowSparse && process.platform === 'win32' && totalBytes >= SPARSE_MIN_FILE_BYTES) {
    await unlinkIfExists(partPath);
    let handle;
    try {
      handle = await openFileWithRetry(partPath, 'wx+', signal);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        handle = await openFileWithRetry(partPath, 'w+', signal);
      } else {
        throw err;
      }
    }
    const sparseOk = await setNtfsSparseFlag(partPath);
    if (sparseOk) {
      try {
        await handle.truncate(totalBytes);
      } catch {}
    }
    return handle;
  }
  return openFileWithRetry(partPath, 'w', signal);
}

function getHeaderValue(headers, name) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0] ?? null;
  }
  return raw ?? null;
}

function destroyResponseBody(bodyStream) {
  if (!bodyStream) {
    return;
  }
  attachStreamErrorGuard(bodyStream);
  if (typeof bodyStream.destroy === 'function') {
    try {
      bodyStream.destroy();
    } catch {}
    return;
  }
  if (typeof bodyStream.cancel === 'function') {
    Promise.resolve(bodyStream.cancel()).catch(() => {});
  }
}

async function drainResponseBody(bodyStream) {
  if (!bodyStream) {
    return;
  }
  attachStreamErrorGuard(bodyStream);
  if (typeof bodyStream.dump === 'function') {
    await bodyStream.dump().catch(() => {});
    return;
  }
  destroyResponseBody(bodyStream);
}

async function requestDownloadUrlViaProxy(meta, proxyManager, options = {}) {
  if (!meta || !meta.nodeId) {
    throw new Error('Missing Mega file metadata nodeId');
  }
  if (!proxyManager || typeof proxyManager.postMegaApiViaProxy !== 'function') {
    throw new Error('Proxy manager does not support postMegaApiViaProxy');
  }
  const isFolderChild = meta.sourceKind === 'folder-file' || Boolean(meta.folderId);
  const payload = isFolderChild
    ? [{ a: 'g', g: 1, n: meta.nodeId }]
    : [{ a: 'g', g: 1, p: meta.nodeId }];
  const apiBaseUrl = options.apiBaseUrl || MEGA_API_BASE_URL;
  const query = new URLSearchParams({ id: String(nextProxyApiReqSeq()) });
  if (isFolderChild && meta.folderId) {
    query.set('n', meta.folderId);
  }
  const apiUrl = `${apiBaseUrl}?${query.toString()}`;
  const res = await proxyManager.postMegaApiViaProxy(apiUrl, JSON.stringify(payload), {
    signal: options.signal,
    timeoutMs: options.timeoutMs || 15000,
    headers: { 'content-type': 'application/json' },
  });
  if (!res) {
    throw new Error('Empty Mega API response via proxy');
  }
  let parsed = res.json;
  if (parsed === undefined) {
    const rawText = typeof res.text === 'string'
      ? res.text
      : Buffer.isBuffer(res.body)
        ? res.body.toString('utf8')
        : typeof res.body === 'string'
          ? res.body
          : '';
    parsed = rawText ? JSON.parse(rawText) : res;
  }
  if (typeof parsed === 'number' && parsed < 0) {
    const err = new Error(`Mega API error ${parsed} via proxy`);
    err.megaErrorCode = parsed;
    err.code = parsed === -17 ? 'MEGA_EOVERQUOTA' : `MEGA_ERROR_${parsed}`;
    throw err;
  }
  const item = Array.isArray(parsed) ? parsed[0] : parsed;
  if (typeof item === 'number' && item < 0) {
    const err = new Error(`Mega API error ${item} via proxy`);
    err.megaErrorCode = item;
    err.code = item === -17 ? 'MEGA_EOVERQUOTA' : `MEGA_ERROR_${item}`;
    throw err;
  }
  if (!item || typeof item !== 'object') {
    throw new Error('Mega API via proxy did not return a download URL');
  }
  const hasItemSize = item.s !== undefined && item.s !== null && Number.isFinite(Number(item.s));
  const resolvedSize = hasItemSize
    ? Math.max(0, Number(item.s))
    : Math.max(0, Number(meta.fileSize) || 0);
  const hasDownloadUrl = typeof item.g === 'string' && item.g.length > 0;
  if (!hasDownloadUrl && !(hasItemSize && resolvedSize === 0)) {
    throw new Error('Mega API via proxy did not return a download URL');
  }
  return {
    downloadUrl: hasDownloadUrl ? item.g : '',
    size: resolvedSize,
    fileName: meta.fileName || '',
  };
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

function drainReadableToBuffers(bodyStream) {
  if (!isEventedReadableStream(bodyStream)) {
    return (async () => {
      const chunks = [];
      for await (const part of bodyStream) {
        chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
      }
      return chunks;
    })();
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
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
      resolve(chunks);
    };
    const finishReject = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (part) => {
      if (!settled) {
        chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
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

function openLenientDirectRequest(chunkUrl, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || createAbortError());
      return;
    }
    const parsed = new URL(chunkUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let req = null;
    let resStream = null;
    const onAbort = () => {
      const abortErr = (signal && signal.reason) || createAbortError();
      if (resStream && !resStream.destroyed) {
        resStream.destroy(abortErr);
      }
      if (req && !req.destroyed) {
        req.destroy(abortErr);
      }
      if (!settled) {
        settled = true;
        reject(abortErr);
      }
    };
    const detachAbort = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req = mod.request(
      parsed,
      {
        method: 'GET',
        agent: false,
        insecureHTTPParser: true,
        headers: {
          'user-agent': 'Multi-Hoster-Upload',
          accept: '*/*',
          connection: 'close',
        },
      },
      (res) => {
        resStream = res;
        res.on('error', noop);
        res.once('close', detachAbort);
        res.once('end', detachAbort);
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers || {},
          body: res,
        });
      }
    );
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        detachAbort();
        reject(err);
      } else if (resStream && !resStream.destroyed) {
        resStream.destroy(err);
      }
    });
    req.end();
  });
}

async function fetchDirectChunkBuffered(chunkUrl, options = {}) {
  const { fetchImpl, signal, timeoutMs = DEFAULT_DIRECT_TIMEOUT_MS } = options;
  const controller = new AbortController();
  let timer = null;
  const onAbort = () => {
    controller.abort(signal.reason || createAbortError());
  };
  if (signal) {
    if (signal.aborted) {
      throw signal.reason || createAbortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error(`Direct chunk request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  try {
    if (!fetchImpl) {
      const readBufferedResponse = async (res) => {
        attachStreamErrorGuard(res.body);
        const megaErrHeader = getHeaderValue(res.headers, 'x-mega-error');
        const status = String(megaErrHeader || '') === '509' ? 509 : res.statusCode;
        if (status !== 200 && status !== 206) {
          await drainResponseBody(res.body);
          return { status, body: Buffer.alloc(0) };
        }
        const chunks = await drainReadableToBuffers(res.body);
        return { status, body: Buffer.concat(chunks) };
      };

      if (isLenientHttpHost(chunkUrl)) {
        const lenientRes = await openLenientDirectRequest(chunkUrl, controller.signal);
        return await readBufferedResponse(lenientRes);
      }

      try {
        const res = await undiciRequest(chunkUrl, {
          method: 'GET',
          dispatcher: getDirectAgent(),
          signal: controller.signal,
        });
        return await readBufferedResponse(res);
      } catch (err) {
        if (
          !(controller.signal && controller.signal.aborted) &&
          (isHttpParserError(err) || isContentLengthMismatchError(err))
        ) {
          markLenientHttpHost(chunkUrl);
          const lenientRes = await openLenientDirectRequest(chunkUrl, controller.signal);
          return await readBufferedResponse(lenientRes);
        }
        throw err;
      }
    }

    const response = await fetchImpl(chunkUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const megaErrHeader = getHeaderValue(response.headers, 'x-mega-error');
    const status = String(megaErrHeader || '') === '509' ? 509 : response.status;
    return { status, body };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function consumeEncryptedStream({
  bodyStream,
  chunk,
  fileKey16,
  nonce8,
  writeSlice,
  shouldAbortForProxy,
  shouldStopRun,
  externalSignal,
  touchActivity,
  resetIdleTimer,
  setDiskWritePaused,
  onRawBytesReceived,
}) {
  attachStreamErrorGuard(bodyStream);
  let writtenInSeg = 0;
  let receivedInSeg = 0;
  let lastFlushMs = Date.now();
  let currentAb = null;
  let currentView = null;
  let bufferedLen = 0;
  let bufferFilePos = chunk.start;
  let activeDiskWrites = 0;
  let inFlightBuffers = 0;
  let backpressurePaused = false;
  let idlePaused = false;
  let streamReading = false;
  let asyncIterBackpressureResolve = null;
  let writeChain = Promise.resolve();
  let fatalDiskErr = null;
  let pipelineErr = null;
  const markActivity = typeof touchActivity === 'function' ? touchActivity : resetIdleTimer;
  const canPauseStream = isEventedReadableStream(bodyStream) && typeof bodyStream.pause === 'function';

  const syncIdlePauseState = () => {
    const shouldPauseIdle = activeDiskWrites > 0 || backpressurePaused;
    if (shouldPauseIdle === idlePaused) {
      return;
    }
    idlePaused = shouldPauseIdle;
    if (typeof setDiskWritePaused === 'function') {
      setDiskWritePaused(idlePaused);
    }
  };

  const shouldBackpressurePause = () =>
    inFlightBuffers >= STREAM_BACKPRESSURE_HIGH_WATER_BUFFERS ||
    globalStreamInFlightBytes >= GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES;

  const canBackpressureResume = () =>
    inFlightBuffers <= STREAM_BACKPRESSURE_LOW_WATER_BUFFERS &&
    globalStreamInFlightBytes < GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES;

  const releaseAsyncIterBackpressureWaiter = () => {
    if (asyncIterBackpressureResolve) {
      const resolve = asyncIterBackpressureResolve;
      asyncIterBackpressureResolve = null;
      resolve();
    }
  };

  const tryResumeFromBackpressure = (force = false) => {
    if (!backpressurePaused) {
      globallyPausedStreamResumers.delete(tryResumeFromBackpressure);
      if (force) {
        releaseAsyncIterBackpressureWaiter();
      }
      return;
    }
    if (!force && !canBackpressureResume()) {
      return;
    }
    backpressurePaused = false;
    globallyPausedStreamResumers.delete(tryResumeFromBackpressure);
    syncIdlePauseState();
    releaseAsyncIterBackpressureWaiter();
    if (!force && streamReading && canPauseStream && !bodyStream.destroyed && !bodyStream.readableEnded) {
      bodyStream.resume();
    }
  };

  const applyBackpressureIfNeeded = () => {
    if (!streamReading || !canPauseStream || backpressurePaused) {
      return;
    }
    if (shouldBackpressurePause()) {
      backpressurePaused = true;
      globallyPausedStreamResumers.add(tryResumeFromBackpressure);
      syncIdlePauseState();
      bodyStream.pause();
    }
  };

  const waitAsyncIterBackpressure = () => {
    if (!shouldBackpressurePause()) {
      return null;
    }
    backpressurePaused = true;
    globallyPausedStreamResumers.add(tryResumeFromBackpressure);
    syncIdlePauseState();
    return new Promise((resolve) => {
      asyncIterBackpressureResolve = resolve;
    });
  };

  const ensureBuffer = () => {
    if (!currentAb) {
      currentAb = sharedCryptoArrayBufferPool.acquire();
      currentView = Buffer.from(currentAb);
    }
  };

  const releaseCurrentBuffer = () => {
    if (currentAb) {
      const ab = currentAb;
      currentAb = null;
      currentView = null;
      bufferedLen = 0;
      sharedCryptoArrayBufferPool.release(ab);
    }
  };

  const dispatchBuffer = (ab, len, filePos) => {
    if (len <= 0) {
      sharedCryptoArrayBufferPool.release(ab);
      return;
    }
    const trackedBytes = ab instanceof ArrayBuffer ? ab.byteLength : PROXY_STREAM_WRITE_BUF_BYTES;
    inFlightBuffers += 1;
    globalStreamInFlightBytes += trackedBytes;
    applyBackpressureIfNeeded();

    const decryptPromise = decryptArrayBufferViaPool(ab, len, fileKey16, nonce8, filePos);
    decryptPromise.catch(noop);
    writeChain = writeChain.then(async () => {
      let decryptedAb = null;
      try {
        try {
          decryptedAb = await decryptPromise;
        } catch (err) {
          if (!pipelineErr) {
            pipelineErr = err;
          }
          destroyResponseBody(bodyStream);
          tryResumeFromBackpressure(true);
          return;
        }
        if (fatalDiskErr || pipelineErr || (externalSignal && externalSignal.aborted) || shouldStopRun()) {
          return;
        }
        const plainBuf = Buffer.from(decryptedAb, 0, len);
        activeDiskWrites += 1;
        syncIdlePauseState();
        try {
          await writeSlice(plainBuf, 0, len, filePos);
          writtenInSeg += len;
        } catch (err) {
          if (err && err.isDiskWriteError) {
            fatalDiskErr = err;
          } else if (!pipelineErr) {
            pipelineErr = err;
          }
          destroyResponseBody(bodyStream);
          tryResumeFromBackpressure(true);
        } finally {
          activeDiskWrites = Math.max(0, activeDiskWrites - 1);
          syncIdlePauseState();
        }
      } finally {
        sharedCryptoArrayBufferPool.release(decryptedAb);
        inFlightBuffers = Math.max(0, inFlightBuffers - 1);
        globalStreamInFlightBytes = Math.max(0, globalStreamInFlightBytes - trackedBytes);
        tryResumeFromBackpressure(Boolean(fatalDiskErr || pipelineErr));
        wakeGloballyPausedStreams();
      }
    });
    lastFlushMs = Date.now();
  };

  const flushBufferedAligned = () => {
    const alignedLen = Math.floor(bufferedLen / 16) * 16;
    if (alignedLen <= 0 || !currentAb) {
      return;
    }
    const remainder = bufferedLen - alignedLen;
    const abToSend = currentAb;
    const posToSend = bufferFilePos;
    if (remainder > 0) {
      const nextAb = sharedCryptoArrayBufferPool.acquire();
      const nextView = Buffer.from(nextAb);
      currentView.copy(nextView, 0, alignedLen, alignedLen + remainder);
      currentAb = nextAb;
      currentView = nextView;
      bufferedLen = remainder;
    } else {
      currentAb = null;
      currentView = null;
      bufferedLen = 0;
    }
    bufferFilePos += alignedLen;
    dispatchBuffer(abToSend, alignedLen, posToSend);
  };

  const flushBufferedAll = () => {
    if (bufferedLen <= 0 || !currentAb) {
      return;
    }
    const abToSend = currentAb;
    const lenToSend = bufferedLen;
    const posToSend = bufferFilePos;
    currentAb = null;
    currentView = null;
    bufferedLen = 0;
    bufferFilePos += lenToSend;
    dispatchBuffer(abToSend, lenToSend, posToSend);
  };

  const appendCipherBytes = (cipherBuf) => {
    let srcOffset = 0;
    while (srcOffset < cipherBuf.length) {
      ensureBuffer();
      const space = currentView.length - bufferedLen;
      const toCopy = Math.min(space, cipherBuf.length - srcOffset);
      cipherBuf.copy(currentView, bufferedLen, srcOffset, srcOffset + toCopy);
      bufferedLen += toCopy;
      srcOffset += toCopy;
      if (bufferedLen === currentView.length) {
        flushBufferedAll();
      }
    }
    if (bufferedLen >= 16 && Date.now() - lastFlushMs >= WRITE_FLUSH_INTERVAL_MS) {
      flushBufferedAligned();
    }
  };

  let stopReason = null;
  let streamErr = null;
  let overflowReceived = 0;

  try {
    if (isEventedReadableStream(bodyStream)) {
      await new Promise((resolve) => {
        let settled = false;
        const cleanup = () => {
          bodyStream.off('data', onData);
          bodyStream.off('end', onEnd);
          bodyStream.off('error', onError);
          bodyStream.off('close', onClose);
          if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
          }
        };
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          streamReading = false;
          tryResumeFromBackpressure(true);
          cleanup();
          resolve();
        };
        const onExternalAbort = () => {
          stopReason = 'abort';
          destroyResponseBody(bodyStream);
          finish();
        };
        const onData = (rawPart) => {
          if (settled) {
            return;
          }
          if (fatalDiskErr || pipelineErr) {
            stopReason = 'pipeline-error';
            destroyResponseBody(bodyStream);
            finish();
            return;
          }
          if (externalSignal && externalSignal.aborted) {
            stopReason = 'abort';
            destroyResponseBody(bodyStream);
            finish();
            return;
          }
          if (shouldStopRun()) {
            stopReason = 'stop';
            destroyResponseBody(bodyStream);
            finish();
            return;
          }
          if (shouldAbortForProxy()) {
            stopReason = 'switch-proxy';
            destroyResponseBody(bodyStream);
            finish();
            return;
          }
          if (typeof markActivity === 'function') {
            markActivity();
          }
          const cipherBuf = Buffer.isBuffer(rawPart) ? rawPart : Buffer.from(rawPart);
          if (cipherBuf.length === 0) {
            return;
          }
          if (receivedInSeg + cipherBuf.length > chunk.size) {
            overflowReceived = receivedInSeg + cipherBuf.length;
            stopReason = 'length-mismatch';
            destroyResponseBody(bodyStream);
            finish();
            return;
          }
          receivedInSeg += cipherBuf.length;
          if (typeof onRawBytesReceived === 'function') {
            onRawBytesReceived(cipherBuf.length, receivedInSeg);
          }
          appendCipherBytes(cipherBuf);
        };
        const onEnd = () => {
          finish();
        };
        const onError = (err) => {
          if (!streamErr) {
            streamErr = err;
          }
          finish();
        };
        const onClose = () => {
          finish();
        };

        if (externalSignal) {
          if (externalSignal.aborted) {
            onExternalAbort();
            return;
          }
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        if (bodyStream.errored) {
          streamErr = bodyStream.errored;
          finish();
          return;
        }
        if (bodyStream.readableEnded || bodyStream.destroyed) {
          finish();
          return;
        }
        bodyStream.on('data', onData);
        bodyStream.once('end', onEnd);
        bodyStream.once('error', onError);
        bodyStream.once('close', onClose);
        streamReading = true;
        if (shouldBackpressurePause()) {
          applyBackpressureIfNeeded();
        } else {
          bodyStream.resume();
        }
      });
    } else {
      const onIterAbort = () => {
        stopReason = 'abort';
        destroyResponseBody(bodyStream);
        tryResumeFromBackpressure(true);
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          onIterAbort();
        } else {
          externalSignal.addEventListener('abort', onIterAbort, { once: true });
        }
      }
      try {
        if (stopReason !== 'abort') {
          for await (const rawPart of bodyStream) {
            if (fatalDiskErr || pipelineErr) {
              stopReason = 'pipeline-error';
              destroyResponseBody(bodyStream);
              break;
            }
            if (externalSignal && externalSignal.aborted) {
              stopReason = 'abort';
              destroyResponseBody(bodyStream);
              break;
            }
            if (shouldStopRun()) {
              stopReason = 'stop';
              destroyResponseBody(bodyStream);
              break;
            }
            if (shouldAbortForProxy()) {
              stopReason = 'switch-proxy';
              destroyResponseBody(bodyStream);
              break;
            }
            if (typeof markActivity === 'function') {
              markActivity();
            }
            const cipherBuf = Buffer.isBuffer(rawPart) ? rawPart : Buffer.from(rawPart);
            if (cipherBuf.length === 0) {
              continue;
            }
            if (receivedInSeg + cipherBuf.length > chunk.size) {
              overflowReceived = receivedInSeg + cipherBuf.length;
              stopReason = 'length-mismatch';
              destroyResponseBody(bodyStream);
              break;
            }
            receivedInSeg += cipherBuf.length;
            if (typeof onRawBytesReceived === 'function') {
              onRawBytesReceived(cipherBuf.length, receivedInSeg);
            }
            appendCipherBytes(cipherBuf);
            const bpWait = waitAsyncIterBackpressure();
            if (bpWait) {
              await bpWait;
            }
          }
        }
      } catch (err) {
        streamErr = err;
        destroyResponseBody(bodyStream);
      } finally {
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onIterAbort);
        }
        tryResumeFromBackpressure(true);
      }
    }

    if (stopReason === 'abort' || (externalSignal && externalSignal.aborted)) {
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      throw (externalSignal && externalSignal.reason) || createAbortError();
    }
    if (stopReason === 'stop' || shouldStopRun()) {
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'stop', writtenInSeg };
    }
    if (stopReason === 'length-mismatch') {
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return {
        status: 'length-mismatch',
        writtenInSeg,
        received: overflowReceived,
      };
    }
    if (stopReason === 'switch-proxy') {
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'switch-proxy', writtenInSeg };
    }
    if (!streamErr && !fatalDiskErr && !pipelineErr && receivedInSeg === chunk.size) {
      flushBufferedAll();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      if (externalSignal && externalSignal.aborted) {
        throw externalSignal.reason || createAbortError();
      }
      if (shouldStopRun()) {
        return { status: 'stop', writtenInSeg };
      }
      if (pipelineErr) {
        return { status: 'error', error: pipelineErr, writtenInSeg };
      }
      return { status: 'done', writtenInSeg };
    }

    if (fatalDiskErr) {
      releaseCurrentBuffer();
      await writeChain;
      throw fatalDiskErr;
    }

    const err = streamErr || pipelineErr;
    if (err) {
      if (err.isDiskWriteError) {
        releaseCurrentBuffer();
        await writeChain;
        throw err;
      }
      if (err.status === 509 || err.statusCode === 509 || err.code === 'MEGA_BANDWIDTH_EXCEEDED') {
        flushBufferedAligned();
        releaseCurrentBuffer();
        await writeChain;
        if (fatalDiskErr) {
          throw fatalDiskErr;
        }
        return { status: 'hit-509', writtenInSeg };
      }
      if (shouldAbortForProxy()) {
        flushBufferedAligned();
        releaseCurrentBuffer();
        await writeChain;
        if (fatalDiskErr) {
          throw fatalDiskErr;
        }
        return { status: 'switch-proxy', writtenInSeg };
      }
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'error', error: err, writtenInSeg };
    }

    if (shouldAbortForProxy()) {
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'switch-proxy', writtenInSeg };
    }
    flushBufferedAligned();
    releaseCurrentBuffer();
    await writeChain;
    if (fatalDiskErr) {
      throw fatalDiskErr;
    }
    return { status: 'truncated', writtenInSeg, received: receivedInSeg };
  } finally {
    streamReading = false;
    activeDiskWrites = 0;
    tryResumeFromBackpressure(true);
    syncIdlePauseState();
    releaseCurrentBuffer();
  }
}

async function unrestrictMegaViaRealDebrid(megaUrl, realDebridApiKey, options = {}) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: 'no_fetch_impl' };
  }
  if (!realDebridApiKey || !megaUrl) {
    return { ok: false, error: 'missing_credentials_or_url' };
  }
  const baseUrl = (options.realDebridApiBaseUrl || DEFAULT_REAL_DEBRID_API_BASE).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/unrestrict/link`;
  const body = new URLSearchParams({ link: megaUrl }).toString();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : REAL_DEBRID_UNRESTRICT_TIMEOUT_MS;
  const reqLinked = createLinkedController(options.signal);
  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error(`Real-Debrid unrestrict timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      reqLinked.controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${realDebridApiKey}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: reqLinked.controller.signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      if (response && response.body && !response.bodyUsed) {
        destroyResponseBody(response.body);
      }
    }

    if (!response.ok) {
      const errCode = (payload && (payload.error || payload.error_code)) || `http_${response.status}`;
      return { ok: false, status: response.status, error: String(errCode) };
    }
    if (!payload || typeof payload.download !== 'string' || !payload.download.length) {
      const errCode = (payload && payload.error) || 'missing_download_url';
      return { ok: false, status: response.status, error: String(errCode) };
    }
    return {
      ok: true,
      downloadUrl: payload.download,
      fileSize: Number(payload.filesize) || 0,
      fileName: typeof payload.filename === 'string' ? payload.filename : '',
    };
  } catch (err) {
    if (options.signal && options.signal.aborted) {
      throw err;
    }
    return { ok: false, error: err && err.message ? err.message : 'network_error' };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    reqLinked.cleanup();
  }
}

async function downloadStreamViaRealDebrid(meta, rdPartPath, options) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  const unrestrict = await unrestrictMegaViaRealDebrid(meta.rawUrl, options.realDebridApiKey, {
    fetchImpl: fetchFn,
    realDebridApiBaseUrl: options.realDebridApiBaseUrl,
    signal: options.signal,
    timeoutMs: options.unrestrictTimeoutMs,
  });
  if (!unrestrict.ok) {
    return { ok: false, error: unrestrict.error };
  }

  const streamTimeoutMs = Number.isFinite(options.streamTimeoutMs) && options.streamTimeoutMs > 0
    ? options.streamTimeoutMs
    : REAL_DEBRID_STREAM_TIMEOUT_MS;
  const reqLinked = createLinkedController(options.signal);
  let idleTimer = null;
  let activeResponseBody = null;
  const resetRdIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (Number.isFinite(streamTimeoutMs) && streamTimeoutMs > 0 && !reqLinked.controller.signal.aborted) {
      idleTimer = setTimeout(() => {
        const err = new Error(`Real-Debrid stream timed out after ${streamTimeoutMs}ms`);
        err.code = 'ETIMEDOUT';
        reqLinked.controller.abort(err);
        if (activeResponseBody) {
          destroyResponseBody(activeResponseBody);
        }
      }, streamTimeoutMs);
      if (typeof idleTimer.unref === 'function') {
        idleTimer.unref();
      }
    }
  };
  resetRdIdleTimer();

  let fileHandle = null;
  try {
    const response = await fetchFn(unrestrict.downloadUrl, {
      method: 'GET',
      signal: reqLinked.controller.signal,
    });
    activeResponseBody = response && response.body ? response.body : null;
    resetRdIdleTimer();
    if (!response.ok) {
      destroyResponseBody(response.body);
      return { ok: false, error: `rd_download_http_${response.status}` };
    }

    const expectedTotal = Number(meta.fileSize) || unrestrict.fileSize || 0;
    const startMs = Date.now();
    let downloadedBytes = 0;
    let lastEmitMs = 0;

    const emitRdProgress = (force = false) => {
      if (typeof options.onProgress !== 'function') {
        return;
      }
      const now = Date.now();
      const isComplete = expectedTotal > 0 && downloadedBytes >= expectedTotal;
      if (
        !force &&
        !isComplete &&
        lastEmitMs > 0 &&
        now - lastEmitMs < PROGRESS_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastEmitMs = now;
      const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
      const speedBytesPerSec = Math.round(downloadedBytes / elapsedSec);
      const total = expectedTotal || downloadedBytes;
      const percent = total > 0 ? Math.min(100, Math.round((downloadedBytes / total) * 100)) : 100;
      options.onProgress({
        stage: 'real-debrid',
        mode: 'real-debrid',
        downloadedBytes,
        bytesDownloaded: downloadedBytes,
        totalBytes: total,
        percent,
        speedBps: speedBytesPerSec,
        speedBytesPerSec,
        activeProxies: 0,
        activeProxySlots: 0,
        poolHealthy: 0,
        proxyPoolReady: 0,
        distinctProxiesUsed: 0,
        blockedProxies: 0,
        banned509: 0,
        directSlots: 0,
        proxySlots: 0,
        topLaneCount: 0,
        authErrorDetected: false,
      });
    };

    fileHandle = await openPartFile(rdPartPath, expectedTotal, {
      sparse: false,
      signal: reqLinked.controller.signal,
    });

    if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      const writeBuf = Buffer.allocUnsafe(
        expectedTotal > 0 ? Math.min(WRITE_COALESCE_BYTES, Math.max(65536, expectedTotal)) : WRITE_COALESCE_BYTES
      );
      let bufferedLen = 0;
      let lastRdFlushMs = Date.now();

      const flushRdBuf = async () => {
        if (bufferedLen <= 0) {
          return;
        }
        const len = bufferedLen;
        bufferedLen = 0;
        await writeAllAt(fileHandle, writeBuf, 0, len, downloadedBytes);
        downloadedBytes += len;
        lastRdFlushMs = Date.now();
        emitRdProgress(false);
      };

      for await (const rawChunk of response.body) {
        if (reqLinked.controller.signal.aborted) {
          throw reqLinked.controller.signal.reason || createAbortError();
        }
        resetRdIdleTimer();
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let srcOffset = 0;
        while (srcOffset < buf.length) {
          const space = writeBuf.length - bufferedLen;
          const toCopy = Math.min(space, buf.length - srcOffset);
          buf.copy(writeBuf, bufferedLen, srcOffset, srcOffset + toCopy);
          bufferedLen += toCopy;
          srcOffset += toCopy;
          if (bufferedLen === writeBuf.length) {
            await flushRdBuf();
          }
        }
        if (bufferedLen > 0 && Date.now() - lastRdFlushMs >= WRITE_FLUSH_INTERVAL_MS) {
          await flushRdBuf();
        }
      }
      await flushRdBuf();
      emitRdProgress(true);
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      resetRdIdleTimer();
      if (buf.length > 0) {
        await writeAllAt(fileHandle, buf, 0, buf.length, 0);
        downloadedBytes = buf.length;
      }
      emitRdProgress(true);
    }

    await fileHandle.close();
    fileHandle = null;

    if (expectedTotal > 0 && downloadedBytes !== expectedTotal) {
      await unlinkIfExists(rdPartPath);
      return { ok: false, error: `rd_size_mismatch_${downloadedBytes}_expected_${expectedTotal}` };
    }

    return { ok: true, downloadedBytes };
  } catch (err) {
    if (activeResponseBody) {
      destroyResponseBody(activeResponseBody);
    }
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    await unlinkIfExists(rdPartPath);
    if (options.signal && options.signal.aborted) {
      throw err;
    }
    return { ok: false, error: err && err.message ? err.message : 'rd_stream_error' };
  } finally {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    reqLinked.cleanup();
  }
}

async function downloadMegaFileToPath(meta, destPath, options = {}) {
  if (!meta) {
    throw new Error('Missing Mega metadata');
  }
  if (typeof destPath !== 'string' || !destPath.trim()) {
    throw new Error('Missing destination path');
  }

  const externalSignal = options.signal || null;
  if (externalSignal && externalSignal.aborted) {
    throw externalSignal.reason || createAbortError();
  }

  const customFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  const fetchFn = customFetchImpl || globalThis.fetch;
  const requestDownloadUrlFn = options.requestDownloadUrlImpl || requestMegaDownloadUrl;
  const realDebridApiKey = typeof options.realDebridApiKey === 'string' ? options.realDebridApiKey.trim() : '';
  const stageMode = options.stageMode || 'auto';
  const downloadMode = normalizeDownloadMode(options);

  const explicitChunkSize = Number.isFinite(options.chunkSizeBytes) && options.chunkSizeBytes > 0
    ? options.chunkSizeBytes
    : null;
  const explicitDirectChunkSize = Number.isFinite(options.directChunkSizeBytes) && options.directChunkSizeBytes > 0
    ? options.directChunkSizeBytes
    : null;
  const explicitProxyChunkSize = Number.isFinite(options.proxyChunkSizeBytes) && options.proxyChunkSizeBytes > 0
    ? options.proxyChunkSizeBytes
    : null;

  const baseDirectChunkSize = explicitDirectChunkSize || explicitChunkSize || DEFAULT_DIRECT_CHUNK_SIZE_BYTES;
  const configuredDirectConcurrency = Math.max(1, Number(options.directConcurrency) || DEFAULT_DIRECT_CONCURRENCY);
  const suggestedDirectConcurrency =
    Number.isFinite(Number(options.suggestedDirectConcurrency)) && Number(options.suggestedDirectConcurrency) > 0
      ? Math.max(1, Math.floor(Number(options.suggestedDirectConcurrency)))
      : null;
  const directConcurrency = suggestedDirectConcurrency
    ? Math.min(configuredDirectConcurrency, suggestedDirectConcurrency)
    : configuredDirectConcurrency;
  const hybridDirectConcurrency = Number.isFinite(Number(options.hybridDirectConcurrency)) && Number(options.hybridDirectConcurrency) > 0
    ? Math.min(directConcurrency, Math.floor(Number(options.hybridDirectConcurrency)))
    : Math.min(directConcurrency, HYBRID_MAX_DIRECT_SLOTS);
  const proxySlotsTarget = resolveProxyParallelSlots(options);
  const smartProxyEnabled = downloadMode === 'direct-only'
    ? false
    : downloadMode === 'proxy-swarm' || downloadMode === 'hybrid'
      ? true
      : options.smartProxyEnabled !== undefined
        ? Boolean(options.smartProxyEnabled)
        : true;
  const directGovernor = options.directSocketGovernor || globalDirectSocketGovernor;
  const retryDelayOpts = {
    directRetryBaseDelayMs: options.directRetryBaseDelayMs,
    directRetryMaxDelayMs: options.directRetryMaxDelayMs,
  };
  const minUrlRefreshIntervalMs =
    Number.isFinite(options.minUrlRefreshIntervalMs) && options.minUrlRefreshIntervalMs >= 0
      ? options.minUrlRefreshIntervalMs
      : MIN_GURL_REFRESH_INTERVAL_MS;
  const recheck509WindowMs = Number.isFinite(options.recheck509WindowMs)
    ? options.recheck509WindowMs
    : DEFAULT_RECHECK_509_WINDOW_MS;
  const directTimeoutMs = Number.isFinite(options.directTimeoutMs) && options.directTimeoutMs > 0
    ? options.directTimeoutMs
    : (downloadMode === 'hybrid' ? HYBRID_DIRECT_TIMEOUT_MS : DEFAULT_DIRECT_TIMEOUT_MS);
  const proxyConnectTimeoutMs = Number.isFinite(options.proxyConnectTimeoutMs) && options.proxyConnectTimeoutMs > 0
    ? options.proxyConnectTimeoutMs
    : PROXY_CONNECT_TIMEOUT_MS;
  const proxyIdleTimeoutMs = Number.isFinite(options.proxyIdleTimeoutMs) && options.proxyIdleTimeoutMs > 0
    ? options.proxyIdleTimeoutMs
    : PROXY_IDLE_TIMEOUT_MS;
  const proxyTotalTimeoutMs = Number.isFinite(options.proxyTotalTimeoutMs) && options.proxyTotalTimeoutMs > 0
    ? options.proxyTotalTimeoutMs
    : PROXY_TOTAL_TIMEOUT_MS;
  const maxDiskWritePauseMs = Number.isFinite(options.maxDiskWritePauseMs) && options.maxDiskWritePauseMs > 0
    ? options.maxDiskWritePauseMs
    : MAX_DISK_WRITE_PAUSE_MS;
  const maxPausedChunkElapsedMs = Number.isFinite(options.maxPausedChunkElapsedMs) && options.maxPausedChunkElapsedMs > 0
    ? options.maxPausedChunkElapsedMs
    : MAX_PAUSED_CHUNK_ELAPSED_MS;
  const trickleMinElapsedMs = Number.isFinite(options.trickleMinElapsedMs) && options.trickleMinElapsedMs > 0
    ? options.trickleMinElapsedMs
    : PROXY_TRICKLE_MIN_ELAPSED_MS;
  const trickleMinSamples = Number.isFinite(options.trickleMinSamples) && options.trickleMinSamples >= 1
    ? Math.floor(options.trickleMinSamples)
    : PROXY_TRICKLE_MIN_SAMPLES;
  const hedgeMinAgeMs = Number.isFinite(options.hedgeMinAgeMs) && options.hedgeMinAgeMs > 0
    ? options.hedgeMinAgeMs
    : HEDGE_MIN_AGE_MS;
  const hybridDirectHedgeStallMs = Number.isFinite(options.hybridDirectHedgeStallMs) && options.hybridDirectHedgeStallMs > 0
    ? options.hybridDirectHedgeStallMs
    : (Number.isFinite(options.hedgeMinAgeMs) && options.hedgeMinAgeMs > 0
      ? options.hedgeMinAgeMs
      : HYBRID_DIRECT_HEDGE_STALL_MS);
  const hedgeTailMinAgeMs = Number.isFinite(options.hedgeTailMinAgeMs) && options.hedgeTailMinAgeMs >= 0
    ? options.hedgeTailMinAgeMs
    : HEDGE_TAIL_MIN_AGE_MS;
  const hedgeTailMinBytes = Number.isFinite(options.hedgeTailMinBytes) && options.hedgeTailMinBytes >= 0
    ? options.hedgeTailMinBytes
    : HEDGE_TAIL_MIN_REMAINING_BYTES;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const partPath = `${destPath}.part`;
  const rdPartPath = `${destPath}.rd.part`;

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  const canUseRealDebrid = Boolean(realDebridApiKey) && meta.sourceKind === 'file' && Boolean(meta.rawUrl);
  const stagesUsed = [];
  const recordStage = (stageName) => {
    if (!stagesUsed.includes(stageName)) {
      stagesUsed.push(stageName);
    }
  };

  let rdAttempted = false;

  if (stageMode === 'real-debrid-first' && canUseRealDebrid) {
    rdAttempted = true;
    recordStage('real-debrid');
    const rdResult = await downloadStreamViaRealDebrid(meta, rdPartPath, {
      realDebridApiKey,
      realDebridApiBaseUrl: options.realDebridApiBaseUrl,
      fetchImpl: fetchFn,
      signal: externalSignal,
      onProgress,
      unrestrictTimeoutMs: options.rdUnrestrictTimeoutMs,
      streamTimeoutMs: options.rdStreamTimeoutMs,
    });
    if (rdResult.ok) {
      try {
        await renameWithRetry(rdPartPath, destPath);
      } catch (err) {
        await unlinkIfExists(rdPartPath);
        throw err;
      }
      return {
        filePath: destPath,
        fileSize: rdResult.downloadedBytes,
        stage: 'real-debrid',
        mode: 'real-debrid',
        stagesUsed,
      };
    }
  }

  const { fileKey16, nonce8 } = resolveCryptoMaterial(meta);

  let activeProxyManager = options.proxyManager || null;
  let ownsProxyManager = false;
  let retainedExternalProxyManager = null;
  if (activeProxyManager && typeof activeProxyManager.retain === 'function') {
    activeProxyManager.retain();
    retainedExternalProxyManager = activeProxyManager;
  }
  let fileHandle = null;
  let completed = false;
  let rdSucceeded = false;

  const linked = createLinkedController(externalSignal);
  const runSignal = linked.controller.signal;
  let directModeLinked = createLinkedController(runSignal);
  const bgExpandLinked = createLinkedController(runSignal);
  downloadSlotRegSeq += 1;
  const downloadSlotRegId = `mega-dl-${downloadSlotRegSeq}`;
  let registeredProxyManager = null;
  let registeredProxySlots = 0;
  let onTokenAdded = null;

  const unregisterRegisteredProxySlots = () => {
    if (registeredProxyManager && registeredProxySlots > 0) {
      if (typeof registeredProxyManager.unregisterActiveDownloadSlots === 'function') {
        registeredProxyManager.unregisterActiveDownloadSlots(downloadSlotRegId);
      }
      registeredProxyManager = null;
      registeredProxySlots = 0;
    }
  };

  const ensureProxyManagerLoaded = async () => {
    if (!activeProxyManager) {
      activeProxyManager = new MegaSmartProxyManager({
        fetchImpl: fetchFn,
      });
      ownsProxyManager = true;
    }
    if (typeof activeProxyManager.ensureLoaded === 'function') {
      await activeProxyManager.ensureLoaded(externalSignal);
    }
    return activeProxyManager;
  };

  const resolveDownloadUrlWithProxyFallback = async (signal) => {
    try {
      return await requestDownloadUrlFn(meta, {
        signal,
        fetchImpl: fetchFn,
        apiBaseUrl: options.apiBaseUrl,
      });
    } catch (err) {
      if (signal && signal.aborted) {
        throw err;
      }
      if (smartProxyEnabled && isMegaOverQuotaApiError(err)) {
        const pm = await ensureProxyManagerLoaded();
        if (pm && typeof pm.postMegaApiViaProxy === 'function') {
          try {
            return await requestDownloadUrlViaProxy(meta, pm, {
              signal,
              apiBaseUrl: options.apiBaseUrl,
            });
          } catch (proxyApiErr) {
            const apiErrInfo = unwrapErrorInfo(proxyApiErr);
            if (isProxyAuthErrorObject(apiErrInfo, proxyApiErr)) {
              throw createProxyAuthError();
            }
            throw proxyApiErr;
          }
        }
      }
      throw err;
    }
  };

  let idleSweepTimer = null;
  let unsubscribePoolGrowth = null;
  const activeDirectTrackers = new Set();
  const activeProxyAttempts = new Set();

  const workWaiters = [];
  const notifyWork = () => {
    while (workWaiters.length > 0) {
      const resolve = workWaiters.shift();
      resolve();
    }
  };
  const notifyOneWorkWaiter = () => {
    if (workWaiters.length > 0) {
      const resolve = workWaiters.shift();
      resolve();
    }
  };
  const onRunAbort = () => {
    notifyWork();
  };
  runSignal.addEventListener('abort', onRunAbort, { once: true });

  try {
    const gInfo = await resolveDownloadUrlWithProxyFallback(externalSignal);

    const rawTotalBytes = Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0
      ? Number(meta.fileSize)
      : Number(gInfo.size || 0);
    const totalBytes = Number.isFinite(rawTotalBytes) && rawTotalBytes > 0
      ? Math.floor(rawTotalBytes)
      : 0;

    if (totalBytes === 0) {
      await fs.promises.writeFile(partPath, Buffer.alloc(0));
      await renameWithRetry(partPath, destPath);
      completed = true;
      const zeroStage = downloadMode === 'proxy-swarm' ? 'smart-proxy' : 'direct';
      const zeroMode = downloadMode === 'proxy-swarm' ? 'proxy-swarm' : 'direct';
      if (onProgress) {
        onProgress({
          stage: zeroStage,
          mode: zeroMode,
          downloadedBytes: 0,
          bytesDownloaded: 0,
          totalBytes: 0,
          percent: 100,
          speedBps: 0,
          speedBytesPerSec: 0,
          activeProxies: 0,
          activeProxySlots: 0,
          poolHealthy: 0,
          proxyPoolReady: 0,
          distinctProxiesUsed: 0,
          blockedProxies: 0,
          banned509: 0,
          directSlots: 0,
          proxySlots: 0,
          topLaneCount: 0,
          authErrorDetected: false,
        });
      }
      return {
        filePath: destPath,
        fileSize: 0,
        stage: zeroStage,
        mode: zeroMode,
        stagesUsed: [zeroStage],
        stats: {
          distinctProxiesUsed: 0,
          gUrlTokens: 1,
          hedgedWins: 0,
          trickleEvictions: 0,
          directBytes: 0,
          proxyBytes: 0,
          banned509: 0,
        },
      };
    }

    const directChunkSizeBytes = computeDirectChunkSize(totalBytes, directConcurrency, baseDirectChunkSize);

    const createTokenEntry = (url) => ({
      url,
      inFlight: 0,
      refreshPromise: null,
      refreshCount: 0,
      lastRefreshMs: 0,
      consecutive429s: 0,
    });

    const gUrlTokens = [createTokenEntry(gInfo.downloadUrl)];
    const seenGUrls = new Set([gInfo.downloadUrl]);
    let staticGUrlMode = false;
    let tokenExpandPromise = null;
    let tokenExpandTarget = 1;
    let tokenRoundRobinCursor = 0;

    const expandGUrlPool = async (desiredSlots, expandOpts = {}) => {
      const targetTokens = desiredSlots > MAX_CONNS_PER_GURL_TOKEN
        ? Math.min(MAX_GURL_TOKEN_POOL_SIZE, Math.max(1, Math.ceil(desiredSlots / MAX_CONNS_PER_GURL_TOKEN)))
        : 1;
      if (targetTokens > tokenExpandTarget) {
        tokenExpandTarget = targetTokens;
      }
      if (staticGUrlMode || gUrlTokens.length >= targetTokens) {
        return gUrlTokens.length;
      }

      const rawMinReady = Number(expandOpts && expandOpts.minReadyTokens);
      const waitForTokens = Number.isFinite(rawMinReady) && rawMinReady > 0
        ? Math.min(targetTokens, Math.floor(rawMinReady))
        : targetTokens;

      if (!tokenExpandPromise) {
        let initialReadyResolve = null;
        let initialReadyDone = gUrlTokens.length >= waitForTokens;
        const initialReadyPromise = initialReadyDone
          ? Promise.resolve()
          : new Promise((resolve) => {
            initialReadyResolve = resolve;
          });
        const checkInitialReady = () => {
          if (
            !initialReadyDone &&
            (staticGUrlMode || gUrlTokens.length >= waitForTokens || bgExpandLinked.controller.signal.aborted)
          ) {
            initialReadyDone = true;
            if (initialReadyResolve) {
              const fn = initialReadyResolve;
              initialReadyResolve = null;
              fn();
            }
          }
        };

        const runExpansion = (async () => {
          let inFlightFetches = 0;
          try {
            if (gUrlTokens.length === 1 && tokenExpandTarget > 1) {
              try {
                const probe = await resolveDownloadUrlWithProxyFallback(bgExpandLinked.controller.signal);
                if (!probe || !probe.downloadUrl || seenGUrls.has(probe.downloadUrl)) {
                  staticGUrlMode = true;
                  checkInitialReady();
                  return;
                }
                seenGUrls.add(probe.downloadUrl);
                gUrlTokens.push(createTokenEntry(probe.downloadUrl));
                if (typeof onTokenAdded === 'function') {
                  onTokenAdded();
                }
                checkInitialReady();
              } catch (err) {
                checkInitialReady();
                if (runSignal.aborted) {
                  throw err;
                }
                return;
              }
            }

            if (gUrlTokens.length >= tokenExpandTarget || staticGUrlMode || bgExpandLinked.controller.signal.aborted) {
              return;
            }

            const fetchWorkers = Math.min(4, Math.max(1, tokenExpandTarget - gUrlTokens.length));
            const tasks = [];
            for (let i = 0; i < fetchWorkers; i += 1) {
              tasks.push((async () => {
                while (
                  gUrlTokens.length + inFlightFetches < tokenExpandTarget &&
                  !staticGUrlMode &&
                  !bgExpandLinked.controller.signal.aborted
                ) {
                  inFlightFetches += 1;
                  try {
                    const nextInfo = await resolveDownloadUrlWithProxyFallback(bgExpandLinked.controller.signal);
                    if (!nextInfo || !nextInfo.downloadUrl) {
                      break;
                    }
                    if (seenGUrls.has(nextInfo.downloadUrl)) {
                      staticGUrlMode = true;
                      checkInitialReady();
                      return;
                    }
                    if (gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE) {
                      seenGUrls.add(nextInfo.downloadUrl);
                      gUrlTokens.push(createTokenEntry(nextInfo.downloadUrl));
                      if (typeof onTokenAdded === 'function') {
                        onTokenAdded();
                      }
                      checkInitialReady();
                    }
                  } catch {
                    if (bgExpandLinked.controller.signal.aborted) {
                      return;
                    }
                    break;
                  } finally {
                    inFlightFetches = Math.max(0, inFlightFetches - 1);
                  }
                }
              })());
            }
            await Promise.allSettled(tasks);
          } finally {
            checkInitialReady();
            tokenExpandPromise = null;
            if (typeof onTokenAdded === 'function') {
              onTokenAdded();
            }
          }
        })();

        tokenExpandPromise = runExpansion;
        runExpansion.catch(noop);

        if (waitForTokens < targetTokens) {
          await initialReadyPromise;
          return gUrlTokens.length;
        }
        await runExpansion;
        return gUrlTokens.length;
      }

      if (gUrlTokens.length >= waitForTokens) {
        return gUrlTokens.length;
      }
      await tokenExpandPromise;
      return gUrlTokens.length;
    };

    const acquireGUrlToken = (preferLeastLoaded = true) => {
      let chosen = gUrlTokens[0];
      if (preferLeastLoaded && gUrlTokens.length > 1) {
        let bestIdx = 0;
        let bestScore = Infinity;
        for (let offset = 0; offset < gUrlTokens.length; offset += 1) {
          const idx = (tokenRoundRobinCursor + offset) % gUrlTokens.length;
          const t = gUrlTokens[idx];
          const score = (t.inFlight * 100) + (t.consecutive429s * 25);
          if (score < bestScore) {
            bestScore = score;
            bestIdx = idx;
          }
        }
        chosen = gUrlTokens[bestIdx];
        tokenRoundRobinCursor = (bestIdx + 1) % gUrlTokens.length;
      }
      chosen.inFlight += 1;
      if (
        preferLeastLoaded &&
        chosen.inFlight >= HARD_MAX_CONNS_PER_GURL_TOKEN &&
        !staticGUrlMode &&
        gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE &&
        !tokenExpandPromise
      ) {
        Promise.resolve(expandGUrlPool((gUrlTokens.length + 1) * MAX_CONNS_PER_GURL_TOKEN)).catch(() => {});
      }
      let released = false;
      return {
        token: chosen,
        url: chosen.url,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          chosen.inFlight = Math.max(0, chosen.inFlight - 1);
        },
      };
    };

    const refreshGUrlToken = async (token, failedUrl) => {
      const targetToken = token || gUrlTokens[0];
      if (failedUrl && targetToken.url !== failedUrl) {
        return true;
      }
      if (targetToken.refreshPromise) {
        return targetToken.refreshPromise;
      }
      if (targetToken.refreshCount >= MAX_GURL_REFRESHES) {
        return false;
      }
      const now = Date.now();
      if (targetToken.lastRefreshMs > 0 && now - targetToken.lastRefreshMs < minUrlRefreshIntervalMs) {
        return false;
      }
      targetToken.refreshPromise = (async () => {
        targetToken.refreshCount += 1;
        targetToken.lastRefreshMs = Date.now();
        const refreshed = await resolveDownloadUrlWithProxyFallback(runSignal);
        if (refreshed && refreshed.downloadUrl) {
          targetToken.url = refreshed.downloadUrl;
          targetToken.consecutive429s = 0;
          seenGUrls.add(refreshed.downloadUrl);
          return true;
        }
        return false;
      })();
      try {
        return await targetToken.refreshPromise;
      } finally {
        targetToken.refreshPromise = null;
      }
    };

    const triggerProxyPrewarm = () => {
      if (activeProxyManager && typeof activeProxyManager.prewarm === 'function') {
        const probeUrls = gUrlTokens.map((t) => t.url).filter(Boolean);
        const primaryUrl = probeUrls[0] || gInfo.downloadUrl;
        const urls = probeUrls.length > 0 ? probeUrls : [primaryUrl];
        Promise.resolve(
          activeProxyManager.prewarm(primaryUrl, runSignal, {
            totalBytes,
            probeUrls: urls,
            maxPerUrl: 1,
            probeConcurrency: Math.min(urls.length, 6),
          })
        ).catch(() => {});
      }
    };

    const waitForProxyWarmup = async (minReady = PROXY_COLD_START_MIN_READY, maxWaitMs = PROXY_COLD_START_MAX_WAIT_MS) => {
      if (activeProxyManager && typeof activeProxyManager.waitForHealthyProxies === 'function') {
        let effectiveMinReady = minReady;
        if (typeof activeProxyManager.getStats === 'function') {
          try {
            const stats = activeProxyManager.getStats();
            if (stats && Number.isFinite(Number(stats.total)) && Number(stats.total) > 0) {
              const unblocked = Math.max(0, Number(stats.total) - (Number(stats.blocked) || 0));
              if (unblocked > 0 && unblocked < effectiveMinReady) {
                effectiveMinReady = unblocked;
              }
            }
          } catch {}
        }
        try {
          await activeProxyManager.waitForHealthyProxies({
            minReady: effectiveMinReady,
            maxWaitMs,
            signal: runSignal,
          });
        } catch (err) {
          if (runSignal.aborted) {
            throw err;
          }
        }
      }
    };

    const byteRangeQueue = createByteRangeDispenser(totalBytes);
    const committedGuard = createCommittedRangeGuard();
    const inFlightTasks = new Map();
    const inFlightProxyTasks = new Map();
    const pendingDiskWrites = new Set();

    let directLaneActive = downloadMode !== 'proxy-swarm';
    let proxyLaneActive = downloadMode === 'proxy-swarm' || downloadMode === 'hybrid';
    let activeMode = downloadMode === 'proxy-swarm'
      ? 'proxy-swarm'
      : downloadMode === 'hybrid'
        ? 'hybrid'
        : 'direct';
    let finalStage = downloadMode === 'proxy-swarm'
      ? 'smart-proxy'
      : downloadMode === 'hybrid'
        ? 'hybrid'
        : 'direct';

    let downloadedBytes = 0;
    let lastProgressEmitMs = 0;
    let finalProgressEmitted = false;
    const startMs = Date.now();
    const speedSamples = [{ ts: startMs, bytes: 0 }];

    let burst509Timestamp = activeMode === 'proxy-swarm' ? Date.now() : 0;
    let directProbeInFlight = false;
    let transitionPromise = null;
    let fatalError = null;
    let activeDirectSlots = 0;
    let activeProxySlots = 0;
    let activeBonusHedges = 0;
    let inFlightBufferedBytes = 0;
    let proxySuccessCount = 0;
    let consecutiveProxyAuthFailures = 0;
    let localAuthErrorDetected = false;
    let hybridProxyLaneError = null;

    const proxyConsecutiveFailures = new Map();
    const originProtocolErrorProxies = new Map();
    const localProxyBps = new Map();
    const distinctProxiesUsed = new Set();
    const localBanned509Keys = new Set();
    const completedSlotBpsStats = createRollingMedian(64);
    const completedChunkMsStats = createRollingMedian(64);
    const runStats = {
      hedgedWins: 0,
      trickleEvictions: 0,
      directBytes: 0,
      proxyBytes: 0,
    };

    const recordCompletedProxySample = (proxyKey, bytes, elapsedMs) => {
      const safeElapsedMs = Math.max(1, elapsedMs);
      const bps = bytes / (safeElapsedMs / 1000);
      const prev = localProxyBps.get(proxyKey);
      const next = Number.isFinite(prev) ? (0.35 * bps) + (0.65 * prev) : bps;
      localProxyBps.set(proxyKey, next);

      completedSlotBpsStats.push(bps);
      completedChunkMsStats.push(safeElapsedMs);
    };

    const getProxyEstimatedBps = (proxyKey) => {
      const local = localProxyBps.get(proxyKey) || 0;
      const mgrEma = activeProxyManager && activeProxyManager.proxyEmaBps && typeof activeProxyManager.proxyEmaBps.get === 'function'
        ? (activeProxyManager.proxyEmaBps.get(proxyKey) || 0)
        : 0;
      return Math.max(local, mgrEma);
    };

    const getLocalTopLaneCount = () => {
      let count = 0;
      for (const bps of localProxyBps.values()) {
        if (bps >= TIER0_BPS_THRESHOLD) {
          count += 1;
        }
      }
      return count;
    };

    const getCurrentStatsSafe = () => {
      if (!activeProxyManager || typeof activeProxyManager.getStats !== 'function') {
        return null;
      }
      try {
        return activeProxyManager.getStats();
      } catch {
        return null;
      }
    };

    const getCurrentBanned509Count = () => {
      const stats = getCurrentStatsSafe();
      if (stats && Number.isFinite(Number(stats.banned509))) {
        return Math.max(localBanned509Keys.size, Number(stats.banned509));
      }
      return localBanned509Keys.size;
    };

    const isProxyAuthFastFailTriggered = () => {
      if (localAuthErrorDetected) {
        return true;
      }
      if (activeProxyManager && typeof activeProxyManager.isAuthErrorDetected === 'function') {
        if (activeProxyManager.isAuthErrorDetected()) {
          localAuthErrorDetected = true;
          return true;
        }
        const rawSize = activeProxyManager.proxies && typeof activeProxyManager.proxies.size === 'number'
          ? activeProxyManager.proxies.size
          : 0;
        const poolTotal = rawSize > 0 ? rawSize : 8;
        const threshold = Math.min(8, Math.max(1, poolTotal));
        if (proxySuccessCount === 0 && consecutiveProxyAuthFailures >= threshold) {
          localAuthErrorDetected = true;
          return true;
        }
        return false;
      }
      const stats = getCurrentStatsSafe();
      if (stats && (stats.authErrorDetected === true || stats.needsWhitelist === true)) {
        localAuthErrorDetected = true;
        return true;
      }
      const poolTotal = stats && Number.isFinite(Number(stats.total)) && Number(stats.total) > 0
        ? Number(stats.total)
        : 8;
      const threshold = Math.min(8, Math.max(1, poolTotal));
      if (proxySuccessCount === 0 && consecutiveProxyAuthFailures >= threshold) {
        localAuthErrorDetected = true;
        return true;
      }
      return false;
    };

    const computeCurrentSpeedBps = (now) => {
      const cutoff = now - SPEED_WINDOW_MS;
      while (speedSamples.length > 2 && speedSamples[0].ts < cutoff) {
        speedSamples.shift();
      }
      if (speedSamples.length >= 2) {
        const oldest = speedSamples[0];
        const dtMs = now - oldest.ts;
        const deltaBytes = downloadedBytes - oldest.bytes;
        if (dtMs >= 250 && deltaBytes > 0) {
          return Math.round(deltaBytes / (dtMs / 1000));
        }
      }
      const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
      return Math.round(downloadedBytes / elapsedSec);
    };

    const emitProgress = (force = false) => {
      if (!onProgress) {
        return;
      }
      const now = Date.now();
      const isComplete = downloadedBytes >= totalBytes;
      if (!force && isComplete && finalProgressEmitted) {
        return;
      }
      if (
        !force &&
        !isComplete &&
        lastProgressEmitMs > 0 &&
        now - lastProgressEmitMs < PROGRESS_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastProgressEmitMs = now;
      if (isComplete) {
        finalProgressEmitted = true;
      }
      const speedBytesPerSec = computeCurrentSpeedBps(now);
      const stats = getCurrentStatsSafe();
      const usingProxies = activeMode === 'proxy-swarm' || activeMode === 'hybrid';
      const activeProxies = usingProxies && stats
        ? (stats.verifiedHealthy ?? stats.activeHealthy ?? 0)
        : 0;
      const topLaneCount = stats && Number.isFinite(Number(stats.topLaneCount))
        ? Number(stats.topLaneCount)
        : getLocalTopLaneCount();
      const banned509 = stats && Number.isFinite(Number(stats.banned509))
        ? Math.max(localBanned509Keys.size, Number(stats.banned509))
        : localBanned509Keys.size;
      const authErrorDetected = Boolean(localAuthErrorDetected || (stats && stats.authErrorDetected));
      const stage = activeMode === 'hybrid'
        ? 'hybrid'
        : activeMode === 'proxy-swarm'
          ? 'smart-proxy'
          : 'direct';
      const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 100;

      onProgress({
        stage,
        mode: activeMode,
        downloadedBytes,
        bytesDownloaded: downloadedBytes,
        totalBytes,
        percent,
        speedBps: speedBytesPerSec,
        speedBytesPerSec,
        activeProxies,
        activeProxySlots,
        poolHealthy: activeProxies,
        proxyPoolReady: activeProxies,
        distinctProxiesUsed: distinctProxiesUsed.size,
        blockedProxies: stats ? (stats.blocked || 0) : 0,
        banned509,
        directSlots: activeDirectSlots,
        proxySlots: activeProxySlots,
        topLaneCount,
        authErrorDetected,
      });
    };

    const commitAndWritePlainSlice = async (buf, bufOffset, length, filePosition, lane) => {
      if (length <= 0) {
        return 0;
      }
      const claimedSlices = committedGuard.claimUncommittedSlices(filePosition, filePosition + length - 1);
      if (claimedSlices.length === 0) {
        return 0;
      }
      let committedNow = 0;
      let writtenSliceCount = 0;
      const writeOp = (async () => {
        for (let i = 0; i < claimedSlices.length; i += 1) {
          const slice = claimedSlices[i];
          const sliceLen = slice.end - slice.start + 1;
          const srcOff = bufOffset + (slice.start - filePosition);
          await writeAllAt(fileHandle, buf, srcOff, sliceLen, slice.start);
          writtenSliceCount = i + 1;
          committedNow += sliceLen;
        }
      })();
      pendingDiskWrites.add(writeOp);
      try {
        await writeOp;
      } catch (err) {
        if (writtenSliceCount < claimedSlices.length) {
          committedGuard.releaseClaimedSlices(claimedSlices.slice(writtenSliceCount));
        }
        if (committedNow > 0) {
          downloadedBytes += committedNow;
          if (lane === 'direct') {
            runStats.directBytes += committedNow;
          } else {
            runStats.proxyBytes += committedNow;
          }
        }
        throw err;
      } finally {
        pendingDiskWrites.delete(writeOp);
      }
      downloadedBytes += committedNow;
      if (lane === 'direct') {
        runStats.directBytes += committedNow;
      } else {
        runStats.proxyBytes += committedNow;
      }
      const now = Date.now();
      const lastSample = speedSamples[speedSamples.length - 1];
      if (!lastSample || now - lastSample.ts >= 100) {
        speedSamples.push({ ts: now, bytes: downloadedBytes });
      } else {
        lastSample.bytes = downloadedBytes;
      }
      emitProgress(false);
      return committedNow;
    };

    const canUseStreamingProxy = () => {
      if (!activeProxyManager || typeof activeProxyManager.openProxyChunkStream !== 'function') {
        return false;
      }
      if (options.forceBufferedProxy === true) {
        return false;
      }
      const hasCustomFetchOverride =
        Object.prototype.hasOwnProperty.call(activeProxyManager, 'fetchChunkViaProxy') &&
        !Object.prototype.hasOwnProperty.call(activeProxyManager, 'openProxyChunkStream');
      return !hasCustomFetchOverride;
    };

    const getAdaptiveProxyChunkSize = (proxy) => {
      if (explicitProxyChunkSize) {
        return align16Floor(explicitProxyChunkSize);
      }
      if (explicitChunkSize) {
        return align16Floor(Math.min(DEFAULT_PROXY_CHUNK_SIZE_BYTES, explicitChunkSize));
      }
      const unassignedBytes = byteRangeQueue.getRemainingBytes();
      if (unassignedBytes <= TAIL_FINAL_SLICE_BYTES) {
        return CHUNK_512_KIB;
      }

      const bps = proxy ? getProxyEstimatedBps(proxy.key) : 0;
      const isPrivate = Boolean(proxy && proxy.tier === 'private');
      const isStreaming = canUseStreamingProxy();
      const tailThreshold = Math.min(proxySlotsTarget * CHUNK_2_MIB, TAIL_THRESHOLD_MAX_BYTES);

      let tailCap = CHUNK_16_MIB;
      if (unassignedBytes <= tailThreshold) {
        if (unassignedBytes <= 64 * 1024 * 1024) {
          tailCap = CHUNK_1_MIB;
        } else {
          tailCap = CHUNK_2_MIB;
        }
      }

      let tierSize;
      if (bps > 0 && bps < SLOW_PROXY_BPS_THRESHOLD) {
        tierSize = CHUNK_512_KIB;
      } else if (bps >= TIER0_BPS_THRESHOLD) {
        if (isStreaming && totalBytes >= 256 * 1024 * 1024 && unassignedBytes >= proxySlotsTarget * CHUNK_16_MIB) {
          tierSize = CHUNK_16_MIB;
        } else if (isStreaming && totalBytes >= 256 * 1024 * 1024 && unassignedBytes >= proxySlotsTarget * CHUNK_8_MIB) {
          tierSize = CHUNK_8_MIB;
        } else if (totalBytes >= 64 * 1024 * 1024) {
          tierSize = CHUNK_4_MIB;
        } else {
          tierSize = CHUNK_2_MIB;
        }
      } else if (bps >= TIER1_BPS_THRESHOLD) {
        if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024 && unassignedBytes >= proxySlotsTarget * CHUNK_8_MIB) {
          tierSize = CHUNK_8_MIB;
        } else if (isStreaming && isPrivate && totalBytes >= 128 * 1024 * 1024) {
          tierSize = CHUNK_4_MIB;
        } else {
          tierSize = CHUNK_2_MIB;
        }
      } else if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024 && unassignedBytes >= proxySlotsTarget * CHUNK_8_MIB) {
        tierSize = CHUNK_4_MIB;
      } else {
        tierSize = CHUNK_1_MIB;
      }

      if (proxy && activeProxyManager && typeof activeProxyManager.getRecommendedChunkSize === 'function') {
        try {
          const rec = Number(activeProxyManager.getRecommendedChunkSize(proxy.key, {
            isTail: unassignedBytes <= tailThreshold,
            fileSize: totalBytes,
            unassignedBytes,
            activeSlots: proxySlotsTarget,
          }));
          if (Number.isFinite(rec) && rec >= CHUNK_512_KIB) {
            if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024) {
              tierSize = Math.max(tierSize, align16Floor(rec));
            } else {
              tierSize = align16Floor(rec);
            }
          }
        } catch {}
      }

      if (!isStreaming) {
        tierSize = Math.min(tierSize, CHUNK_4_MIB);
      }
      return align16Floor(Math.min(tierSize, tailCap));
    };

    const getDirectCarveSize = () => {
      if (downloadMode !== 'hybrid') {
        return directChunkSizeBytes;
      }
      if (explicitDirectChunkSize) {
        return align16Floor(explicitDirectChunkSize);
      }
      const unassignedBytes = byteRangeQueue.getRemainingBytes();
      if (unassignedBytes <= TAIL_FINAL_SLICE_BYTES) {
        return CHUNK_512_KIB;
      }
      if (unassignedBytes <= Math.min((hybridDirectConcurrency + proxySlotsTarget) * CHUNK_2_MIB, TAIL_THRESHOLD_MAX_BYTES)) {
        return CHUNK_1_MIB;
      }
      return Math.min(directChunkSizeBytes, CHUNK_4_MIB);
    };

    const acquireProxyCompat = (excludeSet, opts) => {
      if (!activeProxyManager || typeof activeProxyManager.acquireProxy !== 'function') {
        return null;
      }
      return activeProxyManager.acquireProxy(excludeSet, opts);
    };

    const releaseProxySafe = (proxyKey) => {
      if (proxyKey && activeProxyManager && typeof activeProxyManager.releaseProxy === 'function') {
        activeProxyManager.releaseProxy(proxyKey);
      }
      if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
        notifyWork();
      } else {
        notifyOneWorkWaiter();
      }
    };

    const syncRegisteredProxySlots = () => {
      const desired = proxyLaneActive && !fatalError && !rdSucceeded ? proxySlotsTarget : 0;
      if (desired > 0 && activeProxyManager && typeof activeProxyManager.registerActiveDownloadSlots === 'function') {
        if (registeredProxyManager && registeredProxyManager !== activeProxyManager) {
          unregisterRegisteredProxySlots();
        }
        registeredProxyManager = activeProxyManager;
        if (registeredProxySlots !== desired) {
          registeredProxySlots = desired;
          activeProxyManager.registerActiveDownloadSlots(downloadSlotRegId, desired);
        }
      } else {
        unregisterRegisteredProxySlots();
      }
    };

    const getEffectiveTotalActiveSlots = () => {
      if (activeProxyManager && typeof activeProxyManager.getTotalActiveDownloadSlots === 'function') {
        const globalSlots = Number(activeProxyManager.getTotalActiveDownloadSlots()) || 0;
        if (globalSlots > 0) {
          return Math.max(proxySlotsTarget, globalSlots);
        }
      }
      return proxySlotsTarget;
    };

    if (downloadMode === 'proxy-swarm') {
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
      syncRegisteredProxySlots();
      await expandGUrlPool(proxySlotsTarget, { minReadyTokens: 2 });
      triggerProxyPrewarm();
      await waitForProxyWarmup();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
    } else if (downloadMode === 'hybrid') {
      recordStage('direct');
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
      if (isProxyAuthFastFailTriggered()) {
        proxyLaneActive = false;
        syncRegisteredProxySlots();
        hybridProxyLaneError = createProxyAuthError();
        activeMode = 'direct';
        finalStage = 'direct';
      } else {
        syncRegisteredProxySlots();
        await expandGUrlPool(proxySlotsTarget + hybridDirectConcurrency, { minReadyTokens: 2 });
        triggerProxyPrewarm();
        const stats = getCurrentStatsSafe();
        const hasFastStartPool = Boolean(
          stats && (
            (stats.verifiedHealthy || 0) > 0 ||
            (stats.privateTotal || 0) > 0 ||
            ((stats.total || 0) > 0 && (stats.total || 0) <= 2000)
          )
        );
        if (!hasFastStartPool) {
          await waitForProxyWarmup(PROXY_COLD_START_MIN_READY, Math.min(1000, PROXY_COLD_START_MAX_WAIT_MS));
        }
      }
    } else {
      recordStage('direct');
    }

    fileHandle = await openPartFile(partPath, totalBytes, { signal: runSignal });

    const shouldStop = () => Boolean(fatalError) || rdSucceeded;
    const isDirectLaneActive = () => directLaneActive;
    const isProxyLaneActive = () => proxyLaneActive;

    const pushUncommittedTaskSlicesBack = (task) => {
      const slices = committedGuard.getUncommittedSlices(task.start, task.end);
      for (let i = 0; i < slices.length; i += 1) {
        byteRangeQueue.pushBack(slices[i].start, slices[i].end);
      }
    };

    const settleTaskAndAbortSiblings = (task, winnerController, wasHedge) => {
      if (task.settled) {
        return false;
      }
      task.settled = true;
      inFlightTasks.delete(task.start);
      inFlightProxyTasks.delete(task.start);
      if (wasHedge) {
        runStats.hedgedWins += 1;
      }
      const wonErr = createAbortError('Chunk completed by sibling attempt');
      wonErr.code = 'HEDGE_WON';
      for (const ctrl of Array.from(task.controllers)) {
        if (ctrl !== winnerController && !ctrl.signal.aborted) {
          ctrl.abort(wonErr);
        }
      }
      notifyWork();
      return true;
    };

    const switchToSmartProxy = async () => {
      await ensureProxyManagerLoaded();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
      directLaneActive = false;
      proxyLaneActive = true;
      activeMode = 'proxy-swarm';
      finalStage = 'smart-proxy';
      recordStage('smart-proxy');
      syncRegisteredProxySlots();
      directModeLinked.controller.abort(createAbortError('Switching to SmartProxy'));
      await expandGUrlPool(proxySlotsTarget, { minReadyTokens: 2 });
      triggerProxyPrewarm();
      await waitForProxyWarmup();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
      emitProgress(true);
      attachPoolGrowthListener();
      spawnNeededProxyWorkers();
      notifyWork();
      return 'smart-proxy';
    };

    const dropHybridDirectLane = () => {
      if (!directLaneActive) {
        return;
      }
      directLaneActive = false;
      burst509Timestamp = Date.now();
      if (proxyLaneActive) {
        activeMode = 'proxy-swarm';
        finalStage = 'smart-proxy';
        directModeLinked.controller.abort(createAbortError('Direct lane hit 509 in hybrid mode'));
        emitProgress(true);
        notifyWork();
      }
    };

    const handleDirect509 = async () => {
      if (downloadMode === 'hybrid' && proxyLaneActive) {
        dropHybridDirectLane();
        return 'smart-proxy';
      }
      if (!directLaneActive && proxyLaneActive) {
        return 'smart-proxy';
      }
      if (transitionPromise) {
        return transitionPromise;
      }
      transitionPromise = (async () => {
        burst509Timestamp = Date.now();
        if (stageMode === 'direct-only') {
          const err = new Error('Mega bandwidth limit exceeded (HTTP 509)');
          err.code = 'MEGA_BANDWIDTH_EXCEEDED';
          err.status = 509;
          throw err;
        }

        if (canUseRealDebrid && !rdAttempted) {
          rdAttempted = true;
          recordStage('real-debrid');
          const rdResult = await downloadStreamViaRealDebrid(meta, rdPartPath, {
            realDebridApiKey,
            realDebridApiBaseUrl: options.realDebridApiBaseUrl,
            fetchImpl: fetchFn,
            signal: externalSignal,
            onProgress,
            unrestrictTimeoutMs: options.rdUnrestrictTimeoutMs,
            streamTimeoutMs: options.rdStreamTimeoutMs,
          });
          if (rdResult.ok) {
            rdSucceeded = true;
            finalStage = 'real-debrid';
            activeMode = 'real-debrid';
            linked.controller.abort();
            notifyWork();
            return 'real-debrid';
          }
        }

        if (downloadMode === 'direct-only' || !smartProxyEnabled) {
          const err = new Error('Mega bandwidth limit exceeded (HTTP 509)');
          err.code = 'MEGA_BANDWIDTH_EXCEEDED';
          err.status = 509;
          throw err;
        }

        if (downloadMode === 'hybrid' && hybridProxyLaneError) {
          throw hybridProxyLaneError;
        }
        if (downloadMode === 'hybrid' && localAuthErrorDetected) {
          throw createProxyAuthError();
        }

        return await switchToSmartProxy();
      })();

      try {
        return await transitionPromise;
      } finally {
        transitionPromise = null;
        notifyWork();
      }
    };

    const handleDirectFallbackToProxy = async () => {
      if (downloadMode === 'hybrid' && proxyLaneActive) {
        dropHybridDirectLane();
        return 'smart-proxy';
      }
      if (!directLaneActive && proxyLaneActive) {
        return 'smart-proxy';
      }
      if (transitionPromise) {
        return transitionPromise;
      }
      transitionPromise = (async () => {
        burst509Timestamp = Date.now();
        if (downloadMode === 'hybrid' && hybridProxyLaneError) {
          throw hybridProxyLaneError;
        }
        if (downloadMode === 'hybrid' && localAuthErrorDetected) {
          throw createProxyAuthError();
        }
        return await switchToSmartProxy();
      })();
      try {
        return await transitionPromise;
      } finally {
        transitionPromise = null;
        notifyWork();
      }
    };

    const streamSingleDirectAttempt = async (chunk, chunkUrl, attemptOpts = {}, task = null, parentSignal = null) => {
      const reqLinked = createLinkedController(parentSignal || directModeLinked.controller.signal);
      if (task) {
        task.controllers.add(reqLinked.controller);
      }
      const attemptStartedAt = Date.now();
      const activityTracker = {
        startedAt: attemptStartedAt,
        lastActivityMs: attemptStartedAt,
        paused: false,
        pausedAt: 0,
        onTimeout: () => {
          const err = new Error(`Direct chunk request timed out after ${directTimeoutMs}ms`);
          err.code = 'ETIMEDOUT';
          reqLinked.controller.abort(err);
        },
      };
      if (Number.isFinite(directTimeoutMs) && directTimeoutMs > 0) {
        activeDirectTrackers.add(activityTracker);
      }
      const touchActivity = () => {
        const now = Date.now();
        activityTracker.lastActivityMs = now;
        if (task) {
          task.lastActivityMs = now;
        }
      };
      const setDiskWritePaused = (paused) => {
        if (paused && !activityTracker.paused) {
          activityTracker.pausedAt = Date.now();
        } else if (!paused) {
          activityTracker.pausedAt = 0;
        }
        activityTracker.paused = paused;
        if (!paused) {
          const now = Date.now();
          activityTracker.lastActivityMs = now;
          if (task) {
            task.lastActivityMs = now;
          }
        }
      };

      try {
        if (task && task.settled) {
          return { status: 'settled', writtenInSeg: 0 };
        }
        let status = 0;
        let bodyStream = null;
        let fetchResponse = null;

        if (!customFetchImpl) {
          const useLenient = Boolean(attemptOpts.useLenient || isLenientHttpHost(chunkUrl));
          const res = useLenient
            ? await openLenientDirectRequest(chunkUrl, reqLinked.controller.signal)
            : await undiciRequest(chunkUrl, {
              method: 'GET',
              dispatcher: getDirectAgent(),
              signal: reqLinked.controller.signal,
              ...(attemptOpts.reset ? { reset: true } : {}),
            });
          attachStreamErrorGuard(res.body);
          touchActivity();
          const megaErrHeader = getHeaderValue(res.headers, 'x-mega-error');
          status = String(megaErrHeader || '') === '509' ? 509 : res.statusCode;
          bodyStream = res.body;
        } else {
          fetchResponse = await customFetchImpl(chunkUrl, {
            method: 'GET',
            signal: reqLinked.controller.signal,
          });
          touchActivity();
          const megaErrHeader = getHeaderValue(fetchResponse.headers, 'x-mega-error');
          status = String(megaErrHeader || '') === '509' ? 509 : fetchResponse.status;
          if (fetchResponse.body && typeof fetchResponse.body[Symbol.asyncIterator] === 'function') {
            bodyStream = fetchResponse.body;
          }
        }

        if (task && task.settled) {
          destroyResponseBody(bodyStream);
          return { status: 'settled', writtenInSeg: 0 };
        }
        if (status === 509) {
          await drainResponseBody(bodyStream);
          return { status: 'hit-509', writtenInSeg: 0 };
        }
        if (status === 403 || status === 404 || status === 410) {
          await drainResponseBody(bodyStream);
          return { status: 'refresh', httpStatus: status, writtenInSeg: 0 };
        }
        if (status !== 200 && status !== 206) {
          await drainResponseBody(bodyStream);
          return { status: 'http-error', httpStatus: status, writtenInSeg: 0 };
        }

        if (bodyStream) {
          const streamOutcome = await consumeEncryptedStream({
            bodyStream,
            chunk,
            fileKey16,
            nonce8,
            writeSlice: (buf, off, len, pos) => commitAndWritePlainSlice(buf, off, len, pos, 'direct'),
            shouldAbortForProxy: () => !directLaneActive || Boolean(task && task.settled),
            shouldStopRun: shouldStop,
            externalSignal,
            touchActivity,
            setDiskWritePaused,
          });
          if (task && task.settled) {
            return { status: 'settled', writtenInSeg: streamOutcome.writtenInSeg || 0 };
          }
          return streamOutcome;
        }

        const body = Buffer.from(await fetchResponse.arrayBuffer());
        touchActivity();
        if (shouldStop()) {
          return { status: 'stop', writtenInSeg: 0 };
        }
        if (task && task.settled) {
          return { status: 'settled', writtenInSeg: 0 };
        }
        if (!directLaneActive) {
          return { status: 'switch-proxy', writtenInSeg: 0 };
        }
        if (body.length !== chunk.size) {
          return { status: 'length-mismatch', writtenInSeg: 0, received: body.length };
        }
        setDiskWritePaused(true);
        try {
          const plainBuf = await decryptMegaChunkAsync(body, fileKey16, nonce8, chunk.start);
          await commitAndWritePlainSlice(plainBuf, 0, plainBuf.length, chunk.start, 'direct');
        } finally {
          setDiskWritePaused(false);
        }
        return { status: 'done', writtenInSeg: body.length };
      } catch (err) {
        if (err && err.isDiskWriteError) {
          throw err;
        }
        if (shouldStop()) {
          return { status: 'stop', writtenInSeg: 0 };
        }
        if ((task && task.settled) || (err && err.code === 'HEDGE_WON')) {
          return { status: 'settled', writtenInSeg: 0 };
        }
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (err && (err.status === 509 || err.statusCode === 509 || err.code === 'MEGA_BANDWIDTH_EXCEEDED')) {
          return { status: 'hit-509', writtenInSeg: 0 };
        }
        if (!directLaneActive) {
          return { status: 'switch-proxy', writtenInSeg: 0 };
        }
        return { status: 'error', error: err, writtenInSeg: 0 };
      } finally {
        activeDirectTrackers.delete(activityTracker);
        if (task) {
          task.controllers.delete(reqLinked.controller);
        }
        reqLinked.cleanup();
      }
    };

    const downloadChunkDirect = async (chunk, task = null) => {
      const isHybridWithProxy = downloadMode === 'hybrid' && proxyLaneActive;
      const maxDirectRetries = isHybridWithProxy ? HYBRID_DIRECT_MAX_CONSECUTIVE_RETRIES : DIRECT_MAX_CONSECUTIVE_RETRIES;
      const maxTotalAttempts = isHybridWithProxy ? HYBRID_DIRECT_MAX_TOTAL_ATTEMPTS : DIRECT_MAX_TOTAL_ATTEMPTS;
      const effectiveRetryDelayOpts = isHybridWithProxy && !Number.isFinite(options.directRetryMaxDelayMs)
        ? { ...retryDelayOpts, directRetryMaxDelayMs: HYBRID_DIRECT_RETRY_MAX_DELAY_MS }
        : retryDelayOpts;
      const taskLinked = createLinkedController(directModeLinked.controller.signal);
      if (task) {
        task.controllers.add(taskLinked.controller);
      }
      let currentChunk = chunk;
      let totalWrittenInSeg = 0;
      let consecutiveFailures = 0;
      let transientErrorsInChunk = 0;
      let lastError = null;
      let lastWasFallbackEligible = false;
      let forceResetNext = false;
      let forceLenientNext = false;
      let refreshedOnProtocolErr = false;

      try {
        for (let totalAttempts = 0; totalAttempts < maxTotalAttempts; totalAttempts += 1) {
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (shouldStop()) {
            return { status: 'stop', writtenInSeg: totalWrittenInSeg };
          }
          if (task && task.settled) {
            return { status: 'settled', writtenInSeg: totalWrittenInSeg };
          }
          if (!directLaneActive) {
            return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
          }

          if (task) {
            const firstUncommitted = committedGuard.getFirstUncommittedOffset(currentChunk.start, currentChunk.end);
            if (firstUncommitted > currentChunk.end) {
              return { status: 'settled', writtenInSeg: totalWrittenInSeg };
            }
            if (firstUncommitted > currentChunk.start) {
              currentChunk = {
                index: currentChunk.index,
                start: firstUncommitted,
                end: currentChunk.end,
                size: currentChunk.end - firstUncommitted + 1,
              };
            }
          }

          let releaseSocket = null;
          try {
            releaseSocket = await directGovernor.acquire(taskLinked.controller.signal);
          } catch (err) {
            if (shouldStop()) {
              return { status: 'stop', writtenInSeg: totalWrittenInSeg };
            }
            if ((task && task.settled) || (err && err.code === 'HEDGE_WON')) {
              return { status: 'settled', writtenInSeg: totalWrittenInSeg };
            }
            if (externalSignal && externalSignal.aborted) {
              throw externalSignal.reason || createAbortError();
            }
            if (!directLaneActive) {
              return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
            }
            throw err;
          }

          const tokenHandle = acquireGUrlToken(downloadMode === 'hybrid');
          const attemptGUrl = tokenHandle.url;
          const usedLenient = Boolean(!customFetchImpl && (forceLenientNext || isLenientHttpHost(attemptGUrl)));
          const useReset = forceResetNext;
          forceResetNext = false;
          forceLenientNext = false;
          let outcome;
          try {
            if (shouldStop()) {
              return { status: 'stop', writtenInSeg: totalWrittenInSeg };
            }
            if (task && task.settled) {
              return { status: 'settled', writtenInSeg: totalWrittenInSeg };
            }
            if (!directLaneActive) {
              return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
            }
            const chunkUrl = `${attemptGUrl}/${currentChunk.start}-${currentChunk.end}`;
            outcome = await streamSingleDirectAttempt(
              currentChunk,
              chunkUrl,
              {
                reset: useReset,
                useLenient: usedLenient,
              },
              task,
              taskLinked.controller.signal
            );
          } finally {
            tokenHandle.release();
            if (releaseSocket) {
              releaseSocket();
              releaseSocket = null;
            }
          }

          if (outcome.writtenInSeg > 0) {
            totalWrittenInSeg += outcome.writtenInSeg;
            consecutiveFailures = 0;
            const nextStart = currentChunk.start + outcome.writtenInSeg;
            currentChunk = {
              index: currentChunk.index,
              start: nextStart,
              end: currentChunk.end,
              size: Math.max(0, currentChunk.end - nextStart + 1),
            };
          }

          if (outcome.status === 'settled' || (task && task.settled)) {
            return { status: 'settled', writtenInSeg: totalWrittenInSeg };
          }
          if (outcome.status === 'done' || currentChunk.size === 0 || (task && committedGuard.isRangeCommitted(task.start, task.end))) {
            directGovernor.recordCleanChunk();
            return { status: 'done', writtenInSeg: totalWrittenInSeg };
          }
          if (outcome.status === 'stop') {
            return { status: 'stop', writtenInSeg: totalWrittenInSeg };
          }
          if (outcome.status === 'hit-509') {
            return { status: 'hit-509', writtenInSeg: totalWrittenInSeg };
          }
          if (outcome.status === 'switch-proxy') {
            return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
          }

          if (outcome.status === 'refresh') {
            const refreshed = await refreshGUrlToken(tokenHandle.token, attemptGUrl).catch(() => false);
            if (refreshed) {
              continue;
            }
            consecutiveFailures += 1;
            lastError = new Error(
              `Direct Mega chunk failed: HTTP ${outcome.httpStatus} (0/${currentChunk.size} bytes)`
            );
            lastError.status = outcome.httpStatus;
            lastWasFallbackEligible = false;
            if (consecutiveFailures >= maxDirectRetries || totalAttempts + 1 >= maxTotalAttempts) {
              throw lastError;
            }
            const delayMs = computeDirectRetryDelayMs(consecutiveFailures, effectiveRetryDelayOpts);
            try {
              await sleepAbortable(delayMs, taskLinked.controller.signal);
            } catch (sleepErr) {
              if (shouldStop()) {
                return { status: 'stop', writtenInSeg: totalWrittenInSeg };
              }
              if ((task && task.settled) || (sleepErr && sleepErr.code === 'HEDGE_WON')) {
                return { status: 'settled', writtenInSeg: totalWrittenInSeg };
              }
              if (externalSignal && externalSignal.aborted) {
                throw externalSignal.reason || createAbortError();
              }
              if (!directLaneActive) {
                return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
              }
              throw sleepErr;
            }
            continue;
          }

          const isProtocolErr = outcome.status === 'error' && outcome.error &&
            (isHttpParserError(outcome.error) || isContentLengthMismatchError(outcome.error));
          if (isProtocolErr) {
            markLenientHttpHost(attemptGUrl);
            forceResetNext = true;
            forceLenientNext = true;
            if (!refreshedOnProtocolErr) {
              refreshedOnProtocolErr = true;
              await refreshGUrlToken(tokenHandle.token, attemptGUrl).catch(() => false);
            }
            if (!usedLenient && !customFetchImpl && totalAttempts + 1 < maxTotalAttempts) {
              continue;
            }
          }

          const isTransient = isTransientDirectFailure(outcome);
          if (isTransient) {
            directGovernor.recordReset();
            transientErrorsInChunk += 1;
          } else {
            transientErrorsInChunk = 0;
          }

          if (outcome.status === 'error') {
            lastError = outcome.error || new Error('Direct Mega chunk failed');
          } else {
            lastError = new Error(
              `Direct Mega chunk failed: ${outcome.status} (${outcome.received || 0}/${currentChunk.size} bytes)`
            );
            if (outcome.httpStatus) {
              lastError.status = outcome.httpStatus;
            }
          }
          lastWasFallbackEligible = isTransient;

          if (outcome.writtenInSeg === 0) {
            consecutiveFailures += 1;
          }

          const exhausted = consecutiveFailures >= maxDirectRetries || totalAttempts + 1 >= maxTotalAttempts;
          if (exhausted) {
            const canDropHybridDirect = downloadMode === 'hybrid' && proxyLaneActive && !(lastError && lastError.isDiskWriteError);
            if (((downloadMode === 'auto' || downloadMode === 'hybrid') && smartProxyEnabled && lastWasFallbackEligible) || canDropHybridDirect) {
              return { status: 'fallback-proxy', writtenInSeg: totalWrittenInSeg, error: lastError };
            }
            throw lastError;
          }

          if (isTransient && transientErrorsInChunk >= 2 && transientErrorsInChunk % 2 === 0) {
            await refreshGUrlToken(tokenHandle.token, attemptGUrl).catch(() => false);
          }

          const delayMs = computeDirectRetryDelayMs(Math.max(1, consecutiveFailures), effectiveRetryDelayOpts);
          try {
            await sleepAbortable(delayMs, taskLinked.controller.signal);
          } catch (sleepErr) {
            if (shouldStop()) {
              return { status: 'stop', writtenInSeg: totalWrittenInSeg };
            }
            if ((task && task.settled) || (sleepErr && sleepErr.code === 'HEDGE_WON')) {
              return { status: 'settled', writtenInSeg: totalWrittenInSeg };
            }
            if (externalSignal && externalSignal.aborted) {
              throw externalSignal.reason || createAbortError();
            }
            if (!directLaneActive) {
              return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
            }
            throw sleepErr;
          }
        }

        if (
          ((downloadMode === 'auto' || downloadMode === 'hybrid') && smartProxyEnabled && lastWasFallbackEligible) ||
          (downloadMode === 'hybrid' && proxyLaneActive && !(lastError && lastError.isDiskWriteError))
        ) {
          return { status: 'fallback-proxy', writtenInSeg: totalWrittenInSeg, error: lastError };
        }
        if (lastError) {
          throw lastError;
        }
        return { status: 'stop', writtenInSeg: totalWrittenInSeg };
      } finally {
        if (task) {
          task.controllers.delete(taskLinked.controller);
        }
        taskLinked.cleanup();
      }
    };

    const recordProxyAuthFailureAndCheck = (proxyKey, statusCode) => {
      proxyConsecutiveFailures.delete(proxyKey);
      consecutiveProxyAuthFailures += 1;
      evictProxyAgent(activeProxyManager, proxyKey);
      if (typeof activeProxyManager.recordAuthFailure === 'function') {
        activeProxyManager.recordAuthFailure(proxyKey, statusCode);
      } else if (typeof activeProxyManager.blockProxy === 'function') {
        activeProxyManager.blockProxy(proxyKey, `http_${statusCode}`);
      }
      emitProgress(false);
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
    };

    const executeSingleProxyAttempt = async (task, proxy, isHedge) => {
      if (task.settled || shouldStop()) {
        releaseProxySafe(proxy.key);
        return { status: 'settled' };
      }
      const attemptStart = committedGuard.getFirstUncommittedOffset(task.start, task.end);
      if (attemptStart > task.end) {
        settleTaskAndAbortSiblings(task, null, isHedge);
        releaseProxySafe(proxy.key);
        return { status: 'done' };
      }
      const attemptChunk = {
        index: task.index,
        start: attemptStart,
        end: task.end,
        size: task.end - attemptStart + 1,
      };

      const attemptLinked = createLinkedController(runSignal);
      task.controllers.add(attemptLinked.controller);
      task.usedProxies.add(proxy.key);
      distinctProxiesUsed.add(proxy.key);

      const tokenHandle = acquireGUrlToken(true);
      const baseCdnUrl = resolveCdnUrlForProxy(tokenHandle.url, proxy);
      const chunkUrl = `${baseCdnUrl}/${attemptChunk.start}-${attemptChunk.end}`;
      const reqStartMs = Date.now();
      const streamingMode = canUseStreamingProxy();

      const tracker = {
        task,
        proxy,
        controller: attemptLinked.controller,
        startedAt: reqStartMs,
        headersReceivedAt: 0,
        lastActivityMs: reqStartMs,
        bytesReceived: 0,
        diskWritePaused: false,
        diskWritePausedAt: 0,
        connectTimeoutMs: proxyConnectTimeoutMs,
        idleTimeoutMs: proxyIdleTimeoutMs,
        totalTimeoutMs: proxyTotalTimeoutMs,
        isHedge,
        abortedReason: null,
        destroyPoolFn: null,
      };
      activeProxyAttempts.add(tracker);

      let reservedBufferedBytes = 0;
      let streamRes = null;
      let streamClean = true;
      let streamReleased = false;
      const hasSiblingOnProxy = () =>
        Boolean(
          activeProxyManager &&
          typeof activeProxyManager.getInFlightCount === 'function' &&
          activeProxyManager.getInFlightCount(proxy.key) > 1
        );

      try {
        if (streamingMode) {
          streamRes = await activeProxyManager.openProxyChunkStream(chunkUrl, proxy, {
            signal: attemptLinked.controller.signal,
            connectTimeoutMs: proxyConnectTimeoutMs,
            idleTimeoutMs: proxyIdleTimeoutMs,
            totalTimeoutMs: proxyTotalTimeoutMs,
            insecureHTTPParser: isLenientHttpHost(tokenHandle.url),
          });
          tracker.headersReceivedAt = Date.now();
          tracker.lastActivityMs = tracker.headersReceivedAt;
          tracker.destroyPoolFn = typeof streamRes.destroyPool === 'function' ? streamRes.destroyPool : null;
          attachStreamErrorGuard(streamRes.body);

          const status = Number(streamRes.status || 0);
          const megaErr = getHeaderValue(streamRes.headers, 'x-mega-error');
          const proxyAuthHeader = getHeaderValue(streamRes.headers, 'proxy-authenticate');

          if (status === 407 || streamRes.isProxyAuthError === true || (status === 403 && Boolean(proxyAuthHeader))) {
            await drainResponseBody(streamRes.body);
            recordProxyAuthFailureAndCheck(proxy.key, status || 407);
            return { status: 'retry' };
          }
          if (status === 509 || String(megaErr || '') === '509') {
            await drainResponseBody(streamRes.body);
            streamClean = false;
            proxyConsecutiveFailures.delete(proxy.key);
            localBanned509Keys.add(proxy.key);
            if (tracker.destroyPoolFn) {
              tracker.destroyPoolFn();
            } else {
              evictProxyAgent(activeProxyManager, proxy.key);
            }
            activeProxyManager.blockProxy(proxy.key, 'http_509');
            emitProgress(false);
            return { status: 'retry' };
          }
          if (status === 429) {
            await drainResponseBody(streamRes.body);
            tokenHandle.token.consecutive429s += 1;
            if (!staticGUrlMode && gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE && tokenHandle.token.consecutive429s >= 2) {
              Promise.resolve(expandGUrlPool((gUrlTokens.length + 1) * MAX_CONNS_PER_GURL_TOKEN)).catch(() => {});
            }
            if (tokenHandle.token.consecutive429s >= 4) {
              Promise.resolve(refreshGUrlToken(tokenHandle.token, tokenHandle.url)).catch(() => {});
            }
            if (typeof activeProxyManager.record429 === 'function') {
              activeProxyManager.record429(proxy.key);
            } else {
              activeProxyManager.softExclude(proxy.key, PROXY_429_COOLDOWN_MS, { reason: '429' });
            }
            emitProgress(false);
            return { status: 'retry' };
          }
          if (status === 403 || status === 404 || status === 410) {
            await drainResponseBody(streamRes.body);
            const refreshed = await refreshGUrlToken(tokenHandle.token, tokenHandle.url).catch(() => false);
            if (refreshed) {
              task.usedProxies.delete(proxy.key);
              return { status: 'retry' };
            }
            if (status === 403 && proxySuccessCount === 0) {
              recordProxyAuthFailureAndCheck(proxy.key, 403);
              return { status: 'retry' };
            }
            proxyConsecutiveFailures.delete(proxy.key);
            activeProxyManager.blockProxy(proxy.key, `http_${status}`);
            emitProgress(false);
            return { status: 'retry' };
          }
          if (status !== 200 && status !== 206) {
            await drainResponseBody(streamRes.body);
            proxyConsecutiveFailures.delete(proxy.key);
            activeProxyManager.blockProxy(proxy.key, `http_${status}`);
            emitProgress(false);
            return { status: 'retry' };
          }

          const contentLengthRaw = getHeaderValue(streamRes.headers, 'content-length');
          const contentLength = contentLengthRaw !== null && contentLengthRaw !== '' ? Number(contentLengthRaw) : null;
          if (Number.isFinite(contentLength) && contentLength !== attemptChunk.size) {
            streamClean = false;
            destroyResponseBody(streamRes.body);
            if (tracker.destroyPoolFn) {
              tracker.destroyPoolFn();
            } else {
              evictProxyAgent(activeProxyManager, proxy.key);
            }
            proxyConsecutiveFailures.delete(proxy.key);
            activeProxyManager.blockProxy(proxy.key, 'corrupt_payload');
            emitProgress(false);
            return { status: 'retry' };
          }

          const streamOutcome = await consumeEncryptedStream({
            bodyStream: streamRes.body,
            chunk: attemptChunk,
            fileKey16,
            nonce8,
            writeSlice: (buf, off, len, pos) => commitAndWritePlainSlice(buf, off, len, pos, 'proxy'),
            shouldAbortForProxy: () =>
              task.settled ||
              committedGuard.getFirstUncommittedOffset(task.start, task.end) >
                attemptChunk.start + tracker.bytesReceived + PROXY_STREAM_WRITE_BUF_BYTES,
            shouldStopRun: shouldStop,
            externalSignal,
            touchActivity: () => {
              tracker.lastActivityMs = Date.now();
              if (typeof streamRes.touchActivity === 'function') {
                streamRes.touchActivity();
              }
            },
            setDiskWritePaused: (paused) => {
              if (paused && !tracker.diskWritePaused) {
                tracker.diskWritePausedAt = Date.now();
              } else if (!paused) {
                tracker.diskWritePausedAt = 0;
              }
              tracker.diskWritePaused = paused;
              if (typeof streamRes.setIdlePaused === 'function') {
                streamRes.setIdlePaused(paused);
              }
              if (!paused) {
                tracker.lastActivityMs = Date.now();
                if (typeof streamRes.touchActivity === 'function') {
                  streamRes.touchActivity();
                }
              }
            },
            onRawBytesReceived: (_delta, receivedTotal) => {
              tracker.bytesReceived = receivedTotal;
              const elapsedSec = Math.max(0.05, (Date.now() - tracker.startedAt) / 1000);
              task.lastRateBps = receivedTotal / elapsedSec;
            },
          });

          if (task.settled || streamOutcome.status === 'switch-proxy') {
            destroyResponseBody(streamRes.body);
            if (hasSiblingOnProxy()) {
              streamClean = true;
            } else {
              streamClean = false;
              if (tracker.destroyPoolFn) {
                tracker.destroyPoolFn();
              } else {
                evictProxyAgent(activeProxyManager, proxy.key);
              }
            }
            return { status: task.settled ? 'settled' : 'outpaced' };
          }
          if (streamOutcome.status === 'stop') {
            destroyResponseBody(streamRes.body);
            streamClean = hasSiblingOnProxy();
            return { status: 'stop' };
          }
          if (streamOutcome.status === 'done') {
            const elapsedMs = Math.max(1, Date.now() - reqStartMs);
            tokenHandle.token.consecutive429s = 0;
            proxySuccessCount += 1;
            consecutiveProxyAuthFailures = 0;
            proxyConsecutiveFailures.delete(proxy.key);
            recordCompletedProxySample(proxy.key, attemptChunk.size, elapsedMs);
            if (typeof activeProxyManager.markSuccess === 'function') {
              activeProxyManager.markSuccess(proxy.key, {
                bytes: attemptChunk.size,
                elapsedMs,
              });
            }
            if (committedGuard.isRangeCommitted(task.start, task.end)) {
              settleTaskAndAbortSiblings(task, attemptLinked.controller, isHedge);
              return { status: 'done' };
            }
            return { status: 'retry' };
          }

          if (tracker.abortedReason === 'trickle') {
            destroyResponseBody(streamRes.body);
            if (hasSiblingOnProxy()) {
              streamClean = true;
            } else {
              streamClean = false;
              if (tracker.destroyPoolFn) {
                tracker.destroyPoolFn();
              } else {
                evictProxyAgent(activeProxyManager, proxy.key);
              }
            }
            return { status: 'trickle' };
          }

          streamClean = hasSiblingOnProxy();
          if (!streamClean) {
            if (tracker.destroyPoolFn) {
              tracker.destroyPoolFn();
            } else {
              evictProxyAgent(activeProxyManager, proxy.key);
            }
          } else {
            destroyResponseBody(streamRes.body);
          }
          if (streamOutcome.status === 'length-mismatch') {
            proxyConsecutiveFailures.delete(proxy.key);
            activeProxyManager.blockProxy(proxy.key, 'corrupt_payload');
            emitProgress(false);
            return { status: 'retry' };
          }
          if (streamOutcome.status === 'hit-509') {
            proxyConsecutiveFailures.delete(proxy.key);
            localBanned509Keys.add(proxy.key);
            activeProxyManager.blockProxy(proxy.key, 'http_509');
            emitProgress(false);
            return { status: 'retry' };
          }
          const rawErr = streamOutcome.error || Object.assign(new Error('Truncated proxy stream'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
          const errToClassify = typeof streamRes.normalizeError === 'function' ? streamRes.normalizeError(rawErr) : rawErr;
          throw errToClassify;
        }

        reservedBufferedBytes = attemptChunk.size;
        inFlightBufferedBytes += reservedBufferedBytes;
        const res = await activeProxyManager.fetchChunkViaProxy(chunkUrl, proxy, {
          signal: attemptLinked.controller.signal,
          connectTimeoutMs: proxyConnectTimeoutMs,
          idleTimeoutMs: proxyIdleTimeoutMs,
          totalTimeoutMs: proxyTotalTimeoutMs,
          expectedLength: attemptChunk.size,
          insecureHTTPParser: isLenientHttpHost(tokenHandle.url),
          onChunkBytes: (_delta, receivedTotal) => {
            tracker.lastActivityMs = Date.now();
            tracker.bytesReceived = receivedTotal;
            const elapsedSec = Math.max(0.05, (tracker.lastActivityMs - tracker.startedAt) / 1000);
            task.lastRateBps = receivedTotal / elapsedSec;
          },
        });

        if (task.settled) {
          return { status: 'settled' };
        }
        if (shouldStop()) {
          return { status: 'stop' };
        }

        const status = Number(res.status || 0);
        const megaErr = getHeaderValue(res.headers, 'x-mega-error');
        const proxyAuthHeader = getHeaderValue(res.headers, 'proxy-authenticate');

        if (status === 407 || res.isProxyAuthError === true || (status === 403 && Boolean(proxyAuthHeader))) {
          recordProxyAuthFailureAndCheck(proxy.key, status || 407);
          return { status: 'retry' };
        }
        if (status === 509 || String(megaErr || '') === '509') {
          proxyConsecutiveFailures.delete(proxy.key);
          localBanned509Keys.add(proxy.key);
          evictProxyAgent(activeProxyManager, proxy.key);
          activeProxyManager.blockProxy(proxy.key, 'http_509');
          emitProgress(false);
          return { status: 'retry' };
        }
        if (status === 429) {
          tokenHandle.token.consecutive429s += 1;
          if (!staticGUrlMode && gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE && tokenHandle.token.consecutive429s >= 2) {
            Promise.resolve(expandGUrlPool((gUrlTokens.length + 1) * MAX_CONNS_PER_GURL_TOKEN)).catch(() => {});
          }
          if (typeof activeProxyManager.record429 === 'function') {
            activeProxyManager.record429(proxy.key);
          } else {
            activeProxyManager.softExclude(proxy.key, PROXY_429_COOLDOWN_MS, { reason: '429' });
          }
          emitProgress(false);
          return { status: 'retry' };
        }
        if (status === 403 || status === 404 || status === 410) {
          const refreshed = await refreshGUrlToken(tokenHandle.token, tokenHandle.url).catch(() => false);
          if (refreshed) {
            task.usedProxies.delete(proxy.key);
            return { status: 'retry' };
          }
          if (status === 403 && proxySuccessCount === 0) {
            recordProxyAuthFailureAndCheck(proxy.key, 403);
            return { status: 'retry' };
          }
          proxyConsecutiveFailures.delete(proxy.key);
          activeProxyManager.blockProxy(proxy.key, `http_${status}`);
          emitProgress(false);
          return { status: 'retry' };
        }

        if ((status === 200 || status === 206) && res.body && res.body.length === attemptChunk.size) {
          const elapsedMs = Math.max(1, Date.now() - reqStartMs);
          tokenHandle.token.consecutive429s = 0;
          proxySuccessCount += 1;
          consecutiveProxyAuthFailures = 0;
          proxyConsecutiveFailures.delete(proxy.key);
          recordCompletedProxySample(proxy.key, res.body.length, elapsedMs);
          if (typeof activeProxyManager.markSuccess === 'function') {
            activeProxyManager.markSuccess(proxy.key, {
              bytes: res.body.length,
              elapsedMs,
            });
          }
          if (task.settled) {
            return { status: 'settled' };
          }
          tracker.diskWritePaused = true;
          tracker.diskWritePausedAt = Date.now();
          try {
            const plainBuf = await decryptMegaChunkAsync(res.body, fileKey16, nonce8, attemptChunk.start);
            await commitAndWritePlainSlice(plainBuf, 0, plainBuf.length, attemptChunk.start, 'proxy');
          } finally {
            tracker.diskWritePaused = false;
            tracker.diskWritePausedAt = 0;
          }
          if (committedGuard.isRangeCommitted(task.start, task.end)) {
            settleTaskAndAbortSiblings(task, attemptLinked.controller, isHedge);
            return { status: 'done' };
          }
          return { status: 'retry' };
        }

        proxyConsecutiveFailures.delete(proxy.key);
        const blockReason = (status === 200 || status === 206) ? 'corrupt_payload' : `http_${status}`;
        activeProxyManager.blockProxy(proxy.key, blockReason);
        emitProgress(false);
        return { status: 'retry' };
      } catch (err) {
        streamClean = false;
        if (rdSucceeded) {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          }
          return { status: 'stop' };
        }
        if (err && err.isDiskWriteError) {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          }
          throw err;
        }
        if (shouldStop()) {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          }
          return { status: 'stop' };
        }
        if (externalSignal && externalSignal.aborted) {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          }
          throw externalSignal.reason || createAbortError();
        }
        if (err && err.code === 'MEGA_PROXY_AUTH_REQUIRED') {
          throw err;
        }
        if (task.settled || (err && err.code === 'HEDGE_WON')) {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          } else if (tracker.destroyPoolFn) {
            tracker.destroyPoolFn();
          } else {
            evictProxyAgent(activeProxyManager, proxy.key);
          }
          return { status: 'settled' };
        }
        if (tracker.abortedReason === 'trickle') {
          if (streamRes && streamRes.body) {
            destroyResponseBody(streamRes.body);
          }
          if (hasSiblingOnProxy()) {
            streamClean = true;
          }
          return { status: 'trickle' };
        }

        const errInfo = unwrapErrorInfo(err);
        if (isProxyAuthErrorObject(errInfo, err)) {
          recordProxyAuthFailureAndCheck(proxy.key, errInfo.proxyStatusCode || errInfo.status || 407);
          return { status: 'retry' };
        }

        const isHard509 = errInfo.status === 509 || errInfo.codes.includes('MEGA_BANDWIDTH_EXCEEDED');
        const isConnRefused =
          errInfo.codes.includes('ECONNREFUSED') || errInfo.combinedMessage.includes('econnrefused');
        const isOriginProtocolSuspect =
          !isHard509 &&
          !isConnRefused &&
          (errInfo.isHttpParserError || errInfo.isContentLengthMismatch);

        if (isOriginProtocolSuspect) {
          if (hasSiblingOnProxy()) {
            if (streamRes && streamRes.body) {
              destroyResponseBody(streamRes.body);
            }
            streamClean = true;
          } else if (tracker.destroyPoolFn) {
            tracker.destroyPoolFn();
          } else {
            evictProxyAgent(activeProxyManager, proxy.key);
          }
          let suspectSet = originProtocolErrorProxies.get(tokenHandle.url);
          if (!suspectSet) {
            suspectSet = new Set();
            originProtocolErrorProxies.set(tokenHandle.url, suspectSet);
          }
          suspectSet.add(proxy.key);
          if (suspectSet.size >= 2) {
            markLenientHttpHost(tokenHandle.url);
            const refreshed = await refreshGUrlToken(tokenHandle.token, tokenHandle.url).catch(() => false);
            if (refreshed) {
              task.usedProxies.delete(proxy.key);
            }
          }
          activeProxyManager.softExclude(proxy.key, PROXY_SOFT_EXCLUDE_MS);
          emitProgress(false);
          return { status: 'retry' };
        }

        const failCount = (proxyConsecutiveFailures.get(proxy.key) || 0) + 1;
        proxyConsecutiveFailures.set(proxy.key, failCount);
        const isSoftTransient =
          !isHard509 &&
          !isConnRefused &&
          (errInfo.codes.some((c) => PROXY_SOFT_ERROR_CODES.has(c)) ||
            errInfo.names.includes('AbortError') ||
            PROXY_SOFT_MESSAGE_PATTERNS.some((p) => errInfo.combinedMessage.includes(p)));

        if (isSoftTransient && failCount < 2) {
          if (hasSiblingOnProxy()) {
            if (streamRes && streamRes.body) {
              destroyResponseBody(streamRes.body);
            }
            streamClean = true;
          } else if (tracker.destroyPoolFn) {
            tracker.destroyPoolFn();
          } else {
            evictProxyAgent(activeProxyManager, proxy.key);
          }
          activeProxyManager.softExclude(proxy.key, PROXY_SOFT_EXCLUDE_MS);
        } else {
          proxyConsecutiveFailures.delete(proxy.key);
          if (isHard509) {
            localBanned509Keys.add(proxy.key);
          }
          activeProxyManager.blockProxy(proxy.key, errInfo.code || (isHard509 ? 'http_509' : 'proxy_error'));
        }
        emitProgress(false);
        return { status: 'retry' };
      } finally {
        activeProxyAttempts.delete(tracker);
        task.controllers.delete(attemptLinked.controller);
        attemptLinked.cleanup();
        tokenHandle.release();
        if (reservedBufferedBytes > 0) {
          inFlightBufferedBytes = Math.max(0, inFlightBufferedBytes - reservedBufferedBytes);
        }
        if (streamRes && typeof streamRes.release === 'function') {
          if (!streamReleased) {
            streamReleased = true;
            streamRes.release(streamClean);
          }
        } else if (streamingMode && !(activeProxyManager instanceof MegaSmartProxyManager)) {
          releaseProxySafe(proxy.key);
        }
        if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
          notifyWork();
        } else {
          notifyOneWorkWaiter();
        }
      }
    };

    const waitForWorkOrTimeout = (timeoutMs) => {
      if (runSignal.aborted || shouldStop()) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          const idx = workWaiters.indexOf(finish);
          if (idx !== -1) {
            workWaiters.splice(idx, 1);
          }
          resolve();
        };
        workWaiters.push(finish);
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(finish, timeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }
      });
    };

    const acquireNextProxyForTask = async (excludeSet, preferFast, task = null) => {
      let loadedChecked = false;
      let warmupWaited = false;
      let softOnlyWaitStartMs = 0;

      while (!runSignal.aborted) {
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (shouldStop() || !isProxyLaneActive()) {
          return null;
        }
        if (task) {
          if (task.settled || committedGuard.isRangeCommitted(task.start, task.end)) {
            return null;
          }
        } else if (byteRangeQueue.isEmpty()) {
          return null;
        }
        if (isProxyAuthFastFailTriggered()) {
          emitProgress(true);
          throw createProxyAuthError();
        }

        const acquireOpts = {
          preferFast: Boolean(preferFast),
          allowExplore: !preferFast,
          totalActiveSlots: getEffectiveTotalActiveSlots(),
        };

        let proxy = acquireProxyCompat(excludeSet, acquireOpts);
        if (!proxy && !loadedChecked && typeof activeProxyManager.ensureLoaded === 'function') {
          loadedChecked = true;
          await activeProxyManager.ensureLoaded(externalSignal);
          proxy = acquireProxyCompat(excludeSet, acquireOpts);
        }
        if (!proxy && excludeSet && excludeSet.size > 0) {
          proxy = acquireProxyCompat(null, acquireOpts);
        }
        if (proxy) {
          return proxy;
        }

        if (isProxyAuthFastFailTriggered()) {
          emitProgress(true);
          throw createProxyAuthError();
        }

        const stats = getCurrentStatsSafe();
        const totalProxies = stats && Number.isFinite(Number(stats.total)) ? Number(stats.total) : 0;
        const blockedProxies = stats && Number.isFinite(Number(stats.blocked)) ? Number(stats.blocked) : 0;
        const unblockedProxies = Math.max(0, totalProxies - blockedProxies);
        const activeInFlight = stats && Number.isFinite(Number(stats.activeInFlight)) ? Number(stats.activeInFlight) : 0;
        const softExcluded = stats && Number.isFinite(Number(stats.softExcluded)) ? Number(stats.softExcluded) : 0;
        const otherInFlightTasks = task
          ? Math.max(0, inFlightProxyTasks.size - (inFlightProxyTasks.has(task.start) ? 1 : 0))
          : inFlightProxyTasks.size;
        const hasBusyInFlight = otherInFlightTasks > 0 || activeProxyAttempts.size > 0 || activeInFlight > 0;

        if (unblockedProxies > 0 && hasBusyInFlight) {
          softOnlyWaitStartMs = 0;
          await waitForWorkOrTimeout(100);
          continue;
        }

        if (unblockedProxies > 0 && softExcluded > 0) {
          if (softOnlyWaitStartMs === 0) {
            softOnlyWaitStartMs = Date.now();
          }
          const maxSoftWaitMs = Math.max(PROXY_SOFT_EXCLUDE_MS, PROXY_429_COOLDOWN_MS) + 2000;
          if (Date.now() - softOnlyWaitStartMs < maxSoftWaitMs) {
            await waitForWorkOrTimeout(100);
            continue;
          }
        }

        if (unblockedProxies > 0 && !warmupWaited) {
          warmupWaited = true;
          await waitForProxyWarmup(1, PROXY_COLD_START_MAX_WAIT_MS);
          continue;
        }

        if (isProxyAuthFastFailTriggered()) {
          emitProgress(true);
          throw createProxyAuthError();
        }
        const err = new Error('No healthy SmartProxy instances available after 509');
        err.code = 'MEGA_NO_HEALTHY_PROXIES';
        throw err;
      }
    };

    const acquireDistinctFastHedgeProxy = (excludeSet) => {
      if (!activeProxyManager || isProxyAuthFastFailTriggered()) {
        return null;
      }
      const medianBps = completedSlotBpsStats.size() >= 2 ? completedSlotBpsStats.getMedian() : 0;
      const minHedgeBps = medianBps > 0 ? Math.max(SLOW_PROXY_BPS_THRESHOLD, Math.round(medianBps * 0.5)) : 0;
      const localExclude = new Set(excludeSet || []);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const candidate = acquireProxyCompat(localExclude, {
          preferFast: true,
          allowExplore: false,
          verifiedOnly: true,
          minEwmaBps: minHedgeBps,
          totalActiveSlots: getEffectiveTotalActiveSlots(),
        });
        if (!candidate) {
          return null;
        }
        if (localExclude.has(candidate.key)) {
          releaseProxySafe(candidate.key);
          return null;
        }
        const candidateBps = getProxyEstimatedBps(candidate.key);
        if (completedSlotBpsStats.size() >= 2 && candidateBps <= 0) {
          releaseProxySafe(candidate.key);
          localExclude.add(candidate.key);
          continue;
        }
        if (minHedgeBps > 0 && candidateBps > 0 && candidateBps < minHedgeBps) {
          releaseProxySafe(candidate.key);
          localExclude.add(candidate.key);
          continue;
        }
        return candidate;
      }
      return null;
    };

    const acquireHedgeProxyForTask = (task) => {
      const fastProxy = acquireDistinctFastHedgeProxy(task.usedProxies);
      if (fastProxy) {
        return fastProxy;
      }
      if (task && task.isDirect && activeProxyManager && !isProxyAuthFastFailTriggered()) {
        const fallback = acquireProxyCompat(task.usedProxies, {
          preferFast: true,
          allowExplore: true,
          totalActiveSlots: getEffectiveTotalActiveSlots(),
        });
        if (fallback && (!task.usedProxies || !task.usedProxies.has(fallback.key))) {
          return fallback;
        }
        if (fallback) {
          releaseProxySafe(fallback.key);
        }
      }
      return null;
    };

    const findHedgeCandidate = (isTailIdleWorker) => {
      if (!proxyLaneActive || shouldStop()) {
        return null;
      }
      const candidatePool = downloadMode === 'hybrid' ? inFlightTasks : inFlightProxyTasks;
      if (candidatePool.size === 0) {
        return null;
      }
      const now = Date.now();
      const p50Ms = completedChunkMsStats.size() >= 2 ? completedChunkMsStats.getMedian() : 1000;
      const slowAgeThresholdMs = Math.max(hedgeMinAgeMs, HEDGE_P50_MULTIPLIER * p50Ms);
      const isTailEmpty = byteRangeQueue.isEmpty();

      let bestTask = null;
      let bestAge = -1;

      for (const task of candidatePool.values()) {
        if (task.settled || task.activeHedges >= 1 || task.totalHedges >= HEDGE_MAX_PER_CHUNK) {
          continue;
        }
        const firstUncommitted = committedGuard.getFirstUncommittedOffset(task.start, task.end);
        if (firstUncommitted > task.end) {
          continue;
        }
        const ageMs = now - task.startedAt;
        const remBytes = task.end - firstUncommitted + 1;
        const isSlowMidFile = ageMs > slowAgeThresholdMs;
        const directIdleMs = task.isDirect ? now - (task.lastActivityMs || task.startedAt) : 0;
        const isDirectStalledMidFile = Boolean(task.isDirect && directIdleMs >= hybridDirectHedgeStallMs);
        const isTailCandidate = isTailIdleWorker && isTailEmpty && ageMs >= hedgeTailMinAgeMs && remBytes >= hedgeTailMinBytes;
        if (!isSlowMidFile && !isDirectStalledMidFile && !isTailCandidate) {
          continue;
        }
        if (ageMs > bestAge) {
          bestAge = ageMs;
          bestTask = task;
        }
      }
      return bestTask;
    };

    const runHedgeOnTask = async (task, hedgeProxy) => {
      task.activeAttempts += 1;
      task.activeHedges += 1;
      task.totalHedges += 1;
      activeProxySlots += 1;
      try {
        await executeSingleProxyAttempt(task, hedgeProxy, true);
      } finally {
        activeProxySlots = Math.max(0, activeProxySlots - 1);
        task.activeHedges = Math.max(0, task.activeHedges - 1);
        task.activeAttempts = Math.max(0, task.activeAttempts - 1);
        if (!task.settled && task.activeAttempts === 0) {
          inFlightTasks.delete(task.start);
          inFlightProxyTasks.delete(task.start);
          pushUncommittedTaskSlicesBack(task);
        }
        if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
          notifyWork();
        } else {
          notifyOneWorkWaiter();
        }
      }
    };

    const maybeTryDirect509Recheck = async (chunk) => {
      if (
        downloadMode !== 'auto' ||
        directProbeInFlight ||
        burst509Timestamp <= 0 ||
        Date.now() - burst509Timestamp < recheck509WindowMs
      ) {
        return false;
      }
      directProbeInFlight = true;
      try {
        const tokenHandle = acquireGUrlToken(false);
        let probe;
        try {
          const probeUrl = `${tokenHandle.url}/${chunk.start}-${chunk.end}`;
          probe = await fetchDirectChunkBuffered(probeUrl, {
            fetchImpl: customFetchImpl,
            signal: runSignal,
            timeoutMs: directTimeoutMs,
          });
        } finally {
          tokenHandle.release();
        }
        if ((probe.status === 200 || probe.status === 206) && probe.body.length === chunk.size) {
          directLaneActive = true;
          proxyLaneActive = false;
          syncRegisteredProxySlots();
          activeMode = 'direct';
          finalStage = 'direct';
          burst509Timestamp = 0;
          directModeLinked.cleanup();
          directModeLinked = createLinkedController(runSignal);
          const plainBuf = await decryptMegaChunkAsync(probe.body, fileKey16, nonce8, chunk.start);
          await commitAndWritePlainSlice(plainBuf, 0, plainBuf.length, chunk.start, 'direct');
          spawnNeededDirectWorkers();
          return true;
        }
        burst509Timestamp = Date.now();
      } catch (err) {
        if (err && err.isDiskWriteError) {
          throw err;
        }
        burst509Timestamp = Date.now();
      } finally {
        directProbeInFlight = false;
      }
      return false;
    };

    const runProxyTask = async (task, initialProxy) => {
      task.activeAttempts += 1;
      activeProxySlots += 1;
      try {
        if (await maybeTryDirect509Recheck(task)) {
          releaseProxySafe(initialProxy.key);
          settleTaskAndAbortSiblings(task, null, false);
          return;
        }

        const poolTotal = activeProxyManager && activeProxyManager.proxies && typeof activeProxyManager.proxies.size === 'number'
          ? activeProxyManager.proxies.size
          : ((getCurrentStatsSafe() || {}).total || 0);
        const maxAttempts = Math.max(16, Math.min(256, Math.max(16, poolTotal * 3)));
        let currentProxy = initialProxy;
        let preferFastNext = false;

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (externalSignal && externalSignal.aborted) {
            if (currentProxy) {
              releaseProxySafe(currentProxy.key);
              currentProxy = null;
            }
            throw externalSignal.reason || createAbortError();
          }
          if (shouldStop() || task.settled) {
            if (currentProxy) {
              releaseProxySafe(currentProxy.key);
              currentProxy = null;
            }
            return;
          }

          if (!currentProxy) {
            currentProxy = await acquireNextProxyForTask(task.usedProxies, preferFastNext, task);
            if (!currentProxy) {
              return;
            }
          }

          const proxyToUse = currentProxy;
          currentProxy = null;
          const result = await executeSingleProxyAttempt(task, proxyToUse, false);

          if (result.status === 'done' || result.status === 'settled' || result.status === 'stop') {
            return;
          }
          if (result.status === 'outpaced') {
            if (task.activeAttempts > 1) {
              return;
            }
          }
          if (result.status === 'trickle') {
            preferFastNext = true;
            if (task.activeAttempts > 1) {
              return;
            }
          }
          if (task.activeAttempts > 1) {
            return;
          }
        }

        const err = new Error(`SmartProxy exhausted retries for chunk ${task.index}`);
        err.code = 'MEGA_PROXY_RETRIES_EXHAUSTED';
        throw err;
      } finally {
        activeProxySlots = Math.max(0, activeProxySlots - 1);
        task.activeAttempts = Math.max(0, task.activeAttempts - 1);
        if (!task.settled && task.activeAttempts === 0) {
          inFlightTasks.delete(task.start);
          inFlightProxyTasks.delete(task.start);
          pushUncommittedTaskSlicesBack(task);
        }
        if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
          notifyWork();
        } else {
          notifyOneWorkWaiter();
        }
      }
    };

    const workerPromises = [];
    let activeDirectWorkers = 0;
    let activeProxyWorkers = 0;

    const spawnNeededDirectWorkers = () => {
      if (!directLaneActive || shouldStop()) {
        return;
      }
      const target = downloadMode === 'hybrid' ? hybridDirectConcurrency : directConcurrency;
      const estimatedChunks = Math.max(1, Math.ceil(byteRangeQueue.getRemainingBytes() / Math.max(16, getDirectCarveSize())));
      const desired = Math.min(target, estimatedChunks + activeDirectSlots);
      while (activeDirectWorkers < desired && !shouldStop() && isDirectLaneActive()) {
        activeDirectWorkers += 1;
        workerPromises.push(runDirectWorker());
      }
    };

    let proxySpawnTask = null;

    const spawnNeededProxyWorkers = () => {
      if (!isProxyLaneActive() || shouldStop() || proxySpawnTask) {
        return;
      }
      const computeDesired = () => {
        const estimatedChunks = Math.max(1, Math.ceil(byteRangeQueue.getRemainingBytes() / CHUNK_512_KIB));
        let slotCap = proxySlotsTarget;
        if (!staticGUrlMode && tokenExpandPromise && gUrlTokens.length > 0) {
          slotCap = Math.min(slotCap, Math.max(1, gUrlTokens.length * MAX_CONNS_PER_GURL_TOKEN));
        }
        const stats = getCurrentStatsSafe();
        if (stats && Number.isFinite(Number(stats.total)) && Number(stats.total) > 0) {
          const unblockedTotal = Math.max(0, Number(stats.total) - (Number(stats.blocked) || 0));
          if (unblockedTotal > 0 && unblockedTotal < slotCap) {
            slotCap = Math.min(slotCap, Math.max(1, unblockedTotal));
          }
        }
        return Math.min(slotCap, Math.max(1, estimatedChunks + inFlightProxyTasks.size));
      };

      const spawnWave = () => {
        const desired = computeDesired();
        let launched = 0;
        while (
          activeProxyWorkers < desired &&
          launched < PROXY_WORKER_SPAWN_WAVE_SIZE &&
          !shouldStop() &&
          isProxyLaneActive() &&
          !runSignal.aborted
        ) {
          activeProxyWorkers += 1;
          launched += 1;
          workerPromises.push(runProxyWorker());
        }
        return activeProxyWorkers < desired && !shouldStop() && isProxyLaneActive() && !runSignal.aborted;
      };

      if (!spawnWave()) {
        return;
      }

      proxySpawnTask = (async () => {
        try {
          while (!shouldStop() && isProxyLaneActive() && !runSignal.aborted) {
            try {
              await sleepAbortable(PROXY_WORKER_SPAWN_WAVE_DELAY_MS, runSignal);
            } catch {
              return;
            }
            if (shouldStop() || !isProxyLaneActive() || runSignal.aborted) {
              return;
            }
            if (byteRangeQueue.isEmpty() && inFlightProxyTasks.size === 0) {
              return;
            }
            if (!spawnWave()) {
              return;
            }
          }
        } finally {
          proxySpawnTask = null;
        }
      })();
      workerPromises.push(proxySpawnTask);
    };

    onTokenAdded = () => {
      if (
        proxyLaneActive &&
        !shouldStop() &&
        !completed &&
        !runSignal.aborted &&
        !bgExpandLinked.controller.signal.aborted &&
        !byteRangeQueue.isEmpty()
      ) {
        spawnNeededProxyWorkers();
        notifyWork();
      }
    };

    const attachPoolGrowthListener = () => {
      if (unsubscribePoolGrowth) {
        return;
      }
      if (!activeProxyManager || typeof activeProxyManager.onPoolGrown !== 'function') {
        return;
      }
      unsubscribePoolGrowth = activeProxyManager.onPoolGrown(() => {
        if (!proxyLaneActive || shouldStop() || runSignal.aborted || byteRangeQueue.isEmpty()) {
          return;
        }
        spawnNeededProxyWorkers();
        if (!staticGUrlMode && gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE) {
          const stats = getCurrentStatsSafe();
          const unblocked = stats ? Math.max(0, (Number(stats.total) || 0) - (Number(stats.blocked) || 0)) : 0;
          const effectiveSlots = Math.min(proxySlotsTarget, Math.max(activeProxyWorkers, unblocked));
          if (effectiveSlots > gUrlTokens.length * MAX_CONNS_PER_GURL_TOKEN) {
            Promise.resolve(expandGUrlPool(effectiveSlots)).catch(() => {});
          }
        }
        notifyWork();
      });
    };

    async function runDirectWorker() {
      try {
        while (!shouldStop() && isDirectLaneActive()) {
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (transitionPromise) {
            await transitionPromise;
            if (shouldStop() || !directLaneActive) {
              return;
            }
          }

          const carved = byteRangeQueue.carve(getDirectCarveSize());
          if (!carved) {
            if (inFlightTasks.size === 0 && !transitionPromise && byteRangeQueue.isEmpty()) {
              return;
            }
            await new Promise((resolve) => {
              workWaiters.push(resolve);
            });
            continue;
          }

          const taskStartedAt = Date.now();
          const task = {
            index: carved.index,
            start: carved.start,
            end: carved.end,
            size: carved.size,
            settled: false,
            startedAt: taskStartedAt,
            lastActivityMs: taskStartedAt,
            isDirect: true,
            activeAttempts: 1,
            activeHedges: 0,
            totalHedges: 0,
            usedProxies: new Set(),
            controllers: new Set(),
            lastRateBps: 0,
          };
          inFlightTasks.set(task.start, task);
          activeDirectSlots += 1;
          let directAttemptActive = true;
          const finishDirectAttempt = () => {
            if (!directAttemptActive) {
              return;
            }
            directAttemptActive = false;
            task.activeAttempts = Math.max(0, task.activeAttempts - 1);
            if (!task.settled && task.activeAttempts === 0) {
              inFlightTasks.delete(task.start);
              inFlightProxyTasks.delete(task.start);
              pushUncommittedTaskSlicesBack(task);
              notifyWork();
            }
          };
          try {
            const outcome = await downloadChunkDirect(carved, task);
            if (outcome.status === 'done') {
              settleTaskAndAbortSiblings(task, null, false);
              finishDirectAttempt();
              continue;
            }
            if (outcome.status === 'settled' || task.settled) {
              finishDirectAttempt();
              continue;
            }
            finishDirectAttempt();

            if (outcome.status === 'hit-509') {
              await handleDirect509();
              continue;
            }
            if (outcome.status === 'fallback-proxy') {
              await handleDirectFallbackToProxy();
              continue;
            }
            if (outcome.status === 'switch-proxy' || outcome.status === 'stop') {
              continue;
            }
          } catch (err) {
            if (task.settled || (err && err.code === 'HEDGE_WON')) {
              finishDirectAttempt();
              continue;
            }
            finishDirectAttempt();
            if (rdSucceeded) {
              return;
            }
            if (!fatalError) {
              fatalError = err;
              linked.controller.abort(err);
              notifyWork();
            }
            throw err;
          } finally {
            finishDirectAttempt();
            activeDirectSlots = Math.max(0, activeDirectSlots - 1);
            if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
              notifyWork();
            } else {
              notifyOneWorkWaiter();
            }
          }
        }
      } finally {
        activeDirectWorkers -= 1;
      }
    }

    async function runProxyWorker() {
      try {
        while (!shouldStop() && isProxyLaneActive()) {
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (transitionPromise) {
            await transitionPromise;
            if (shouldStop() || !proxyLaneActive) {
              return;
            }
          }

          if (!canUseStreamingProxy() && inFlightBufferedBytes >= MAX_INFLIGHT_BUFFERED_BYTES && activeProxySlots > 0) {
            await new Promise((resolve) => {
              workWaiters.push(resolve);
            });
            continue;
          }

          if (byteRangeQueue.isEmpty()) {
            const hedgeTask = findHedgeCandidate(true);
            if (hedgeTask) {
              const hedgeProxy = acquireHedgeProxyForTask(hedgeTask);
              if (hedgeProxy) {
                try {
                  await runHedgeOnTask(hedgeTask, hedgeProxy);
                } catch (err) {
                  if (!rdSucceeded && !fatalError) {
                    fatalError = err;
                    linked.controller.abort(err);
                    notifyWork();
                  }
                  throw err;
                }
                continue;
              }
            }

            if (inFlightTasks.size === 0 && !transitionPromise && byteRangeQueue.isEmpty()) {
              return;
            }
            await new Promise((resolve) => {
              workWaiters.push(resolve);
            });
            continue;
          }

          let proxy;
          try {
            proxy = await acquireNextProxyForTask(null, false);
          } catch (err) {
            if (
              downloadMode === 'hybrid' &&
              isDirectLaneActive() &&
              err &&
              (err.code === 'MEGA_PROXY_AUTH_REQUIRED' || err.code === 'MEGA_NO_HEALTHY_PROXIES')
            ) {
              proxyLaneActive = false;
              syncRegisteredProxySlots();
              hybridProxyLaneError = err;
              activeMode = 'direct';
              finalStage = 'direct';
              emitProgress(true);
              notifyWork();
              return;
            }
            if (!rdSucceeded && !fatalError) {
              fatalError = err;
              linked.controller.abort(err);
              notifyWork();
            }
            throw err;
          }
          if (!proxy) {
            continue;
          }

          const chunkSize = getAdaptiveProxyChunkSize(proxy);
          const carved = byteRangeQueue.carve(chunkSize);
          if (!carved) {
            releaseProxySafe(proxy.key);
            continue;
          }

          const task = {
            index: carved.index,
            start: carved.start,
            end: carved.end,
            size: carved.size,
            settled: false,
            startedAt: Date.now(),
            activeAttempts: 0,
            activeHedges: 0,
            totalHedges: 0,
            usedProxies: new Set(),
            controllers: new Set(),
            lastRateBps: 0,
          };
          inFlightTasks.set(task.start, task);
          inFlightProxyTasks.set(task.start, task);

          try {
            await runProxyTask(task, proxy);
          } catch (err) {
            if (rdSucceeded) {
              return;
            }
            if (
              downloadMode === 'hybrid' &&
              isDirectLaneActive() &&
              err &&
              (err.code === 'MEGA_PROXY_AUTH_REQUIRED' || err.code === 'MEGA_NO_HEALTHY_PROXIES')
            ) {
              proxyLaneActive = false;
              syncRegisteredProxySlots();
              hybridProxyLaneError = err;
              activeMode = 'direct';
              finalStage = 'direct';
              emitProgress(true);
              notifyWork();
              return;
            }
            if (!fatalError) {
              fatalError = err;
              linked.controller.abort(err);
              notifyWork();
            }
            throw err;
          }
        }
      } finally {
        activeProxyWorkers -= 1;
      }
    }

    const sweepIntervalMs = Number.isFinite(directTimeoutMs) && directTimeoutMs > 0
      ? Math.min(IDLE_SWEEP_INTERVAL_MS, Math.max(25, Math.floor(directTimeoutMs / 2)))
      : IDLE_SWEEP_INTERVAL_MS;

    idleSweepTimer = setInterval(() => {
      const now = Date.now();
      if (Number.isFinite(directTimeoutMs) && directTimeoutMs > 0 && activeDirectTrackers.size > 0) {
        for (const tracker of activeDirectTrackers) {
          const directPauseMs = tracker.paused && tracker.pausedAt > 0 ? now - tracker.pausedAt : 0;
          const directElapsedMs = now - (tracker.startedAt || tracker.lastActivityMs);
          if (tracker.paused && directPauseMs < maxDiskWritePauseMs && directElapsedMs < maxPausedChunkElapsedMs) {
            continue;
          }
          if (now - tracker.lastActivityMs >= directTimeoutMs) {
            activeDirectTrackers.delete(tracker);
            tracker.onTimeout();
          }
        }
      }

      if (activeProxyAttempts.size > 0) {
        const hasEnoughSamples = completedSlotBpsStats.size() >= trickleMinSamples;
        const p50SlotBps = hasEnoughSamples ? completedSlotBpsStats.getMedian() : 0;
        const trickleThresholdBps = hasEnoughSamples && p50SlotBps >= PROXY_TRICKLE_MIN_BPS * 2
          ? Math.max(PROXY_TRICKLE_MIN_BPS, PROXY_TRICKLE_RATIO * p50SlotBps)
          : hasEnoughSamples && p50SlotBps > 65536
            ? Math.max(32768, PROXY_TRICKLE_RATIO * p50SlotBps)
            : 0;

        for (const attempt of activeProxyAttempts) {
          if (attempt.controller.signal.aborted || attempt.task.settled) {
            continue;
          }
          const elapsedMs = now - attempt.startedAt;
          const pauseElapsedMs = attempt.diskWritePaused && attempt.diskWritePausedAt > 0
            ? now - attempt.diskWritePausedAt
            : 0;
          const pauseFrozen = attempt.diskWritePaused
            && pauseElapsedMs < maxDiskWritePauseMs
            && elapsedMs < maxPausedChunkElapsedMs;
          if (pauseFrozen) {
            continue;
          }
          const idleMs = now - attempt.lastActivityMs;
          if (!attempt.headersReceivedAt && elapsedMs >= attempt.connectTimeoutMs && canUseStreamingProxy()) {
            const err = new Error(`Proxy connect timed out after ${attempt.connectTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.phase = 'connect';
            attempt.controller.abort(err);
            continue;
          }
          if (attempt.headersReceivedAt && idleMs >= attempt.idleTimeoutMs && canUseStreamingProxy()) {
            const err = new Error(`Proxy idle timed out after ${attempt.idleTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.phase = 'idle';
            attempt.controller.abort(err);
            continue;
          }
          if (elapsedMs >= attempt.totalTimeoutMs && (canUseStreamingProxy() || attempt.diskWritePaused)) {
            const err = new Error(`Proxy total timed out after ${attempt.totalTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.phase = 'total';
            attempt.controller.abort(err);
            continue;
          }
          if (trickleThresholdBps > 0 && elapsedMs > trickleMinElapsedMs) {
            const rollingBps = attempt.bytesReceived / (elapsedMs / 1000);
            if (rollingBps < trickleThresholdBps) {
              attempt.abortedReason = 'trickle';
              runStats.trickleEvictions += 1;
              const prevBps = localProxyBps.get(attempt.proxy.key);
              if (Number.isFinite(prevBps) && prevBps > 0) {
                localProxyBps.set(attempt.proxy.key, prevBps * 0.25);
              }
              const siblingActive = Boolean(
                activeProxyManager &&
                typeof activeProxyManager.getInFlightCount === 'function' &&
                activeProxyManager.getInFlightCount(attempt.proxy.key) > 1
              );
              if (!siblingActive) {
                if (attempt.destroyPoolFn) {
                  attempt.destroyPoolFn();
                } else {
                  evictProxyAgent(activeProxyManager, attempt.proxy.key);
                }
              }
              if (activeProxyManager && typeof activeProxyManager.softExclude === 'function') {
                activeProxyManager.softExclude(attempt.proxy.key, PROXY_SOFT_EXCLUDE_MS, { reason: 'trickle' });
              }
              const trickleErr = new Error(`Evicted slow trickle proxy (${Math.round(rollingBps)} B/s)`);
              trickleErr.code = 'PROXY_TRICKLE_EVICTED';
              attempt.controller.abort(trickleErr);
            }
          }
        }
      }

      if (proxyLaneActive && !shouldStop() && !byteRangeQueue.isEmpty() && activeProxyWorkers < proxySlotsTarget && !proxySpawnTask) {
        const stats = getCurrentStatsSafe();
        const unblockedTotal = stats ? Math.max(0, (Number(stats.total) || 0) - (Number(stats.blocked) || 0)) : 0;
        if (unblockedTotal > activeProxyWorkers) {
          spawnNeededProxyWorkers();
        }
      }

      const hasHedgeableTasks = inFlightProxyTasks.size > 0 || (downloadMode === 'hybrid' && inFlightTasks.size > 0);
      if (proxyLaneActive && !shouldStop() && hasHedgeableTasks) {
        if (byteRangeQueue.isEmpty() && workWaiters.length > 0) {
          notifyOneWorkWaiter();
        } else if (activeBonusHedges < MAX_CONCURRENT_BONUS_HEDGES) {
          const midFileCandidate = findHedgeCandidate(false);
          if (midFileCandidate) {
            const hedgeProxy = acquireHedgeProxyForTask(midFileCandidate);
            if (hedgeProxy) {
              activeBonusHedges += 1;
              const bonusPromise = runHedgeOnTask(midFileCandidate, hedgeProxy)
                .catch((err) => {
                  if (err && err.isDiskWriteError && !rdSucceeded && !fatalError) {
                    fatalError = err;
                    linked.controller.abort(err);
                    notifyWork();
                  }
                })
                .finally(() => {
                  activeBonusHedges = Math.max(0, activeBonusHedges - 1);
                });
              workerPromises.push(bonusPromise);
            }
          }
        }
      }
    }, sweepIntervalMs);
    if (typeof idleSweepTimer.unref === 'function') {
      idleSweepTimer.unref();
    }

    attachPoolGrowthListener();
    spawnNeededDirectWorkers();
    spawnNeededProxyWorkers();

    while (workerPromises.length > 0) {
      const batch = workerPromises.splice(0, workerPromises.length);
      await Promise.allSettled(batch);
    }

    if (pendingDiskWrites.size > 0) {
      await Promise.allSettled(Array.from(pendingDiskWrites));
    }

    if (externalSignal && externalSignal.aborted) {
      throw externalSignal.reason || createAbortError();
    }

    if (rdSucceeded) {
      if (fileHandle) {
        await fileHandle.close();
        fileHandle = null;
      }
      await unlinkIfExists(partPath);
      const rdStat = await fs.promises.stat(rdPartPath);
      if (rdStat.size !== totalBytes) {
        throw new Error(`Real-Debrid output size mismatch: ${rdStat.size} !== ${totalBytes}`);
      }
      await renameWithRetry(rdPartPath, destPath);
      completed = true;
      return {
        filePath: destPath,
        fileSize: totalBytes,
        stage: 'real-debrid',
        mode: 'real-debrid',
        stagesUsed,
      };
    }

    if (fatalError) {
      throw fatalError;
    }

    if (!byteRangeQueue.isEmpty() || !committedGuard.isFullyCommitted(totalBytes) || downloadedBytes !== totalBytes) {
      throw new Error(`Incomplete Mega download: ${downloadedBytes}/${totalBytes} bytes`);
    }

    emitProgress(true);

    await fileHandle.close();
    fileHandle = null;

    const partStat = await fs.promises.stat(partPath);
    if (partStat.size !== totalBytes) {
      throw new Error(`Part file size mismatch: ${partStat.size} !== ${totalBytes}`);
    }

    await renameWithRetry(partPath, destPath);
    completed = true;

    return {
      filePath: destPath,
      fileSize: totalBytes,
      stage: finalStage,
      mode: activeMode,
      stagesUsed,
      stats: {
        distinctProxiesUsed: distinctProxiesUsed.size,
        gUrlTokens: gUrlTokens.length,
        hedgedWins: runStats.hedgedWins,
        trickleEvictions: runStats.trickleEvictions,
        directBytes: runStats.directBytes,
        proxyBytes: runStats.proxyBytes,
        banned509: getCurrentBanned509Count(),
      },
    };
  } finally {
    onTokenAdded = null;
    unregisterRegisteredProxySlots();
    if (!bgExpandLinked.controller.signal.aborted) {
      bgExpandLinked.controller.abort(createAbortError('Download finished'));
    }
    bgExpandLinked.cleanup();
    if (unsubscribePoolGrowth) {
      unsubscribePoolGrowth();
      unsubscribePoolGrowth = null;
    }
    if (idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
    activeDirectTrackers.clear();
    activeProxyAttempts.clear();
    runSignal.removeEventListener('abort', onRunAbort);
    directModeLinked.cleanup();
    linked.cleanup();
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    if (!completed) {
      await unlinkIfExists(partPath);
      await unlinkIfExists(rdPartPath);
    }
    if (ownsProxyManager && activeProxyManager) {
      await activeProxyManager.close().catch(() => {});
    } else if (retainedExternalProxyManager && typeof retainedExternalProxyManager.releaseUse === 'function') {
      await Promise.resolve(retainedExternalProxyManager.releaseUse()).catch(() => {});
      retainedExternalProxyManager = null;
    }
  }
}

module.exports = {
  DEFAULT_REAL_DEBRID_API_BASE,
  DEFAULT_DIRECT_CHUNK_SIZE_BYTES,
  DEFAULT_DIRECT_CONCURRENCY,
  DEFAULT_PROXY_CHUNK_SIZE_BYTES,
  DEFAULT_PROXY_CONCURRENCY,
  DEFAULT_PROXY_MAX_PARALLEL_SLOTS,
  MIN_PROXY_PARALLEL_SLOTS,
  MAX_PROXY_PARALLEL_SLOTS,
  WRITE_COALESCE_BYTES,
  PROGRESS_MIN_INTERVAL_MS,
  GLOBAL_DIRECT_SOCKET_CAP,
  GLOBAL_DISK_WRITE_LIMIT,
  GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES,
  GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES,
  CRYPTO_WORKER_POOL_SIZE,
  HYBRID_DIRECT_TIMEOUT_MS,
  HYBRID_DIRECT_MAX_CONSECUTIVE_RETRIES,
  MAX_DISK_WRITE_PAUSE_MS,
  MAX_PAUSED_CHUNK_ELAPSED_MS,
  normalizeDownloadMode,
  resolveCdnUrlForProxy,
  createByteRangeDispenser,
  createCommittedRangeGuard,
  computeDirectChunkSize,
  computeDirectRetryDelayMs,
  createDirectSocketGovernor,
  getGlobalDirectSocketGovernor,
  unwrapErrorInfo,
  ivForOffset,
  closeDirectAgent,
  teardownCryptoWorkerPool,
  teardownSparseWorker,
  fetchDirectChunkBuffered,
  drainReadableToBuffers,
  openPartFile,
  decryptMegaChunk,
  decryptMegaChunkAsync,
  unrestrictMegaViaRealDebrid,
  downloadMegaFileToPath,
};
