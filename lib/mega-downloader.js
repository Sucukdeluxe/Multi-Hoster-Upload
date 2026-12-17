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
const Semaphore = require('./semaphore');
const { MegaRangeReader, isDecodedRange, agentOptions } = require('./mega-range-reader');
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
const MAX_PROXY_PARALLEL_SLOTS = 96;
const HYBRID_MAX_DIRECT_SLOTS = 8;
const MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const WRITE_COALESCE_BYTES = 4 * 1024 * 1024;
const PROXY_STREAM_WRITE_BUF_BYTES = 512 * 1024;
const DECODED_WRITE_COALESCE_BYTES = 2 * 1024 * 1024;
const DECODED_WRITE_FLUSH_INTERVAL_MS = 250;
const STREAM_BACKPRESSURE_HIGH_WATER_BUFFERS = 8;
const STREAM_BACKPRESSURE_LOW_WATER_BUFFERS = 4;
const GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES = 320 * 1024 * 1024;
const GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES = 160 * 1024 * 1024;
const CRYPTO_ARRAY_BUFFER_POOL_MAX = 384;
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
const GLOBAL_PROXY_FLOW_MAX_LIMIT = 320;
const GLOBAL_PROXY_FLOW_MIN_LIMIT = 16;
const GLOBAL_PROXY_FLOW_INITIAL_WINDOW = Math.min(96, Math.max(48, (os.cpus().length || 4) * 8));
const GLOBAL_PROXY_FLOW_EVAL_WINDOW_MS = 1500;
const GLOBAL_PROXY_FLOW_CONGESTION_WINDOW_MS = 3000;
const GLOBAL_PROXY_FLOW_HOLD_MS = 4000;
const GLOBAL_PROXY_FLOW_IDLE_RESET_MS = 60000;
const GLOBAL_PROXY_FLOW_CEILING_DECAY_MS = 8000;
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
const MAX_GURL_TOKEN_POOL_SIZE = 24;
const PROXY_CONNECT_TIMEOUT_MS = 2500;
const PROXY_IDLE_TIMEOUT_MS = 8000;
const PROXY_TOTAL_TIMEOUT_MS = 30000;
const LARGE_CHUNK_32_MIB_TIMEOUT_MS = 45000;
const LARGE_CHUNK_64_MIB_TIMEOUT_MS = 60000;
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
const ULTRA_FAST_PROXY_BPS_THRESHOLD = 12 * 1024 * 1024;
const TIER0_BPS_THRESHOLD = 8 * 1024 * 1024;
const TIER1_BPS_THRESHOLD = 2 * 1024 * 1024;
const SLOW_PROXY_BPS_THRESHOLD = 1024 * 1024;
const TAIL_FINAL_SLICE_BYTES = 16 * 1024 * 1024;
const TAIL_DRAIN_MIN_FILE_BYTES = 64 * 1024 * 1024;
const TAIL_DRAIN_MAX_REMAINING_BYTES = 96 * 1024 * 1024;
const PREWARM_GURL_TTL_MS = 150000;
const PREWARM_GURL_CACHE_MAX = 128;
const CHUNK_512_KIB = 512 * 1024;
const CHUNK_1_MIB = 1024 * 1024;
const CHUNK_2_MIB = 2 * 1024 * 1024;
const CHUNK_4_MIB = 4 * 1024 * 1024;
const CHUNK_8_MIB = 8 * 1024 * 1024;
const CHUNK_16_MIB = 16 * 1024 * 1024;
const CHUNK_32_MIB = 32 * 1024 * 1024;
const CHUNK_64_MIB = 64 * 1024 * 1024;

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
const rangeReader = new MegaRangeReader(PROXY_STREAM_WRITE_BUF_BYTES);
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
    sharedDirectAgent = new Agent(agentOptions);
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

function createProxyFlowGovernor(opts = {}) {
  const maxLimit = Math.max(4, Math.floor(Number(opts.maxLimit) || GLOBAL_PROXY_FLOW_MAX_LIMIT));
  const minLimit = Math.max(4, Math.min(maxLimit, Math.floor(Number(opts.minLimit) || GLOBAL_PROXY_FLOW_MIN_LIMIT)));
  const rawInitial = Number.isFinite(opts.initialLimit) && opts.initialLimit > 0
    ? Math.floor(opts.initialLimit)
    : GLOBAL_PROXY_FLOW_INITIAL_WINDOW;
  const initialLimit = Math.max(minLimit, Math.min(maxLimit, rawInitial));
  const evalWindowMs = Number.isFinite(opts.evalWindowMs) && opts.evalWindowMs > 0
    ? opts.evalWindowMs
    : GLOBAL_PROXY_FLOW_EVAL_WINDOW_MS;
  const slowStartEvalWindowMs = Number.isFinite(opts.slowStartEvalWindowMs) && opts.slowStartEvalWindowMs > 0
    ? opts.slowStartEvalWindowMs
    : Math.min(evalWindowMs, 650);
  const congestionWindowMs = Number.isFinite(opts.congestionWindowMs) && opts.congestionWindowMs > 0
    ? opts.congestionWindowMs
    : GLOBAL_PROXY_FLOW_CONGESTION_WINDOW_MS;
  const holdMs = Number.isFinite(opts.holdMs) && opts.holdMs >= 0
    ? opts.holdMs
    : GLOBAL_PROXY_FLOW_HOLD_MS;
  const idleResetMs = Number.isFinite(opts.idleResetMs) && opts.idleResetMs >= 0
    ? opts.idleResetMs
    : GLOBAL_PROXY_FLOW_IDLE_RESET_MS;
  const ceilingDecayMs = Number.isFinite(opts.ceilingDecayMs) && opts.ceilingDecayMs > 0
    ? opts.ceilingDecayMs
    : GLOBAL_PROXY_FLOW_CEILING_DECAY_MS;

  const downloads = new Map();
  let totalDesiredSlots = 0;
  let currentLimit = initialLimit;
  let inFlight = 0;
  let peakInFlightInWindow = 0;
  let holdUntilMs = 0;
  let lastBackoffAtMs = 0;
  let congestionCeiling = maxLimit;
  let lastCeilingDecayMs = 0;
  let lastIdleAtMs = 0;
  let inSlowStart = true;
  let windowStartMs = 0;
  let windowBytes = 0;
  let windowProgressBytes = 0;
  let windowCompletions = 0;
  let windowCongestionEvents = 0;
  let lastWindowBps = 0;
  let lastWindowLimit = 0;
  let lastWindowPerFlowBps = 0;
  let lastWindowActiveDownloads = 0;
  let bestBps = 0;
  let bestLimit = initialLimit;
  let bestActiveDownloads = 0;
  let consecutiveDropWindows = 0;
  const recentCongestionEvents = [];
  const recentCompletionTimestamps = [];
  const waiters = [];

  const getEffectiveGlobalLimit = () => {
    const capped = Math.min(maxLimit, currentLimit);
    if (totalDesiredSlots > 0) {
      return Math.max(1, Math.min(capped, totalDesiredSlots));
    }
    return Math.max(1, capped);
  };

  const computeFairAllocations = () => {
    const allocs = new Map();
    if (downloads.size === 0) {
      return allocs;
    }
    const budget = getEffectiveGlobalLimit();
    if (downloads.size === 1) {
      for (const [id, entry] of downloads.entries()) {
        allocs.set(id, Math.max(1, Math.min(entry.desiredSlots, budget)));
      }
      return allocs;
    }
    let remainingBudget = budget;
    let remainingEntries = Array.from(downloads.entries());
    while (remainingEntries.length > 0 && remainingBudget > 0) {
      const share = Math.max(1, Math.floor(remainingBudget / remainingEntries.length));
      let saturatedAny = false;
      const nextRemaining = [];
      for (let i = 0; i < remainingEntries.length; i += 1) {
        const [id, entry] = remainingEntries[i];
        const prev = allocs.get(id) || 0;
        const need = entry.desiredSlots - prev;
        if (need <= share) {
          allocs.set(id, entry.desiredSlots);
          remainingBudget = Math.max(0, remainingBudget - need);
          saturatedAny = true;
        } else {
          nextRemaining.push([id, entry]);
        }
      }
      if (!saturatedAny) {
        const evenShare = Math.floor(remainingBudget / nextRemaining.length);
        let extra = remainingBudget - (evenShare * nextRemaining.length);
        for (let i = 0; i < nextRemaining.length; i += 1) {
          const [id, entry] = nextRemaining[i];
          const prev = allocs.get(id) || 0;
          const add = evenShare + (extra > 0 ? 1 : 0);
          if (extra > 0) {
            extra -= 1;
          }
          allocs.set(id, Math.max(1, Math.min(entry.desiredSlots, prev + add)));
        }
        break;
      }
      remainingEntries = nextRemaining;
    }
    for (const [id] of downloads.entries()) {
      if (!allocs.has(id)) {
        allocs.set(id, 1);
      }
    }
    return allocs;
  };

  const notifyAllDownloads = () => {
    if (downloads.size === 0) {
      return;
    }
    const allocs = computeFairAllocations();
    for (const [id, entry] of Array.from(downloads.entries())) {
      const nextSlots = allocs.get(id) || 1;
      if (nextSlots !== entry.lastNotifiedSlots) {
        entry.lastNotifiedSlots = nextSlots;
        if (typeof entry.onSlotsChanged === 'function') {
          try {
            entry.onSlotsChanged(nextSlots);
          } catch {}
        }
      }
    }
  };

  const recomputeTotalDesired = () => {
    let sum = 0;
    for (const entry of downloads.values()) {
      sum += entry.desiredSlots;
    }
    totalDesiredSlots = sum;
  };

  const resetInternalState = () => {
    currentLimit = initialLimit;
    holdUntilMs = 0;
    lastBackoffAtMs = 0;
    congestionCeiling = maxLimit;
    lastCeilingDecayMs = 0;
    inSlowStart = true;
    windowStartMs = 0;
    windowBytes = 0;
    windowProgressBytes = 0;
    windowCompletions = 0;
    windowCongestionEvents = 0;
    lastWindowBps = 0;
    lastWindowLimit = 0;
    lastWindowPerFlowBps = 0;
    lastWindowActiveDownloads = 0;
    bestBps = 0;
    bestLimit = initialLimit;
    bestActiveDownloads = 0;
    consecutiveDropWindows = 0;
    recentCongestionEvents.length = 0;
    recentCompletionTimestamps.length = 0;
    peakInFlightInWindow = inFlight;
  };

  const createRelease = (downloadId) => {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      const entry = downloads.get(downloadId);
      if (entry) {
        entry.inFlight = Math.max(0, entry.inFlight - 1);
      }
      pump();
    };
  };

  const grantToDownload = (downloadId) => {
    inFlight += 1;
    if (inFlight > peakInFlightInWindow) {
      peakInFlightInWindow = inFlight;
    }
    const entry = downloads.get(downloadId);
    if (entry) {
      entry.inFlight += 1;
    }
    return createRelease(downloadId);
  };

  const pickBestWaiterIndex = () => {
    let bestIdx = -1;
    let bestPriority = false;
    let bestDlInFlight = Infinity;
    for (let i = 0; i < waiters.length; i += 1) {
      const w = waiters[i];
      if (w.done) {
        continue;
      }
      const entry = downloads.get(w.downloadId);
      const dlLoad = entry ? entry.inFlight : 0;
      const isPrio = Boolean(w.priority);
      if (
        bestIdx === -1 ||
        (isPrio && !bestPriority) ||
        (isPrio === bestPriority && dlLoad < bestDlInFlight)
      ) {
        bestIdx = i;
        bestPriority = isPrio;
        bestDlInFlight = dlLoad;
      }
    }
    return bestIdx;
  };

  const pump = () => {
    while (inFlight < currentLimit && waiters.length > 0) {
      const idx = pickBestWaiterIndex();
      if (idx === -1) {
        waiters.length = 0;
        break;
      }
      const next = waiters.splice(idx, 1)[0];
      if (next.done) {
        continue;
      }
      next.done = true;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      inFlight += 1;
      if (inFlight > peakInFlightInWindow) {
        peakInFlightInWindow = inFlight;
      }
      const dlEntry = downloads.get(next.downloadId);
      if (dlEntry) {
        dlEntry.inFlight += 1;
      }
      next.resolve(createRelease(next.downloadId));
    }
  };

  const registerDownload = (downloadId, desiredSlots, onSlotsChanged = null, now = Date.now()) => {
    const key = String(downloadId);
    const desired = Math.max(1, Math.floor(Number(desiredSlots) || 1));
    if (downloads.size === 0 && lastIdleAtMs > 0 && now - lastIdleAtMs >= idleResetMs) {
      resetInternalState();
      lastIdleAtMs = 0;
    }
    const existing = downloads.get(key);
    if (existing) {
      existing.desiredSlots = desired;
      if (typeof onSlotsChanged === 'function') {
        existing.onSlotsChanged = onSlotsChanged;
      }
    } else {
      downloads.set(key, {
        desiredSlots: desired,
        inFlight: 0,
        lastNotifiedSlots: 0,
        onSlotsChanged: typeof onSlotsChanged === 'function' ? onSlotsChanged : null,
      });
    }
    recomputeTotalDesired();
    notifyAllDownloads();
    pump();
    return getEffectiveSlotsForDownload(key);
  };

  const unregisterDownload = (downloadId, now = Date.now()) => {
    const key = String(downloadId);
    if (!downloads.delete(key)) {
      return;
    }
    recomputeTotalDesired();
    if (downloads.size === 0) {
      lastIdleAtMs = now;
    } else {
      notifyAllDownloads();
      pump();
    }
  };

  const updateDesiredSlots = (downloadId, desiredSlots) => {
    const key = String(downloadId);
    const existing = downloads.get(key);
    if (!existing) {
      return getEffectiveGlobalLimit();
    }
    const desired = Math.max(1, Math.floor(Number(desiredSlots) || 1));
    if (existing.desiredSlots !== desired) {
      existing.desiredSlots = desired;
      recomputeTotalDesired();
      notifyAllDownloads();
      pump();
    }
    return getEffectiveSlotsForDownload(key);
  };

  const getEffectiveSlotsForDownload = (downloadId) => {
    const key = String(downloadId);
    if (!downloads.has(key)) {
      return getEffectiveGlobalLimit();
    }
    const allocs = computeFairAllocations();
    return allocs.get(key) || 1;
  };

  const acquire = (downloadId, signal = null, acquireOpts = null) => {
    if (signal && signal.aborted) {
      return Promise.reject(signal.reason || createAbortError());
    }
    const key = String(downloadId || '');
    const priority = Boolean(acquireOpts && acquireOpts.priority);
    if (inFlight < currentLimit && waiters.length === 0) {
      return Promise.resolve(grantToDownload(key));
    }
    return new Promise((resolve, reject) => {
      const entry = { downloadId: key, priority, resolve, reject, signal, onAbort: null, done: false };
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
      pump();
    });
  };

  const tryAcquireBonus = (downloadId, now = Date.now()) => {
    if (now < holdUntilMs || inFlight >= currentLimit || waiters.length > 0) {
      return null;
    }
    return grantToDownload(String(downloadId || ''));
  };

  const pruneRecent = (now) => {
    const cutoff = now - congestionWindowMs;
    while (recentCongestionEvents.length > 0 && recentCongestionEvents[0].ts < cutoff) {
      recentCongestionEvents.shift();
    }
    while (recentCompletionTimestamps.length > 0 && recentCompletionTimestamps[0] < cutoff) {
      recentCompletionTimestamps.shift();
    }
  };

  const evaluateWindow = (now) => {
    if (windowStartMs <= 0) {
      windowStartMs = now;
      return;
    }
    const elapsedSec = Math.max(0.1, (now - windowStartMs) / 1000);
    const measuredBytes = windowProgressBytes > 0 ? windowProgressBytes : windowBytes;
    const windowBps = measuredBytes / elapsedSec;
    const totalOutcomes = windowCompletions + windowCongestionEvents;
    const effectiveSampleBase = windowProgressBytes > 0
      ? Math.max(totalOutcomes, Math.ceil(peakInFlightInWindow * 0.5))
      : totalOutcomes;
    const windowCongRate = effectiveSampleBase > 0 ? windowCongestionEvents / effectiveSampleBase : 0;
    const minCongEvents = Math.max(3, Math.min(8, Math.ceil(peakInFlightInWindow * 0.06)));
    const effectiveTarget = getEffectiveGlobalLimit();
    const utilized = peakInFlightInWindow >= Math.max(1, Math.floor(effectiveTarget * 0.70));
    const perFlowBps = peakInFlightInWindow > 0 ? windowBps / peakInFlightInWindow : 0;

    if (
      congestionCeiling < maxLimit &&
      now >= holdUntilMs &&
      lastCeilingDecayMs > 0 &&
      now - lastCeilingDecayMs >= ceilingDecayMs &&
      windowCongRate < 0.04
    ) {
      const ceilingStep = Math.max(8, Math.round(currentLimit * 0.12));
      congestionCeiling = Math.min(maxLimit, congestionCeiling + ceilingStep);
      lastCeilingDecayMs = now;
    }

    let rolledBack = false;
    let isDropWindow = false;

    if (
      windowCongestionEvents >= minCongEvents &&
      windowCongRate >= 0.08 &&
      (lastBackoffAtMs === 0 || now >= lastBackoffAtMs + 1500)
    ) {
      const prevLimit = currentLimit;
      const steppedJustNow = lastWindowLimit > 0 && prevLimit > lastWindowLimit;
      const safeTarget = steppedJustNow
        ? Math.min(Math.floor(prevLimit * 0.82), lastWindowLimit)
        : Math.floor(prevLimit * 0.82);
      currentLimit = Math.max(minLimit, safeTarget);
      congestionCeiling = Math.max(
        minLimit,
        Math.min(congestionCeiling, steppedJustNow ? Math.max(minLimit, lastWindowLimit) : Math.floor(prevLimit * 0.92))
      );
      inSlowStart = false;
      holdUntilMs = now + holdMs;
      lastBackoffAtMs = now;
      lastCeilingDecayMs = now;
      consecutiveDropWindows = 0;
      rolledBack = true;
      isDropWindow = true;
      notifyAllDownloads();
    } else if (utilized && windowCompletions >= 4) {
      const sameOrMoreStepDownloads = downloads.size >= lastWindowActiveDownloads;
      const steppedUp = sameOrMoreStepDownloads && lastWindowBps > 0 && currentLimit > lastWindowLimit;
      const bpsDroppedFromPrev = steppedUp && windowBps < lastWindowBps * 0.85;
      const perFlowDroppedFromPrev = steppedUp && lastWindowPerFlowBps > 0 && perFlowBps < lastWindowPerFlowBps * 0.72;
      const steppedUpDrop = bpsDroppedFromPrev && (perFlowDroppedFromPrev || windowCongRate >= 0.04);
      const sameOrMoreDownloads = downloads.size >= bestActiveDownloads;
      const perFlowDegraded = lastWindowPerFlowBps > 0 && perFlowBps < lastWindowPerFlowBps * 0.78;
      const belowBestCliff =
        sameOrMoreDownloads &&
        bestBps > 0 &&
        windowBps < bestBps * 0.72 &&
        currentLimit > bestLimit + 8 &&
        (perFlowDegraded || windowCongRate >= 0.04);

      if (steppedUpDrop || belowBestCliff) {
        const candidates = [currentLimit];
        if (lastWindowLimit > 0 && lastWindowLimit < currentLimit) {
          candidates.push(lastWindowLimit);
        }
        if (bestLimit > 0 && bestLimit < currentLimit) {
          candidates.push(bestLimit);
        }
        const rollbackTarget = Math.max(minLimit, Math.min(...candidates));
        currentLimit = Math.max(minLimit, Math.min(currentLimit, rollbackTarget));
        inSlowStart = false;
        holdUntilMs = now + holdMs;
        lastCeilingDecayMs = now;
        congestionCeiling = Math.max(minLimit, Math.min(congestionCeiling, currentLimit + 8));
        consecutiveDropWindows = 0;
        rolledBack = true;
        isDropWindow = true;
        notifyAllDownloads();
      } else if (steppedUp && windowBps < lastWindowBps * 0.90) {
        consecutiveDropWindows += 1;
        isDropWindow = true;
        if (consecutiveDropWindows >= 2) {
          const rollbackTarget = Math.max(minLimit, Math.min(lastWindowLimit, bestLimit > 0 ? bestLimit : lastWindowLimit));
          currentLimit = Math.max(minLimit, Math.min(currentLimit, rollbackTarget));
          inSlowStart = false;
          holdUntilMs = now + holdMs;
          lastCeilingDecayMs = now;
          congestionCeiling = Math.max(minLimit, Math.min(congestionCeiling, currentLimit + 8));
          consecutiveDropWindows = 0;
          rolledBack = true;
          notifyAllDownloads();
        }
      } else {
        consecutiveDropWindows = 0;
      }
    }

    if (!rolledBack && !isDropWindow && windowCongRate < 0.04 && windowCompletions >= 4) {
      if (bestBps > 0) {
        bestBps *= 0.94;
      }
      if (windowBps >= bestBps || (utilized && downloads.size < bestActiveDownloads)) {
        bestBps = windowBps;
        bestLimit = Math.max(minLimit, peakInFlightInWindow);
        bestActiveDownloads = downloads.size;
      }
    }

    if (
      !rolledBack &&
      !isDropWindow &&
      now >= holdUntilMs &&
      utilized &&
      windowCompletions >= 4 &&
      windowCongRate < 0.04 &&
      currentLimit < Math.min(maxLimit, congestionCeiling) &&
      (totalDesiredSlots === 0 || currentLimit < totalDesiredSlots)
    ) {
      const step = inSlowStart
        ? Math.max(16, Math.min(64, Math.round(currentLimit * 0.60)))
        : Math.max(6, Math.min(24, Math.round(currentLimit * 0.20)));
      const nextLimit = Math.min(maxLimit, congestionCeiling, currentLimit + step);
      if (nextLimit > currentLimit) {
        lastWindowBps = windowBps;
        lastWindowLimit = currentLimit;
        lastWindowPerFlowBps = perFlowBps;
        lastWindowActiveDownloads = downloads.size;
        currentLimit = nextLimit;
        notifyAllDownloads();
        pump();
      }
    } else if (!rolledBack && !isDropWindow && utilized && windowCompletions >= 4) {
      lastWindowBps = windowBps;
      lastWindowLimit = currentLimit;
      lastWindowPerFlowBps = perFlowBps;
      lastWindowActiveDownloads = downloads.size;
    }

    windowStartMs = now;
    windowBytes = 0;
    windowProgressBytes = 0;
    windowCompletions = 0;
    windowCongestionEvents = 0;
    peakInFlightInWindow = inFlight;
  };

  const recordProgressBytes = (bytes, now = Date.now()) => {
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (safeBytes <= 0) {
      return;
    }
    if (windowStartMs === 0) {
      windowStartMs = now;
    }
    windowProgressBytes += safeBytes;
  };

  const recordCompletion = (bytes, now = Date.now()) => {
    pruneRecent(now);
    recentCompletionTimestamps.push(now);
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    windowBytes += safeBytes;
    windowCompletions += 1;
    if (windowStartMs === 0) {
      windowStartMs = now;
    }
    const activeEvalWindowMs = inSlowStart ? slowStartEvalWindowMs : evalWindowMs;
    const windowElapsedMs = now - windowStartMs;
    if (windowElapsedMs >= activeEvalWindowMs && (windowCompletions >= 4 || windowElapsedMs >= Math.max(evalWindowMs, 2000))) {
      evaluateWindow(now);
    }
  };

  const recordCongestion = (proxyKey, _reason = '', now = Date.now()) => {
    pruneRecent(now);
    recentCongestionEvents.push({ ts: now, proxyKey: String(proxyKey || '') });
    windowCongestionEvents += 1;
    if (windowStartMs === 0) {
      windowStartMs = now;
    }

    const distinctProxies = new Set();
    for (let i = 0; i < recentCongestionEvents.length; i += 1) {
      distinctProxies.add(recentCongestionEvents[i].proxyKey || `#${i}`);
    }
    const distinctCount = distinctProxies.size;
    const totalRecent = recentCompletionTimestamps.length + recentCongestionEvents.length;
    const effectiveRecent = windowProgressBytes > 0
      ? Math.max(totalRecent, Math.ceil(inFlight * 0.4))
      : totalRecent;
    const eventRate = effectiveRecent > 0 ? recentCongestionEvents.length / effectiveRecent : 0;
    const distinctThreshold = Math.max(4, Math.min(12, Math.ceil(currentLimit * 0.10)));

    const severeBurst = distinctCount >= distinctThreshold && totalRecent >= 6 && eventRate >= 0.12;
    const zeroCompletionCliff = distinctCount >= 4 && recentCompletionTimestamps.length === 0 && windowProgressBytes === 0;

    if ((severeBurst || zeroCompletionCliff) && (lastBackoffAtMs === 0 || now >= lastBackoffAtMs + 1500)) {
      const prevLimit = currentLimit;
      const steppedJustNow = lastWindowLimit > 0 && prevLimit > lastWindowLimit;
      const cutFactor = zeroCompletionCliff ? 0.70 : 0.82;
      const ceilingFactor = zeroCompletionCliff ? 0.85 : 0.92;
      const targetLimit = steppedJustNow
        ? Math.min(Math.floor(prevLimit * cutFactor), lastWindowLimit)
        : Math.floor(prevLimit * cutFactor);
      inSlowStart = false;
      congestionCeiling = Math.max(
        minLimit,
        Math.min(congestionCeiling, steppedJustNow ? Math.max(minLimit, lastWindowLimit) : Math.floor(prevLimit * ceilingFactor))
      );
      currentLimit = Math.max(minLimit, targetLimit);
      holdUntilMs = now + holdMs;
      lastBackoffAtMs = now;
      lastCeilingDecayMs = now;
      consecutiveDropWindows = 0;
      recentCongestionEvents.length = 0;
      windowStartMs = now;
      windowBytes = 0;
      windowProgressBytes = 0;
      windowCompletions = 0;
      windowCongestionEvents = 0;
      peakInFlightInWindow = inFlight;
      notifyAllDownloads();
    } else if (now - windowStartMs >= evalWindowMs) {
      evaluateWindow(now);
    }
  };

  const isCongested = (now = Date.now()) => now < holdUntilMs;

  const getState = () => ({
    maxLimit,
    minLimit,
    initialLimit,
    currentLimit,
    effectiveGlobalLimit: getEffectiveGlobalLimit(),
    congestionCeiling,
    inFlight,
    queued: waiters.length,
    activeDownloads: downloads.size,
    totalDesiredSlots,
    holdUntilMs,
    inSlowStart,
  });

  const reset = () => {
    resetInternalState();
    lastIdleAtMs = 0;
    notifyAllDownloads();
    pump();
  };

  return {
    registerDownload,
    unregisterDownload,
    updateDesiredSlots,
    getEffectiveSlotsForDownload,
    acquire,
    tryAcquireBonus,
    recordProgressBytes,
    recordCompletion,
    recordCongestion,
    isCongested,
    getState,
    reset,
  };
}

const globalProxyFlowGovernor = createProxyFlowGovernor();
const proxyFlowGovernorsByManager = new WeakMap();

function getGlobalProxyFlowGovernor() {
  return globalProxyFlowGovernor;
}

function getProxyFlowGovernorForManager(proxyManager) {
  if (!proxyManager || typeof proxyManager !== 'object') {
    return globalProxyFlowGovernor;
  }
  let gov = proxyFlowGovernorsByManager.get(proxyManager);
  if (!gov) {
    gov = createProxyFlowGovernor();
    proxyFlowGovernorsByManager.set(proxyManager, gov);
  }
  return gov;
}

const sharedDirect509CooldownByManager = new WeakMap();

function getSharedDirect509State(proxyManager) {
  if (!proxyManager || typeof proxyManager !== 'object') {
    return null;
  }
  return sharedDirect509CooldownByManager.get(proxyManager) || null;
}

function markSharedDirect509(proxyManager, untilMs, burstAtMs = Date.now()) {
  if (!proxyManager || typeof proxyManager !== 'object' || !Number.isFinite(untilMs) || untilMs <= burstAtMs) {
    return;
  }
  const prev = sharedDirect509CooldownByManager.get(proxyManager);
  if (!prev) {
    sharedDirect509CooldownByManager.set(proxyManager, { burstAtMs, untilMs, probeInFlight: false });
  } else {
    if (untilMs > prev.untilMs) {
      prev.untilMs = untilMs;
    }
    if (burstAtMs > prev.burstAtMs) {
      prev.burstAtMs = burstAtMs;
    }
  }
}

function clearSharedDirect509(proxyManager) {
  if (proxyManager && typeof proxyManager === 'object') {
    sharedDirect509CooldownByManager.delete(proxyManager);
  }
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
  const agent = sharedDirectAgent;
  sharedDirectAgent = null;
  await Promise.all([rangeReader.close(), agent?.close().catch(() => {})]);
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

function computeAdaptiveProxyChunkSize({
  totalBytes,
  unassignedBytes,
  effectiveSlots,
  activeSlots = 0,
  bps = 0,
  isPrivate = false,
  isStreaming = true,
  recommendedChunkSize = 0,
}) {
  const isLargeFile = totalBytes >= 64 * 1024 * 1024;
  const isLargePrivateStreaming = isStreaming && isPrivate && isLargeFile;

  if (!isLargePrivateStreaming && unassignedBytes <= TAIL_FINAL_SLICE_BYTES) {
    return CHUNK_512_KIB;
  }

  const safeSlots = Math.max(1, Number(effectiveSlots) || 1);
  const tailDivisor = isLargePrivateStreaming
    ? Math.max(4, Math.min(safeSlots, Math.max(Number(activeSlots) || 0, Math.min(safeSlots, 12))))
    : safeSlots;
  const fairShare = unassignedBytes / tailDivisor;

  let tailCap;
  if (isLargePrivateStreaming) {
    if (fairShare >= 32 * 1024 * 1024 && totalBytes >= 256 * 1024 * 1024) {
      tailCap = CHUNK_64_MIB;
    } else if (fairShare >= 16 * 1024 * 1024) {
      tailCap = CHUNK_32_MIB;
    } else if (fairShare >= 8 * 1024 * 1024) {
      tailCap = CHUNK_16_MIB;
    } else if (fairShare >= 4 * 1024 * 1024) {
      tailCap = CHUNK_8_MIB;
    } else if (fairShare >= 2 * 1024 * 1024) {
      tailCap = CHUNK_4_MIB;
    } else if (fairShare >= 1024 * 1024) {
      tailCap = CHUNK_2_MIB;
    } else {
      tailCap = CHUNK_1_MIB;
    }
    const fastOrUnmeasured = bps === 0 || bps >= TIER1_BPS_THRESHOLD;
    if (fastOrUnmeasured) {
      if (unassignedBytes > 16 * 1024 * 1024) {
        tailCap = Math.max(tailCap, CHUNK_4_MIB);
      } else if (unassignedBytes > 4 * 1024 * 1024) {
        tailCap = Math.max(tailCap, CHUNK_2_MIB);
      } else if (unassignedBytes > 1024 * 1024) {
        tailCap = Math.max(tailCap, CHUNK_1_MIB);
      }
    } else if (unassignedBytes > 4 * 1024 * 1024) {
      tailCap = Math.max(tailCap, CHUNK_1_MIB);
    }
  } else if (fairShare >= 24 * 1024 * 1024) {
    tailCap = CHUNK_32_MIB;
  } else if (fairShare >= 12 * 1024 * 1024) {
    tailCap = CHUNK_16_MIB;
  } else if (fairShare >= 6 * 1024 * 1024) {
    tailCap = CHUNK_8_MIB;
  } else if (fairShare >= 3 * 1024 * 1024) {
    tailCap = CHUNK_4_MIB;
  } else if (fairShare >= 1536 * 1024) {
    tailCap = CHUNK_2_MIB;
  } else if (fairShare >= 768 * 1024) {
    tailCap = CHUNK_1_MIB;
  } else {
    tailCap = CHUNK_512_KIB;
  }

  let tierSize;
  if (bps > 0 && bps < SLOW_PROXY_BPS_THRESHOLD) {
    tierSize = CHUNK_512_KIB;
  } else if (bps >= ULTRA_FAST_PROXY_BPS_THRESHOLD) {
    if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024) {
      tierSize = CHUNK_64_MIB;
    } else if (isStreaming && isPrivate && totalBytes >= 128 * 1024 * 1024) {
      tierSize = CHUNK_32_MIB;
    } else if (isStreaming && totalBytes >= 64 * 1024 * 1024) {
      tierSize = CHUNK_16_MIB;
    } else if (totalBytes >= 32 * 1024 * 1024) {
      tierSize = CHUNK_4_MIB;
    } else {
      tierSize = CHUNK_2_MIB;
    }
  } else if (bps >= TIER0_BPS_THRESHOLD) {
    if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024 && bps >= 10 * 1024 * 1024) {
      tierSize = CHUNK_64_MIB;
    } else if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024) {
      tierSize = CHUNK_32_MIB;
    } else if (isStreaming && totalBytes >= 64 * 1024 * 1024) {
      tierSize = CHUNK_16_MIB;
    } else if (totalBytes >= 32 * 1024 * 1024) {
      tierSize = CHUNK_4_MIB;
    } else {
      tierSize = CHUNK_2_MIB;
    }
  } else if (bps >= TIER1_BPS_THRESHOLD) {
    if (isStreaming && isPrivate && totalBytes >= 256 * 1024 * 1024 && bps >= 5 * 1024 * 1024) {
      tierSize = CHUNK_32_MIB;
    } else if (isStreaming && isPrivate && totalBytes >= 64 * 1024 * 1024) {
      tierSize = CHUNK_16_MIB;
    } else {
      tierSize = CHUNK_2_MIB;
    }
  } else if (isStreaming && isPrivate && totalBytes >= 64 * 1024 * 1024) {
    tierSize = CHUNK_16_MIB;
  } else {
    tierSize = CHUNK_1_MIB;
  }

  if (Number.isFinite(recommendedChunkSize) && recommendedChunkSize >= CHUNK_512_KIB) {
    if (isLargePrivateStreaming) {
      tierSize = Math.max(tierSize, align16Floor(recommendedChunkSize));
    } else {
      tierSize = align16Floor(recommendedChunkSize);
    }
  }

  if (!isStreaming) {
    tierSize = Math.min(tierSize, CHUNK_4_MIB);
  }
  return align16Floor(Math.min(tierSize, tailCap));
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

async function writeAllBuffersAt(fileHandle, buffers, totalLength, position) {
  if (buffers.length === 1) {
    return writeAllAt(fileHandle, buffers[0], 0, totalLength, position);
  }
  const hasCustomWrite = Object.prototype.hasOwnProperty.call(fileHandle, 'write');
  if (typeof fileHandle.writev !== 'function' || hasCustomWrite) {
    let pos = position;
    for (let i = 0; i < buffers.length; i += 1) {
      const buf = buffers[i];
      if (buf.length > 0) {
        await writeAllAt(fileHandle, buf, 0, buf.length, pos);
        pos += buf.length;
      }
    }
    return;
  }
  return globalDiskWriteLimiter.run(async () => {
    try {
      let written = 0;
      let bufIdx = 0;
      let bufOff = 0;
      while (written < totalLength) {
        const view = [];
        for (let i = bufIdx; i < buffers.length; i += 1) {
          const b = buffers[i];
          const start = i === bufIdx ? bufOff : 0;
          if (start < b.length) {
            view.push(start === 0 ? b : b.subarray(start));
          }
        }
        if (view.length === 0) {
          break;
        }
        const res = await fileHandle.writev(view, position + written);
        if (!res || res.bytesWritten <= 0) {
          const shortErr = new Error(`Short file write at offset ${position + written}`);
          shortErr.code = 'ESHORTWRITE';
          shortErr.isDiskWriteError = true;
          throw shortErr;
        }
        let advance = res.bytesWritten;
        written += advance;
        while (advance > 0 && bufIdx < buffers.length) {
          const avail = buffers[bufIdx].length - bufOff;
          if (advance >= avail) {
            advance -= avail;
            bufIdx += 1;
            bufOff = 0;
          } else {
            bufOff += advance;
            advance = 0;
          }
        }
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

async function setNtfsSparseFlag(partPath, timeoutMs) {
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
      const guardTimer = setTimeout(() => finish(false), timeoutMs + 500);
      if (typeof guardTimer.unref === 'function') {
        guardTimer.unref();
      }
      sparseWorkerPending.set(reqId, finish);
      try {
        worker.postMessage({ id: reqId, partPath, timeoutMs });
      } catch {
        finish(false);
      }
    });
  } catch {
    try {
      await execFileAsync('fsutil.exe', ['sparse', 'setflag', partPath], {
        windowsHide: true,
        timeout: timeoutMs,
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

const sparseFileSlots = new Semaphore(2);

async function prepareSparsePart(handle, partPath, totalBytes, signal, mark = setNtfsSparseFlag) {
  const start = performance.now();
  try {
    await sparseFileSlots.acquire(signal);
  } catch {
    return;
  }
  try {
    const timeoutMs = SPARSE_FSUTIL_TIMEOUT_MS - Math.floor(performance.now() - start);
    if (signal?.aborted || timeoutMs <= 0) return;
    if (await mark(partPath, timeoutMs) && !signal?.aborted) await handle.truncate(totalBytes);
  } catch {
  } finally {
    sparseFileSlots.release();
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
    await prepareSparsePart(handle, partPath, totalBytes, signal);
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

const prewarmedGUrlCache = new Map();

function getPrewarmGUrlCacheKey(meta) {
  if (!meta || !meta.nodeId) {
    return '';
  }
  return `${meta.folderId || ''}:${meta.nodeId}`;
}

function prunePrewarmedGUrlCache(now = Date.now()) {
  for (const [key, entry] of prewarmedGUrlCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      prewarmedGUrlCache.delete(key);
    }
  }
  while (prewarmedGUrlCache.size > PREWARM_GURL_CACHE_MAX) {
    const oldestKey = prewarmedGUrlCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    prewarmedGUrlCache.delete(oldestKey);
  }
}

function normalizePrefetchedGUrls(rawList, fallbackSize = 0) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return null;
  }
  const urls = [];
  const seen = new Set();
  let validCount = 0;
  let resolvedSize = Number.isFinite(Number(fallbackSize)) && Number(fallbackSize) > 0
    ? Math.floor(Number(fallbackSize))
    : 0;
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    let url = '';
    let itemSize = 0;
    if (typeof item === 'string') {
      url = item.trim();
    } else if (item && typeof item === 'object') {
      url = typeof item.downloadUrl === 'string'
        ? item.downloadUrl.trim()
        : typeof item.url === 'string'
          ? item.url.trim()
          : '';
      itemSize = Number(item.size || item.fileSize || 0);
    }
    if (!url) {
      continue;
    }
    validCount += 1;
    if (Number.isFinite(itemSize) && itemSize > 0 && resolvedSize === 0) {
      resolvedSize = Math.floor(itemSize);
    }
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  if (urls.length === 0) {
    return null;
  }
  return {
    urls,
    size: resolvedSize,
    staticMode: validCount >= 2 && urls.length === 1,
  };
}

function clearPrewarmedGUrlCache(metaOrKey = null) {
  if (!metaOrKey) {
    prewarmedGUrlCache.clear();
    return;
  }
  const key = typeof metaOrKey === 'string' ? metaOrKey : getPrewarmGUrlCacheKey(metaOrKey);
  if (key) {
    prewarmedGUrlCache.delete(key);
  }
}

function takePrewarmedGUrlEntry(meta, now = Date.now()) {
  const key = getPrewarmGUrlCacheKey(meta);
  if (!key) {
    return null;
  }
  const entry = prewarmedGUrlCache.get(key);
  if (!entry) {
    return null;
  }
  prewarmedGUrlCache.delete(key);
  if (entry.expiresAt <= now || !Array.isArray(entry.urls) || entry.urls.length === 0) {
    return null;
  }
  return entry;
}

async function prewarmMegaDownloadUrls(meta, options = {}) {
  if (!meta || !meta.nodeId) {
    return { urls: [], size: Math.max(0, Number(meta && meta.fileSize) || 0), staticMode: false };
  }
  const signal = options.signal || null;
  if (signal && signal.aborted) {
    throw signal.reason || createAbortError();
  }
  const count = Math.min(MAX_GURL_TOKEN_POOL_SIZE, Math.max(1, Math.floor(Number(options.count) || 2)));
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : PREWARM_GURL_TTL_MS;
  const customFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  const fetchFn = customFetchImpl || globalThis.fetch;
  const requestDownloadUrlFn = options.requestDownloadUrlImpl || requestMegaDownloadUrl;
  const proxyManager = options.proxyManager || null;
  const smartProxyEnabled = options.smartProxyEnabled !== false;

  const fetchOne = async () => {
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
      if (smartProxyEnabled && proxyManager && isMegaOverQuotaApiError(err)) {
        if (typeof proxyManager.ensureLoaded === 'function') {
          await proxyManager.ensureLoaded(signal);
        }
        if (typeof proxyManager.postMegaApiViaProxy === 'function') {
          return requestDownloadUrlViaProxy(meta, proxyManager, {
            signal,
            apiBaseUrl: options.apiBaseUrl,
          });
        }
      }
      throw err;
    }
  };

  const results = await Promise.allSettled(Array.from({ length: count }, () => fetchOne()));
  const rawItems = [];
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].status === 'fulfilled' && results[i].value && results[i].value.downloadUrl) {
      rawItems.push(results[i].value);
    }
  }
  if (signal && signal.aborted) {
    throw signal.reason || createAbortError();
  }
  const normalized = normalizePrefetchedGUrls(rawItems, Number(meta.fileSize) || 0);
  if (!normalized) {
    return { urls: [], size: Math.max(0, Number(meta.fileSize) || 0), staticMode: false };
  }
  const canCache = !options.requestDownloadUrlImpl && !customFetchImpl && options.cache !== false;
  const cacheKey = getPrewarmGUrlCacheKey(meta);
  if (canCache && cacheKey) {
    const now = Date.now();
    prunePrewarmedGUrlCache(now);
    prewarmedGUrlCache.delete(cacheKey);
    prewarmedGUrlCache.set(cacheKey, {
      urls: normalized.urls.slice(),
      size: normalized.size,
      staticMode: normalized.staticMode,
      expiresAt: now + ttlMs,
    });
  }
  return normalized;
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
  writeSlices,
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
  let pendingDecodedBufs = [];
  let pendingDecodedLen = 0;
  let pendingDecodedPos = chunk.start;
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
  const decoded = isDecodedRange(bodyStream);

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

  const flushPendingDecoded = () => {
    if (pendingDecodedBufs.length === 0) {
      return;
    }
    const bufs = pendingDecodedBufs;
    const len = pendingDecodedLen;
    const filePos = pendingDecodedPos;
    const count = bufs.length;
    pendingDecodedBufs = [];
    pendingDecodedLen = 0;
    pendingDecodedPos = filePos + len;
    lastFlushMs = Date.now();

    writeChain = writeChain.then(async () => {
      try {
        if (fatalDiskErr || pipelineErr || (externalSignal && externalSignal.aborted) || shouldStopRun()) {
          return;
        }
        activeDiskWrites += 1;
        syncIdlePauseState();
        try {
          if (typeof writeSlices === 'function' && bufs.length > 1) {
            await writeSlices(bufs, len, filePos);
          } else {
            let pos = filePos;
            for (let i = 0; i < bufs.length; i += 1) {
              const b = bufs[i];
              if (b.length > 0) {
                await writeSlice(b, 0, b.length, pos);
                pos += b.length;
              }
            }
          }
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
        inFlightBuffers = Math.max(0, inFlightBuffers - count);
        globalStreamInFlightBytes = Math.max(0, globalStreamInFlightBytes - len);
        tryResumeFromBackpressure(Boolean(fatalDiskErr || pipelineErr));
        wakeGloballyPausedStreams();
      }
    });
  };

  const applyBackpressureIfNeeded = () => {
    if (!streamReading || !canPauseStream || backpressurePaused) {
      return;
    }
    if (shouldBackpressurePause()) {
      flushPendingDecoded();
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
    flushPendingDecoded();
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

  const releasePendingDecoded = () => {
    if (pendingDecodedBufs.length === 0) {
      return;
    }
    const count = pendingDecodedBufs.length;
    const len = pendingDecodedLen;
    pendingDecodedBufs = [];
    pendingDecodedLen = 0;
    inFlightBuffers = Math.max(0, inFlightBuffers - count);
    globalStreamInFlightBytes = Math.max(0, globalStreamInFlightBytes - len);
    tryResumeFromBackpressure(Boolean(fatalDiskErr || pipelineErr));
    wakeGloballyPausedStreams();
  };

  const dispatchBuffer = (ab, len, filePos) => {
    if (len <= 0) {
      sharedCryptoArrayBufferPool.release(ab);
      return;
    }
    const trackedBytes = ab.byteLength;
    inFlightBuffers += 1;
    globalStreamInFlightBytes += trackedBytes;
    applyBackpressureIfNeeded();

    const decryptPromise = decoded ? null : decryptArrayBufferViaPool(ab, len, fileKey16, nonce8, filePos);
    decryptPromise?.catch(noop);
    writeChain = writeChain.then(async () => {
      let decryptedAb = null;
      try {
        try {
          if (decryptPromise) decryptedAb = await decryptPromise;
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
        const plainBuf = decoded ? ab : Buffer.from(decryptedAb, 0, len);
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
        if (decryptedAb) sharedCryptoArrayBufferPool.release(decryptedAb);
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

  const appendBytes = (cipherBuf) => {
    if (decoded) {
      if (pendingDecodedBufs.length === 0) {
        pendingDecodedPos = bufferFilePos;
      }
      pendingDecodedBufs.push(cipherBuf);
      pendingDecodedLen += cipherBuf.length;
      bufferFilePos += cipherBuf.length;
      inFlightBuffers += 1;
      globalStreamInFlightBytes += cipherBuf.length;
      const needsBackpressure = shouldBackpressurePause();
      if (
        needsBackpressure ||
        pendingDecodedLen >= DECODED_WRITE_COALESCE_BYTES ||
        Date.now() - lastFlushMs >= DECODED_WRITE_FLUSH_INTERVAL_MS
      ) {
        flushPendingDecoded();
      }
      if (needsBackpressure) {
        applyBackpressureIfNeeded();
      }
      return;
    }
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
          appendBytes(cipherBuf);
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
            appendBytes(cipherBuf);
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
      releasePendingDecoded();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      throw (externalSignal && externalSignal.reason) || createAbortError();
    }
    if (stopReason === 'stop' || shouldStopRun()) {
      releasePendingDecoded();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'stop', writtenInSeg };
    }
    if (stopReason === 'length-mismatch') {
      releasePendingDecoded();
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
      flushPendingDecoded();
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'switch-proxy', writtenInSeg };
    }
    if (!streamErr && !fatalDiskErr && !pipelineErr && receivedInSeg === chunk.size) {
      flushPendingDecoded();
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
      releasePendingDecoded();
      releaseCurrentBuffer();
      await writeChain;
      throw fatalDiskErr;
    }

    const err = streamErr || pipelineErr;
    if (err) {
      if (err.isDiskWriteError) {
        releasePendingDecoded();
        releaseCurrentBuffer();
        await writeChain;
        throw err;
      }
      if (err.status === 509 || err.statusCode === 509 || err.code === 'MEGA_BANDWIDTH_EXCEEDED') {
        flushPendingDecoded();
        flushBufferedAligned();
        releaseCurrentBuffer();
        await writeChain;
        if (fatalDiskErr) {
          throw fatalDiskErr;
        }
        return { status: 'hit-509', writtenInSeg };
      }
      if (shouldAbortForProxy()) {
        flushPendingDecoded();
        flushBufferedAligned();
        releaseCurrentBuffer();
        await writeChain;
        if (fatalDiskErr) {
          throw fatalDiskErr;
        }
        return { status: 'switch-proxy', writtenInSeg };
      }
      flushPendingDecoded();
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'error', error: err, writtenInSeg };
    }

    if (shouldAbortForProxy()) {
      flushPendingDecoded();
      flushBufferedAligned();
      releaseCurrentBuffer();
      await writeChain;
      if (fatalDiskErr) {
        throw fatalDiskErr;
      }
      return { status: 'switch-proxy', writtenInSeg };
    }
    flushPendingDecoded();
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
    releasePendingDecoded();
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
        verifiedOnDisk: true,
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
  let proxyWorkLinked = createLinkedController(runSignal);
  const bgExpandLinked = createLinkedController(runSignal);
  const abortProxyWorkWaiters = (reason = 'Proxy work completed') => {
    if (proxyWorkLinked && !proxyWorkLinked.controller.signal.aborted) {
      proxyWorkLinked.controller.abort(createAbortError(reason));
    }
  };
  downloadSlotRegSeq += 1;
  const downloadSlotRegId = `mega-dl-${downloadSlotRegSeq}`;
  let registeredProxyManager = null;
  let registeredProxySlots = 0;
  let lastReportedDesiredSlots = 0;
  let activeFlowGovernor = options.proxyFlowGovernor || null;
  let registeredFlowGovernor = null;
  let onTokenAdded = null;
  let onGovernorSlotsChanged = null;

  const getFlowGovernor = () => {
    if (!activeFlowGovernor) {
      activeFlowGovernor = getProxyFlowGovernorForManager(activeProxyManager);
    }
    return activeFlowGovernor;
  };

  const unregisterRegisteredProxySlots = () => {
    if (registeredProxyManager && registeredProxySlots > 0) {
      if (typeof registeredProxyManager.unregisterActiveDownloadSlots === 'function') {
        registeredProxyManager.unregisterActiveDownloadSlots(downloadSlotRegId);
      }
      registeredProxyManager = null;
      registeredProxySlots = 0;
    }
    if (registeredFlowGovernor) {
      registeredFlowGovernor.unregisterDownload(downloadSlotRegId);
      registeredFlowGovernor = null;
    }
  };

  const ensureProxyManagerLoaded = async () => {
    if (!activeProxyManager) {
      activeProxyManager = new MegaSmartProxyManager({
        fetchImpl: fetchFn,
      });
      ownsProxyManager = true;
    }
    if (activeProxyManager instanceof MegaSmartProxyManager) activeProxyManager.transferReader = rangeReader;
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
    const explicitPrefetched = normalizePrefetchedGUrls(options.prefetchedGUrls, Number(meta.fileSize) || 0);
    const cachedPrefetched =
      !explicitPrefetched &&
      !options.requestDownloadUrlImpl &&
      !customFetchImpl &&
      options.usePrewarmedGUrlCache !== false
        ? takePrewarmedGUrlEntry(meta)
        : null;
    const prefetchedSeed = explicitPrefetched || cachedPrefetched;

    const gInfo = prefetchedSeed
      ? {
        downloadUrl: prefetchedSeed.urls[0],
        size: prefetchedSeed.size || Math.max(0, Number(meta.fileSize) || 0),
        fileName: meta.fileName || '',
      }
      : await resolveDownloadUrlWithProxyFallback(externalSignal);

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
          tailDraining: false,
        });
      }
      return {
        filePath: destPath,
        fileSize: 0,
        stage: zeroStage,
        mode: zeroMode,
        stagesUsed: [zeroStage],
        verifiedOnDisk: true,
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
    if (prefetchedSeed && Array.isArray(prefetchedSeed.urls)) {
      for (let i = 1; i < prefetchedSeed.urls.length && gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE; i += 1) {
        const extraUrl = prefetchedSeed.urls[i];
        if (extraUrl && !seenGUrls.has(extraUrl)) {
          seenGUrls.add(extraUrl);
          gUrlTokens.push(createTokenEntry(extraUrl));
        }
      }
    }
    let staticGUrlMode = Boolean(prefetchedSeed && prefetchedSeed.staticMode);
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
        clearPrewarmedGUrlCache(meta);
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

    const shared509AtStart =
      (downloadMode === 'auto' || downloadMode === 'hybrid') &&
      smartProxyEnabled &&
      activeProxyManager &&
      recheck509WindowMs > 0
        ? getSharedDirect509State(activeProxyManager)
        : null;
    const shared509ActiveAtStart = Boolean(
      shared509AtStart &&
      Date.now() < shared509AtStart.untilMs &&
      !(downloadMode === 'auto' && canUseRealDebrid)
    );

    let directLaneActive = downloadMode !== 'proxy-swarm' && !shared509ActiveAtStart;
    let proxyLaneActive = downloadMode === 'proxy-swarm' || downloadMode === 'hybrid' || shared509ActiveAtStart;
    let activeMode = (downloadMode === 'proxy-swarm' || shared509ActiveAtStart)
      ? 'proxy-swarm'
      : downloadMode === 'hybrid'
        ? 'hybrid'
        : 'direct';
    let finalStage = (downloadMode === 'proxy-swarm' || shared509ActiveAtStart)
      ? 'smart-proxy'
      : downloadMode === 'hybrid'
        ? 'hybrid'
        : 'direct';

    let downloadedBytes = 0;
    let lastProgressEmitMs = 0;
    let finalProgressEmitted = false;
    let tailDrainingSignaled = false;
    const startMs = Date.now();
    const speedSamples = [{ ts: startMs, bytes: 0 }];

    let burst509Timestamp = shared509ActiveAtStart
      ? shared509AtStart.burstAtMs
      : activeMode === 'proxy-swarm'
        ? Date.now()
        : 0;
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

    const computeTailDraining = () => {
      if (totalBytes < TAIL_DRAIN_MIN_FILE_BYTES) {
        return false;
      }
      if (downloadedBytes >= totalBytes) {
        return true;
      }
      const remaining = totalBytes - downloadedBytes;
      const maxRem = Math.min(TAIL_DRAIN_MAX_REMAINING_BYTES, Math.floor(totalBytes * 0.15));
      return byteRangeQueue.isEmpty() && remaining <= maxRem && inFlightTasks.size <= 4;
    };

    const emitProgress = (force = false) => {
      if (!onProgress) {
        return;
      }
      const now = Date.now();
      const isComplete = downloadedBytes >= totalBytes;
      const tailDraining = tailDrainingSignaled || computeTailDraining();
      const tailTransition = tailDraining && !tailDrainingSignaled;
      if (!force && isComplete && finalProgressEmitted) {
        return;
      }
      if (
        !force &&
        !isComplete &&
        !tailTransition &&
        lastProgressEmitMs > 0 &&
        now - lastProgressEmitMs < PROGRESS_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastProgressEmitMs = now;
      if (isComplete) {
        finalProgressEmitted = true;
      }
      if (tailDraining) {
        tailDrainingSignaled = true;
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
        tailDraining,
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

    const commitAndWritePlainSlices = async (buffers, totalLength, filePosition, lane) => {
      if (!Array.isArray(buffers) || buffers.length === 0 || totalLength <= 0) {
        return 0;
      }
      if (buffers.length === 1) {
        return commitAndWritePlainSlice(buffers[0], 0, totalLength, filePosition, lane);
      }
      const claimedSlices = committedGuard.claimUncommittedSlices(filePosition, filePosition + totalLength - 1);
      if (claimedSlices.length === 0) {
        return 0;
      }
      let committedNow = 0;
      let writtenSliceCount = 0;
      const writeOp = (async () => {
        for (let i = 0; i < claimedSlices.length; i += 1) {
          const slice = claimedSlices[i];
          const sliceLen = slice.end - slice.start + 1;
          const sliceStartOff = slice.start - filePosition;
          const sliceEndOff = sliceStartOff + sliceLen;
          const sliceBufs = [];
          let cursor = 0;
          for (let j = 0; j < buffers.length && cursor < sliceEndOff; j += 1) {
            const b = buffers[j];
            const nextCursor = cursor + b.length;
            if (nextCursor > sliceStartOff) {
              const subStart = Math.max(0, sliceStartOff - cursor);
              const subEnd = Math.min(b.length, sliceEndOff - cursor);
              if (subEnd > subStart) {
                sliceBufs.push(subStart === 0 && subEnd === b.length ? b : b.subarray(subStart, subEnd));
              }
            }
            cursor = nextCursor;
          }
          await writeAllBuffersAt(fileHandle, sliceBufs, sliceLen, slice.start);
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

    const getEffectiveFileProxySlots = () => {
      if (!proxyLaneActive) {
        return proxySlotsTarget;
      }
      if (registeredFlowGovernor) {
        const govSlots = Number(registeredFlowGovernor.getEffectiveSlotsForDownload(downloadSlotRegId)) || 0;
        if (govSlots > 0) {
          return Math.max(1, Math.min(proxySlotsTarget, govSlots));
        }
      }
      return proxySlotsTarget;
    };

    const getAdaptiveProxyChunkSize = (proxy) => {
      if (explicitProxyChunkSize) {
        return align16Floor(explicitProxyChunkSize);
      }
      if (explicitChunkSize) {
        return align16Floor(Math.min(DEFAULT_PROXY_CHUNK_SIZE_BYTES, explicitChunkSize));
      }
      const unassignedBytes = byteRangeQueue.getRemainingBytes();
      const effectiveSlots = getEffectiveFileProxySlots();
      const bps = proxy ? getProxyEstimatedBps(proxy.key) : 0;
      const isPrivate = Boolean(proxy && proxy.tier === 'private');
      const isStreaming = canUseStreamingProxy();
      const tailThreshold = Math.min(effectiveSlots * CHUNK_2_MIB, TAIL_THRESHOLD_MAX_BYTES);
      let recommendedChunkSize = 0;
      if (proxy && activeProxyManager && typeof activeProxyManager.getRecommendedChunkSize === 'function') {
        try {
          recommendedChunkSize = Number(activeProxyManager.getRecommendedChunkSize(proxy.key, {
            isTail: unassignedBytes <= tailThreshold,
            fileSize: totalBytes,
            unassignedBytes,
            activeSlots: effectiveSlots,
          })) || 0;
        } catch {}
      }
      return computeAdaptiveProxyChunkSize({
        totalBytes,
        unassignedBytes,
        effectiveSlots,
        activeSlots: activeProxySlots,
        bps,
        isPrivate,
        isStreaming,
        recommendedChunkSize,
      });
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
      if (unassignedBytes <= Math.min((hybridDirectConcurrency + getEffectiveFileProxySlots()) * CHUNK_2_MIB, TAIL_THRESHOLD_MAX_BYTES)) {
        return CHUNK_1_MIB;
      }
      return Math.min(directChunkSizeBytes, CHUNK_8_MIB);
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

    const syncManagerRegisteredSlots = (slotsToReport) => {
      const normalized = Math.max(0, Math.floor(Number(slotsToReport) || 0));
      if (normalized > 0 && activeProxyManager && typeof activeProxyManager.registerActiveDownloadSlots === 'function') {
        if (registeredProxyManager && registeredProxyManager !== activeProxyManager) {
          if (typeof registeredProxyManager.unregisterActiveDownloadSlots === 'function') {
            registeredProxyManager.unregisterActiveDownloadSlots(downloadSlotRegId);
          }
          registeredProxyManager = null;
          registeredProxySlots = 0;
        }
        registeredProxyManager = activeProxyManager;
        if (registeredProxySlots !== normalized) {
          registeredProxySlots = normalized;
          activeProxyManager.registerActiveDownloadSlots(downloadSlotRegId, normalized);
        }
      } else if (registeredProxyManager && registeredProxySlots > 0) {
        if (typeof registeredProxyManager.unregisterActiveDownloadSlots === 'function') {
          registeredProxyManager.unregisterActiveDownloadSlots(downloadSlotRegId);
        }
        registeredProxyManager = null;
        registeredProxySlots = 0;
      }
    };

    const handleGovernorSlotsUpdate = (nextSlots) => {
      if (!proxyLaneActive || fatalError || rdSucceeded || completed) {
        return;
      }
      syncManagerRegisteredSlots(nextSlots);
      if (typeof onGovernorSlotsChanged === 'function') {
        onGovernorSlotsChanged(nextSlots);
      }
    };

    const syncRegisteredProxySlots = () => {
      const desired = proxyLaneActive && !fatalError && !rdSucceeded ? proxySlotsTarget : 0;
      lastReportedDesiredSlots = desired;
      if (desired > 0) {
        const gov = getFlowGovernor();
        if (registeredFlowGovernor && registeredFlowGovernor !== gov) {
          registeredFlowGovernor.unregisterDownload(downloadSlotRegId);
          registeredFlowGovernor = null;
        }
        registeredFlowGovernor = gov;
        const effectiveSlots = gov.registerDownload(downloadSlotRegId, desired, handleGovernorSlotsUpdate);
        syncManagerRegisteredSlots(effectiveSlots);
      } else {
        unregisterRegisteredProxySlots();
      }
    };

    const syncTailDesiredSlots = () => {
      if (!proxyLaneActive || !registeredFlowGovernor || fatalError || rdSucceeded || completed) {
        return;
      }
      if (!byteRangeQueue.isEmpty()) {
        if (lastReportedDesiredSlots < proxySlotsTarget && typeof registeredFlowGovernor.updateDesiredSlots === 'function') {
          lastReportedDesiredSlots = proxySlotsTarget;
          const restored = registeredFlowGovernor.updateDesiredSlots(downloadSlotRegId, proxySlotsTarget);
          syncManagerRegisteredSlots(restored);
        }
        return;
      }
      const remainingNeeded = Math.max(1, Math.min(proxySlotsTarget, inFlightTasks.size + 2));
      if (remainingNeeded < lastReportedDesiredSlots && typeof registeredFlowGovernor.updateDesiredSlots === 'function') {
        lastReportedDesiredSlots = remainingNeeded;
        const nextSlots = registeredFlowGovernor.updateDesiredSlots(downloadSlotRegId, remainingNeeded);
        syncManagerRegisteredSlots(nextSlots);
      }
    };

    const getEffectiveTotalActiveSlots = () => {
      if (activeProxyManager && typeof activeProxyManager.getTotalActiveDownloadSlots === 'function') {
        const globalSlots = Number(activeProxyManager.getTotalActiveDownloadSlots()) || 0;
        if (globalSlots > 0) {
          return globalSlots;
        }
      }
      if (registeredFlowGovernor) {
        const govState = registeredFlowGovernor.getState();
        if (govState && govState.effectiveGlobalLimit > 0) {
          return govState.effectiveGlobalLimit;
        }
      }
      return getEffectiveFileProxySlots();
    };

    if (downloadMode === 'proxy-swarm' || (downloadMode === 'auto' && shared509ActiveAtStart)) {
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
      syncRegisteredProxySlots();
      await expandGUrlPool(getEffectiveFileProxySlots(), { minReadyTokens: 2 });
      triggerProxyPrewarm();
      await waitForProxyWarmup();
      if (isProxyAuthFastFailTriggered()) {
        emitProgress(true);
        throw createProxyAuthError();
      }
    } else if (downloadMode === 'hybrid') {
      if (!shared509ActiveAtStart) {
        recordStage('direct');
      }
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
      if (isProxyAuthFastFailTriggered()) {
        proxyLaneActive = false;
        syncRegisteredProxySlots();
        hybridProxyLaneError = createProxyAuthError();
        if (shared509ActiveAtStart) {
          emitProgress(true);
          throw hybridProxyLaneError;
        }
        activeMode = 'direct';
        finalStage = 'direct';
      } else {
        syncRegisteredProxySlots();
        await expandGUrlPool(
          getEffectiveFileProxySlots() + (directLaneActive ? hybridDirectConcurrency : 0),
          { minReadyTokens: 2 }
        );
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
      if (slices.length > 0) {
        syncTailDesiredSlots();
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
      syncTailDesiredSlots();
      if (totalBytes >= TAIL_DRAIN_MIN_FILE_BYTES && !tailDrainingSignaled && computeTailDraining()) {
        emitProgress(false);
      }
      if (byteRangeQueue.isEmpty() && inFlightTasks.size === 0) {
        abortProxyWorkWaiters('All chunks settled');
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
      if (proxyWorkLinked.controller.signal.aborted) {
        proxyWorkLinked.cleanup();
        proxyWorkLinked = createLinkedController(runSignal);
      }
      activeMode = 'proxy-swarm';
      finalStage = 'smart-proxy';
      recordStage('smart-proxy');
      syncRegisteredProxySlots();
      directModeLinked.controller.abort(createAbortError('Switching to SmartProxy'));
      await expandGUrlPool(getEffectiveFileProxySlots(), { minReadyTokens: 2 });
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

    const dropHybridDirectLane = (is509 = false) => {
      if (!directLaneActive) {
        return;
      }
      directLaneActive = false;
      burst509Timestamp = Date.now();
      if (is509 && recheck509WindowMs > 0 && activeProxyManager) {
        markSharedDirect509(activeProxyManager, burst509Timestamp + recheck509WindowMs, burst509Timestamp);
      }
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
        dropHybridDirectLane(true);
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
        if (recheck509WindowMs > 0 && activeProxyManager) {
          markSharedDirect509(activeProxyManager, burst509Timestamp + recheck509WindowMs, burst509Timestamp);
        }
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

        const switched = await switchToSmartProxy();
        if (recheck509WindowMs > 0 && activeProxyManager) {
          markSharedDirect509(activeProxyManager, burst509Timestamp + recheck509WindowMs, burst509Timestamp);
        }
        return switched;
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
        dropHybridDirectLane(false);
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
          const signal = reqLinked.controller.signal;
          let res;
          if (useLenient) {
            res = await openLenientDirectRequest(chunkUrl, signal);
          } else if (chunk.size >= PROXY_STREAM_WRITE_BUF_BYTES) {
            res = await rangeReader.read(chunkUrl, {
              signal, reset: attemptOpts.reset, key: fileKey16,
              iv: ivForOffset(nonce8, chunk.start), skip: chunk.start % 16
            });
          }
          if (!res) {
            res = await undiciRequest(chunkUrl, {
              method: 'GET',
              dispatcher: getDirectAgent(),
              signal,
              ...(attemptOpts.reset ? { reset: true } : {}),
            });
          }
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
            writeSlices: (bufs, len, pos) => commitAndWritePlainSlices(bufs, len, pos, 'direct'),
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
      const attemptTotalTimeoutMs = !Number.isFinite(options.proxyTotalTimeoutMs)
        ? (attemptChunk.size >= CHUNK_64_MIB
          ? Math.max(proxyTotalTimeoutMs, LARGE_CHUNK_64_MIB_TIMEOUT_MS)
          : attemptChunk.size >= CHUNK_32_MIB
            ? Math.max(proxyTotalTimeoutMs, LARGE_CHUNK_32_MIB_TIMEOUT_MS)
            : proxyTotalTimeoutMs)
        : proxyTotalTimeoutMs;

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
        lastResumedAt: 0,
        totalPausedMs: 0,
        pacerWaitMs: 0,
        connectTimeoutMs: proxyConnectTimeoutMs,
        idleTimeoutMs: proxyIdleTimeoutMs,
        totalTimeoutMs: attemptTotalTimeoutMs,
        isHedge,
        abortedReason: null,
        destroyPoolFn: null,
        poolDestroyed: false,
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

      const shouldDestroyLosingProxyPool = () => {
        if (hasSiblingOnProxy()) {
          return false;
        }
        if (tracker.abortedReason === 'trickle') {
          return tracker.totalPausedMs === 0;
        }
        const now = Date.now();
        const bodyStart = tracker.headersReceivedAt || tracker.startedAt;
        const activeMs = Math.max(
          1,
          (now - bodyStart) - tracker.totalPausedMs - (tracker.headersReceivedAt ? 0 : tracker.pacerWaitMs)
        );
        if (tracker.bytesReceived === 0) {
          return ((now - tracker.startedAt) - tracker.totalPausedMs - tracker.pacerWaitMs) >= 1000;
        }
        const rollingBps = tracker.bytesReceived / (activeMs / 1000);
        const p50Bps = completedSlotBpsStats.size() >= 2 ? completedSlotBpsStats.getMedian() : 0;
        const slowCutoff = p50Bps > 0
          ? Math.min(SLOW_PROXY_BPS_THRESHOLD, Math.max(128 * 1024, p50Bps * 0.25))
          : SLOW_PROXY_BPS_THRESHOLD;
        return rollingBps < slowCutoff;
      };

      const destroyProxyPoolOnce = () => {
        if (tracker.poolDestroyed) {
          return;
        }
        tracker.poolDestroyed = true;
        if (tracker.destroyPoolFn) {
          tracker.destroyPoolFn();
        } else {
          evictProxyAgent(activeProxyManager, proxy.key);
        }
      };

      try {
        if (streamingMode) {
          streamRes = await activeProxyManager.openProxyChunkStream(chunkUrl, proxy, {
            ...(activeProxyManager instanceof MegaSmartProxyManager ? {
              range: { key: fileKey16, iv: ivForOffset(nonce8, attemptChunk.start), skip: attemptChunk.start % 16 }
            } : {}),
            signal: attemptLinked.controller.signal,
            connectTimeoutMs: proxyConnectTimeoutMs,
            idleTimeoutMs: proxyIdleTimeoutMs,
            totalTimeoutMs: attemptTotalTimeoutMs,
            insecureHTTPParser: isLenientHttpHost(tokenHandle.url),
          });
          tracker.headersReceivedAt = Date.now();
          tracker.lastActivityMs = tracker.headersReceivedAt;
          tracker.pacerWaitMs = Number.isFinite(streamRes.pacerWaitMs) && streamRes.pacerWaitMs > 0
            ? streamRes.pacerWaitMs
            : 0;
          task.lastActivityMs = tracker.headersReceivedAt;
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
            destroyProxyPoolOnce();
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
            destroyProxyPoolOnce();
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
            writeSlices: (bufs, len, pos) => commitAndWritePlainSlices(bufs, len, pos, 'proxy'),
            shouldAbortForProxy: () =>
              task.settled ||
              committedGuard.getFirstUncommittedOffset(task.start, task.end) >
                attemptChunk.start + tracker.bytesReceived + PROXY_STREAM_WRITE_BUF_BYTES,
            shouldStopRun: shouldStop,
            externalSignal,
            touchActivity: () => {
              const now = Date.now();
              tracker.lastActivityMs = now;
              task.lastActivityMs = now;
              if (typeof streamRes.touchActivity === 'function') {
                streamRes.touchActivity();
              }
            },
            setDiskWritePaused: (paused) => {
              const now = Date.now();
              if (paused && !tracker.diskWritePaused) {
                tracker.diskWritePausedAt = now;
              } else if (!paused) {
                if (tracker.diskWritePaused && tracker.diskWritePausedAt > 0) {
                  tracker.totalPausedMs += Math.max(0, now - tracker.diskWritePausedAt);
                }
                tracker.diskWritePausedAt = 0;
              }
              tracker.diskWritePaused = paused;
              if (typeof streamRes.setIdlePaused === 'function') {
                streamRes.setIdlePaused(paused);
              }
              if (!paused) {
                tracker.lastResumedAt = now;
                tracker.lastActivityMs = now;
                task.lastActivityMs = now;
                if (typeof streamRes.touchActivity === 'function') {
                  streamRes.touchActivity();
                }
              }
            },
            onRawBytesReceived: (delta, receivedTotal) => {
              const now = Date.now();
              if (delta > 0) {
                const gov = getFlowGovernor();
                if (typeof gov.recordProgressBytes === 'function') {
                  gov.recordProgressBytes(delta, now);
                }
              }
              tracker.bytesReceived = receivedTotal;
              task.lastActivityMs = now;
              const activeSec = Math.max(
                0.05,
                ((now - tracker.startedAt) - tracker.totalPausedMs - tracker.pacerWaitMs) / 1000
              );
              task.lastRateBps = receivedTotal / activeSec;
            },
          });

          if (task.settled || streamOutcome.status === 'switch-proxy') {
            destroyResponseBody(streamRes.body);
            if (shouldDestroyLosingProxyPool()) {
              streamClean = false;
              destroyProxyPoolOnce();
            } else {
              streamClean = true;
            }
            return { status: task.settled ? 'settled' : 'outpaced' };
          }
          if (streamOutcome.status === 'stop') {
            destroyResponseBody(streamRes.body);
            streamClean = hasSiblingOnProxy();
            return { status: 'stop' };
          }
          if (streamOutcome.status === 'done') {
            const elapsedMs = Math.max(1, (Date.now() - reqStartMs) - tracker.pacerWaitMs);
            const ttfbMs = Number.isFinite(streamRes.ttfbMs)
              ? streamRes.ttfbMs
              : Math.max(0, ((tracker.headersReceivedAt || Date.now()) - reqStartMs) - tracker.pacerWaitMs);
            tokenHandle.token.consecutive429s = 0;
            proxySuccessCount += 1;
            consecutiveProxyAuthFailures = 0;
            proxyConsecutiveFailures.delete(proxy.key);
            recordCompletedProxySample(proxy.key, attemptChunk.size, elapsedMs);
            getFlowGovernor().recordCompletion(attemptChunk.size);
            if (typeof activeProxyManager.markSuccess === 'function') {
              activeProxyManager.markSuccess(proxy.key, {
                bytes: attemptChunk.size,
                elapsedMs,
                ttfbMs,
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
              destroyProxyPoolOnce();
            }
            return { status: 'trickle' };
          }

          streamClean = hasSiblingOnProxy();
          if (!streamClean) {
            destroyProxyPoolOnce();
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
          totalTimeoutMs: attemptTotalTimeoutMs,
          expectedLength: attemptChunk.size,
          insecureHTTPParser: isLenientHttpHost(tokenHandle.url),
          onChunkBytes: (_delta, receivedTotal) => {
            const now = Date.now();
            tracker.lastActivityMs = now;
            task.lastActivityMs = now;
            tracker.bytesReceived = receivedTotal;
            const elapsedSec = Math.max(0.05, (now - tracker.startedAt) / 1000);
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
          const resPacerWaitMs = Number.isFinite(res.pacerWaitMs) && res.pacerWaitMs > 0 ? res.pacerWaitMs : 0;
          const elapsedMs = Math.max(1, (Date.now() - reqStartMs) - resPacerWaitMs);
          tokenHandle.token.consecutive429s = 0;
          proxySuccessCount += 1;
          consecutiveProxyAuthFailures = 0;
          proxyConsecutiveFailures.delete(proxy.key);
          recordCompletedProxySample(proxy.key, res.body.length, elapsedMs);
          getFlowGovernor().recordCompletion(res.body.length);
          if (typeof activeProxyManager.markSuccess === 'function') {
            activeProxyManager.markSuccess(proxy.key, {
              bytes: res.body.length,
              elapsedMs,
              ...(Number.isFinite(res.ttfbMs) ? { ttfbMs: res.ttfbMs } : {}),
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
            if (tracker.diskWritePausedAt > 0) {
              tracker.totalPausedMs += Math.max(0, Date.now() - tracker.diskWritePausedAt);
            }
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
          if (shouldDestroyLosingProxyPool()) {
            streamClean = false;
            destroyProxyPoolOnce();
          } else {
            streamClean = true;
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
          } else {
            destroyProxyPoolOnce();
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

        if (isSoftTransient && !(err && err.isPacerWaitTimeout)) {
          getFlowGovernor().recordCongestion(proxy.key, errInfo.code || 'transient');
        }

        if (isSoftTransient && failCount < 2) {
          if (hasSiblingOnProxy()) {
            if (streamRes && streamRes.body) {
              destroyResponseBody(streamRes.body);
            }
            streamClean = true;
          } else {
            destroyProxyPoolOnce();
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
      const hasBpsStats = completedSlotBpsStats.size() >= 2;
      const p50Bps = hasBpsStats ? completedSlotBpsStats.getMedian() : 0;
      const isTailEmpty = byteRangeQueue.isEmpty();

      let bestTask = null;
      let bestScore = -1;

      for (const task of candidatePool.values()) {
        if (task.settled || task.activeHedges >= 1 || task.totalHedges >= HEDGE_MAX_PER_CHUNK) {
          continue;
        }
        const firstUncommitted = committedGuard.getFirstUncommittedOffset(task.start, task.end);
        if (firstUncommitted > task.end) {
          continue;
        }
        const ageMs = now - task.startedAt;
        const idleMs = now - (task.lastActivityMs || task.startedAt);
        const remBytes = task.end - firstUncommitted + 1;
        const directIdleMs = task.isDirect ? idleMs : 0;
        const isDirectStalledMidFile = Boolean(task.isDirect && directIdleMs >= hybridDirectHedgeStallMs);

        let isSlowMidFile = false;
        const expectedTaskMs = hasBpsStats && p50Bps > 0
          ? (task.size / Math.max(SLOW_PROXY_BPS_THRESHOLD, p50Bps)) * 1000
          : p50Ms;
        const sizeAwareThresholdMs = Math.max(
          hedgeMinAgeMs,
          HEDGE_P50_MULTIPLIER * Math.max(p50Ms, expectedTaskMs * 0.75)
        );
        if (ageMs > sizeAwareThresholdMs) {
          if (task.lastRateBps <= 0 || idleMs >= Math.max(1500, hedgeMinAgeMs)) {
            isSlowMidFile = true;
          } else {
            const currentEtaMs = (remBytes / task.lastRateBps) * 1000;
            const refBps = p50Bps > 0 ? p50Bps : Math.max(TIER1_BPS_THRESHOLD, task.lastRateBps * 2);
            const freshEtaMs = (remBytes / refBps) * 1000 + 250;
            const isStreamingHealthy = p50Bps > 0 && task.lastRateBps >= p50Bps * 0.55 && idleMs < 1500;
            if (!isStreamingHealthy && currentEtaMs > Math.max(1200, freshEtaMs * 1.6)) {
              isSlowMidFile = true;
            }
          }
        }

        let isTailCandidate = false;
        if (isTailIdleWorker && isTailEmpty && ageMs >= hedgeTailMinAgeMs && remBytes >= hedgeTailMinBytes) {
          if (task.lastRateBps <= 0 || idleMs >= 1000) {
            isTailCandidate = true;
          } else {
            const currentEtaMs = (remBytes / task.lastRateBps) * 1000;
            const refBps = p50Bps > 0 ? p50Bps : TIER1_BPS_THRESHOLD;
            const freshEtaMs = (remBytes / refBps) * 1000 + 200;
            if (currentEtaMs > Math.max(400, freshEtaMs * 1.35)) {
              isTailCandidate = true;
            }
          }
        }

        if (!isSlowMidFile && !isDirectStalledMidFile && !isTailCandidate) {
          continue;
        }
        const score = isDirectStalledMidFile ? ageMs + 100000 : ageMs;
        if (score > bestScore) {
          bestScore = score;
          bestTask = task;
        }
      }
      return bestTask;
    };

    const runHedgeOnTask = async (task, hedgeProxy, releaseFlowSlot = null) => {
      task.activeAttempts += 1;
      task.activeHedges += 1;
      task.totalHedges += 1;
      activeProxySlots += 1;
      try {
        await executeSingleProxyAttempt(task, hedgeProxy, true);
      } finally {
        if (releaseFlowSlot) {
          releaseFlowSlot();
        }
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
      const canRecheckDirect =
        downloadMode === 'auto' ||
        (downloadMode === 'hybrid' && !directLaneActive);
      const shared509 = activeProxyManager ? getSharedDirect509State(activeProxyManager) : null;
      if (
        !canRecheckDirect ||
        directProbeInFlight ||
        (shared509 && shared509.probeInFlight) ||
        burst509Timestamp <= 0 ||
        Date.now() - burst509Timestamp < recheck509WindowMs
      ) {
        return false;
      }
      if (shared509 && Date.now() < shared509.untilMs) {
        burst509Timestamp = shared509.burstAtMs;
        return false;
      }
      directProbeInFlight = true;
      if (shared509) {
        shared509.probeInFlight = true;
      }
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
          clearSharedDirect509(activeProxyManager);
          directLaneActive = true;
          if (downloadMode === 'hybrid') {
            activeMode = 'hybrid';
            finalStage = 'hybrid';
          } else {
            proxyLaneActive = false;
            abortProxyWorkWaiters('Switched back to Direct');
            syncRegisteredProxySlots();
            activeMode = 'direct';
            finalStage = 'direct';
          }
          recordStage('direct');
          burst509Timestamp = 0;
          directModeLinked.cleanup();
          directModeLinked = createLinkedController(runSignal);
          const plainBuf = await decryptMegaChunkAsync(probe.body, fileKey16, nonce8, chunk.start);
          await commitAndWritePlainSlice(plainBuf, 0, plainBuf.length, chunk.start, 'direct');
          spawnNeededDirectWorkers();
          return true;
        }
        burst509Timestamp = Date.now();
        if (recheck509WindowMs > 0 && activeProxyManager) {
          markSharedDirect509(activeProxyManager, burst509Timestamp + recheck509WindowMs, burst509Timestamp);
        }
      } catch (err) {
        if (err && err.isDiskWriteError) {
          throw err;
        }
        burst509Timestamp = Date.now();
        if (recheck509WindowMs > 0 && activeProxyManager) {
          markSharedDirect509(activeProxyManager, burst509Timestamp + recheck509WindowMs, burst509Timestamp);
        }
      } finally {
        directProbeInFlight = false;
        if (shared509) {
          shared509.probeInFlight = false;
        }
      }
      return false;
    };

    const runProxyTask = async (task, initialProxy, initialReleaseFlowSlot = null) => {
      task.activeAttempts += 1;
      activeProxySlots += 1;
      let currentReleaseFlowSlot = initialReleaseFlowSlot;
      const releaseCurrentFlowSlot = () => {
        if (currentReleaseFlowSlot) {
          const fn = currentReleaseFlowSlot;
          currentReleaseFlowSlot = null;
          fn();
        }
      };
      try {
        if (await maybeTryDirect509Recheck(task)) {
          releaseProxySafe(initialProxy.key);
          releaseCurrentFlowSlot();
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

          if (!currentReleaseFlowSlot) {
            try {
              currentReleaseFlowSlot = await getFlowGovernor().acquire(
                downloadSlotRegId,
                proxyWorkLinked.controller.signal,
                { priority: true }
              );
            } catch (acquireErr) {
              if (
                shouldStop() ||
                task.settled ||
                (proxyWorkLinked.controller.signal.aborted && !(externalSignal && externalSignal.aborted))
              ) {
                return;
              }
              if (externalSignal && externalSignal.aborted) {
                throw externalSignal.reason || createAbortError();
              }
              throw acquireErr;
            }
            if (shouldStop() || task.settled) {
              releaseCurrentFlowSlot();
              return;
            }
          }

          if (!currentProxy) {
            currentProxy = await acquireNextProxyForTask(task.usedProxies, preferFastNext, task);
            if (!currentProxy) {
              releaseCurrentFlowSlot();
              return;
            }
          }

          const proxyToUse = currentProxy;
          currentProxy = null;
          let result;
          try {
            result = await executeSingleProxyAttempt(task, proxyToUse, false);
          } finally {
            releaseCurrentFlowSlot();
          }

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
        releaseCurrentFlowSlot();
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

    const workerPromises = new Set();
    const trackWorker = promise => {
      workerPromises.add(promise);
      promise.then(
        () => workerPromises.delete(promise),
        error => {
          workerPromises.delete(promise);
          if (runSignal.aborted || rdSucceeded || fatalError) return;
          fatalError = error;
          linked.controller.abort(error);
          notifyWork();
        }
      );
    };
    let activeDirectWorkers = 0;
    let activeProxyWorkers = 0;

    const spawnNeededDirectWorkers = () => {
      if (!directLaneActive || shouldStop() || runSignal.aborted || (byteRangeQueue.isEmpty() && inFlightTasks.size === 0)) {
        return;
      }
      const target = downloadMode === 'hybrid' ? hybridDirectConcurrency : directConcurrency;
      const estimatedChunks = Math.max(1, Math.ceil(byteRangeQueue.getRemainingBytes() / Math.max(16, getDirectCarveSize())));
      const desired = Math.min(target, estimatedChunks + activeDirectSlots);
      const missing = desired - activeDirectWorkers;
      for (let i = 0; i < missing && !runSignal.aborted && !shouldStop() && isDirectLaneActive(); i++) {
        activeDirectWorkers += 1;
        trackWorker(runDirectWorker());
      }
    };

    let proxySpawnTask = null;

    const spawnNeededProxyWorkers = () => {
      if (!isProxyLaneActive() || shouldStop() || proxySpawnTask) {
        return;
      }
      const computeDesired = () => {
        const estimatedChunks = Math.max(1, Math.ceil(byteRangeQueue.getRemainingBytes() / CHUNK_512_KIB));
        const effectiveSlots = getEffectiveFileProxySlots();
        let slotCap = Math.min(proxySlotsTarget, Math.max(effectiveSlots, Math.min(proxySlotsTarget, effectiveSlots + 2)));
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
          trackWorker(runProxyWorker());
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
      trackWorker(proxySpawnTask);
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

    onGovernorSlotsChanged = (nextSlots) => {
      if (
        !proxyLaneActive ||
        shouldStop() ||
        completed ||
        runSignal.aborted ||
        bgExpandLinked.controller.signal.aborted ||
        byteRangeQueue.isEmpty()
      ) {
        return;
      }
      const targetForTokens = Math.min(proxySlotsTarget, Math.max(1, nextSlots));
      if (
        !staticGUrlMode &&
        gUrlTokens.length < MAX_GURL_TOKEN_POOL_SIZE &&
        !tokenExpandPromise &&
        targetForTokens > gUrlTokens.length * MAX_CONNS_PER_GURL_TOKEN
      ) {
        Promise.resolve(expandGUrlPool(targetForTokens)).catch(() => {});
      }
      if (activeProxyWorkers < targetForTokens) {
        spawnNeededProxyWorkers();
      }
      notifyWork();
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
          const effectiveSlots = Math.min(getEffectiveFileProxySlots(), Math.max(activeProxyWorkers, unblocked));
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
              let releaseTailFlow = null;
              try {
                releaseTailFlow = await getFlowGovernor().acquire(downloadSlotRegId, proxyWorkLinked.controller.signal);
              } catch (err) {
                if (
                  shouldStop() ||
                  !isProxyLaneActive() ||
                  (proxyWorkLinked.controller.signal.aborted && !(externalSignal && externalSignal.aborted))
                ) {
                  return;
                }
                if (externalSignal && externalSignal.aborted) {
                  throw externalSignal.reason || createAbortError();
                }
                throw err;
              }
              if (shouldStop() || !isProxyLaneActive() || hedgeTask.settled || hedgeTask.activeHedges >= 1) {
                releaseTailFlow();
                continue;
              }
              const hedgeProxy = acquireHedgeProxyForTask(hedgeTask);
              if (hedgeProxy) {
                try {
                  await runHedgeOnTask(hedgeTask, hedgeProxy, releaseTailFlow);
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
              releaseTailFlow();
            }

            if (inFlightTasks.size === 0 && !transitionPromise && byteRangeQueue.isEmpty()) {
              return;
            }
            await new Promise((resolve) => {
              workWaiters.push(resolve);
            });
            continue;
          }

          let releaseFlowSlot = null;
          try {
            releaseFlowSlot = await getFlowGovernor().acquire(downloadSlotRegId, proxyWorkLinked.controller.signal);
          } catch (err) {
            if (
              shouldStop() ||
              !isProxyLaneActive() ||
              (proxyWorkLinked.controller.signal.aborted && !(externalSignal && externalSignal.aborted))
            ) {
              return;
            }
            if (externalSignal && externalSignal.aborted) {
              throw externalSignal.reason || createAbortError();
            }
            throw err;
          }

          if (shouldStop() || !isProxyLaneActive() || byteRangeQueue.isEmpty()) {
            releaseFlowSlot();
            continue;
          }

          let proxy;
          try {
            proxy = await acquireNextProxyForTask(null, false);
          } catch (err) {
            releaseFlowSlot();
            if (
              downloadMode === 'hybrid' &&
              isDirectLaneActive() &&
              err &&
              (err.code === 'MEGA_PROXY_AUTH_REQUIRED' || err.code === 'MEGA_NO_HEALTHY_PROXIES')
            ) {
              proxyLaneActive = false;
              abortProxyWorkWaiters('Hybrid proxy lane disabled');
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
            releaseFlowSlot();
            continue;
          }

          const chunkSize = getAdaptiveProxyChunkSize(proxy);
          const carved = byteRangeQueue.carve(chunkSize);
          if (!carved) {
            releaseProxySafe(proxy.key);
            releaseFlowSlot();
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
            activeAttempts: 0,
            activeHedges: 0,
            totalHedges: 0,
            usedProxies: new Set(),
            controllers: new Set(),
            lastRateBps: 0,
          };
          inFlightTasks.set(task.start, task);
          inFlightProxyTasks.set(task.start, task);
          if (byteRangeQueue.isEmpty()) {
            syncTailDesiredSlots();
          }

          try {
            await runProxyTask(task, proxy, releaseFlowSlot);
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
              abortProxyWorkWaiters('Hybrid proxy lane disabled');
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
          const isManagedProxy = activeProxyManager instanceof MegaSmartProxyManager;
          const fallbackConnectMs = isManagedProxy
            ? Math.max(attempt.connectTimeoutMs * 3, attempt.connectTimeoutMs + 5000)
            : attempt.connectTimeoutMs;
          if (!attempt.headersReceivedAt && elapsedMs >= fallbackConnectMs && canUseStreamingProxy()) {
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
          const postPacerElapsedMs = Math.max(0, elapsedMs - (attempt.pacerWaitMs || 0));
          if (postPacerElapsedMs >= attempt.totalTimeoutMs && (canUseStreamingProxy() || attempt.diskWritePaused)) {
            const err = new Error(`Proxy total timed out after ${attempt.totalTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.phase = 'total';
            attempt.controller.abort(err);
            continue;
          }
          const bodyElapsedMs = attempt.headersReceivedAt > 0
            ? Math.max(1, (now - attempt.headersReceivedAt) - (attempt.totalPausedMs || 0))
            : Math.max(1, postPacerElapsedMs - (attempt.totalPausedMs || 0));
          const recentlyResumed = attempt.lastResumedAt > 0 && now - attempt.lastResumedAt < 2000;
          const globalDiskBackpressured = globalStreamInFlightBytes >= GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES;
          if (
            trickleThresholdBps > 0 &&
            !recentlyResumed &&
            !globalDiskBackpressured &&
            (!canUseStreamingProxy() || attempt.headersReceivedAt > 0) &&
            bodyElapsedMs > trickleMinElapsedMs
          ) {
            const rollingBps = attempt.bytesReceived / (bodyElapsedMs / 1000);
            if (rollingBps < trickleThresholdBps) {
              attempt.abortedReason = 'trickle';
              runStats.trickleEvictions += 1;
              const prevEstimatedBps = getProxyEstimatedBps(attempt.proxy.key);
              if (prevEstimatedBps >= TIER0_BPS_THRESHOLD && (attempt.totalPausedMs || 0) === 0) {
                getFlowGovernor().recordCongestion(attempt.proxy.key, 'trickle');
              }
              const prevBps = localProxyBps.get(attempt.proxy.key);
              if (Number.isFinite(prevBps) && prevBps > 0) {
                localProxyBps.set(attempt.proxy.key, prevBps * 0.25);
              }
              const siblingActive = Boolean(
                activeProxyManager &&
                typeof activeProxyManager.getInFlightCount === 'function' &&
                activeProxyManager.getInFlightCount(attempt.proxy.key) > 1
              );
              if (!siblingActive && !attempt.poolDestroyed) {
                attempt.poolDestroyed = true;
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

      if (proxyLaneActive && !shouldStop() && !byteRangeQueue.isEmpty() && activeProxyWorkers < getEffectiveFileProxySlots() && !proxySpawnTask) {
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
            const releaseBonusFlow = getFlowGovernor().tryAcquireBonus(downloadSlotRegId);
            if (releaseBonusFlow) {
              const hedgeProxy = acquireHedgeProxyForTask(midFileCandidate);
              if (hedgeProxy) {
                activeBonusHedges += 1;
                const bonusPromise = runHedgeOnTask(midFileCandidate, hedgeProxy, releaseBonusFlow)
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
                trackWorker(bonusPromise);
              } else {
                releaseBonusFlow();
              }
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

    while (workerPromises.size > 0) {
      await Promise.allSettled(workerPromises);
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
        verifiedOnDisk: true,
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
      verifiedOnDisk: true,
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
    onGovernorSlotsChanged = null;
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
    abortProxyWorkWaiters('Download finished');
    proxyWorkLinked.cleanup();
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
  computeAdaptiveProxyChunkSize,
  computeDirectRetryDelayMs,
  createDirectSocketGovernor,
  getGlobalDirectSocketGovernor,
  createProxyFlowGovernor,
  getGlobalProxyFlowGovernor,
  prewarmMegaDownloadUrls,
  clearPrewarmedGUrlCache,
  unwrapErrorInfo,
  ivForOffset,
  closeDirectAgent,
  teardownCryptoWorkerPool,
  teardownSparseWorker,
  fetchDirectChunkBuffered,
  consumeEncryptedStream,
  drainReadableToBuffers,
  openPartFile,
  prepareSparsePart,
  decryptMegaChunk,
  decryptMegaChunkAsync,
  unrestrictMegaViaRealDebrid,
  downloadMegaFileToPath,
};
