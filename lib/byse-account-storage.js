'use strict';

const crypto = require('crypto');

const BYSE_ACCOUNT_INFO_URL = 'https://api.byse.sx/account/info';
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const KIB = 1024;
const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const CAP_MATCH_TOLERANCE = 0.01;
const HARD_UNLIMITED_CAP_BYTES = 40 * TIB;
const HARD_UNLIMITED_LOWER_BYTES = 39.9 * TIB;

const storageCache = new Map();
const inFlightFetches = new Map();
const cacheEpochs = new Map();
let globalCacheEpoch = 0;

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v.join(', ') : String(v || '');
    }
  }
  return '';
}

function isCloudflareChallenge(statusCode, headers, bodyText) {
  const cfMitigated = getHeader(headers, 'cf-mitigated');
  if (/challenge/i.test(cfMitigated)) return true;
  const text = String(bodyText || '');
  if (
    /just a moment\.\.\./i.test(text)
    || /attention required!\s*\|\s*cloudflare/i.test(text)
    || /\/cdn-cgi\/challenge-platform/i.test(text)
    || /cf-browser-verification|__cf_chl_/i.test(text)
    || /enable javascript and cookies to continue/i.test(text)
  ) {
    return true;
  }
  const contentType = getHeader(headers, 'content-type').toLowerCase();
  const isHtml = contentType.includes('text/html') || /^\s*<!doctype html|^\s*<html\b/i.test(text);
  if (isHtml && [403, 503, 520, 521, 522, 523, 524, 525, 526, 530].includes(Number(statusCode))) {
    const server = getHeader(headers, 'server').toLowerCase();
    const cfRay = getHeader(headers, 'cf-ray');
    if (server.includes('cloudflare') || cfRay || /cloudflare/i.test(text)) return true;
  }
  return false;
}

function redactSecret(text, secret) {
  let str = String(text || '');
  if (secret) {
    const s = String(secret);
    str = str.replaceAll(s, '<redacted>').replaceAll(encodeURIComponent(s), '<redacted>');
  }
  return str;
}

function redactErrorSecrets(err, secret, maxDepth = 5) {
  if (!secret) return;
  let current = err;
  const seen = new Set();
  for (let depth = 0; current && typeof current === 'object' && depth <= maxDepth; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current.message === 'string' && current.message) {
      try {
        current.message = redactSecret(current.message, secret);
      } catch {}
    }
    current = current.cause;
  }
}

function getCacheEpoch(cacheKey) {
  return globalCacheEpoch + (cacheEpochs.get(cacheKey) || 0);
}

function hashCacheKey(rawKey) {
  return `key:${crypto.createHash('sha256').update(String(rawKey)).digest('hex').slice(0, 16)}`;
}

function resolveCacheKey(accountOrKey, options = {}) {
  if (options.accountId) return String(options.accountId);
  if (accountOrKey && typeof accountOrKey === 'object' && accountOrKey.id) {
    return String(accountOrKey.id);
  }
  const apiKey = typeof accountOrKey === 'string'
    ? accountOrKey
    : String(accountOrKey?.apiKey || '');
  return hashCacheKey(apiKey);
}

function resolveApiKey(accountOrKey) {
  if (typeof accountOrKey === 'string') return accountOrKey.trim();
  if (accountOrKey && typeof accountOrKey === 'object') {
    return String(accountOrKey.apiKey || '').trim();
  }
  return '';
}

function relativeDistanceToNearestTib(bytes) {
  if (!Number.isFinite(bytes) || bytes < TIB * (1 - CAP_MATCH_TOLERANCE)) {
    return { nearestTib: 0, capBytes: 0, relErr: Infinity };
  }
  const nearestTib = Math.round(bytes / TIB);
  if (nearestTib < 1) {
    return { nearestTib: 0, capBytes: 0, relErr: Infinity };
  }
  const capBytes = nearestTib * TIB;
  return {
    nearestTib,
    capBytes,
    relErr: Math.abs(bytes - capBytes) / capBytes
  };
}

function isEffectivelyFull(totalBytes, freeBytes) {
  if (!Number.isFinite(freeBytes)) return false;
  if (freeBytes <= 0) return true;
  if (Number.isFinite(totalBytes) && totalBytes > 0) {
    const threshold = Math.min(GIB, totalBytes * 0.001);
    return freeBytes < threshold;
  }
  return false;
}

function parseNumericField(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseByseAccountInfo(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const src = payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
    ? payload.result
    : payload;
  const rawStorageUsedKib = parseNumericField(src.storage_used);
  if (rawStorageUsedKib === null || rawStorageUsedKib < 0) return null;

  const now = typeof options.now === 'function' ? options.now : Date.now;
  const checkedAt = now();
  const usedBytes = rawStorageUsedKib * KIB;
  const rawStorageLeft = src.storage_left !== undefined ? src.storage_left : null;
  const numericLeft = parseNumericField(rawStorageLeft);

  if (numericLeft !== null) {
    if (numericLeft <= 0) {
      return {
        usedBytes,
        totalBytes: usedBytes,
        freeBytes: 0,
        unlimited: false,
        isFull: true,
        rawStorageUsedKib,
        rawStorageLeft,
        checkedAt
      };
    }

    const kibSumMatch = relativeDistanceToNearestTib(numericLeft + rawStorageUsedKib);
    const byteSumMatch = relativeDistanceToNearestTib(numericLeft + usedBytes);

    let totalBytes;
    let freeBytes;

    if (
      kibSumMatch.nearestTib >= 1
      && kibSumMatch.relErr <= CAP_MATCH_TOLERANCE
      && usedBytes <= kibSumMatch.capBytes * (1 + CAP_MATCH_TOLERANCE)
      && kibSumMatch.relErr <= byteSumMatch.relErr
    ) {
      totalBytes = kibSumMatch.capBytes;
      freeBytes = Math.max(0, totalBytes - usedBytes);
    } else {
      freeBytes = numericLeft;
      totalBytes = usedBytes + freeBytes;
    }

    return {
      usedBytes,
      totalBytes,
      freeBytes,
      unlimited: false,
      isFull: isEffectivelyFull(totalBytes, freeBytes),
      rawStorageUsedKib,
      rawStorageLeft,
      checkedAt
    };
  }

  if (usedBytes >= HARD_UNLIMITED_LOWER_BYTES) {
    const totalBytes = Math.max(HARD_UNLIMITED_CAP_BYTES, usedBytes);
    const freeBytes = Math.max(0, HARD_UNLIMITED_CAP_BYTES - usedBytes);
    return {
      usedBytes,
      totalBytes,
      freeBytes,
      unlimited: false,
      isFull: isEffectivelyFull(totalBytes, freeBytes),
      rawStorageUsedKib,
      rawStorageLeft,
      checkedAt
    };
  }

  return {
    usedBytes,
    totalBytes: null,
    freeBytes: null,
    unlimited: true,
    isFull: false,
    rawStorageUsedKib,
    rawStorageLeft,
    checkedAt
  };
}

function isByseStorageFull(storageInfo, fileSizeBytes = 0) {
  if (!storageInfo || typeof storageInfo !== 'object') return false;
  if (storageInfo.unlimited === true && storageInfo.freeBytes === null) return false;
  const required = Number(fileSizeBytes);
  if (Number.isFinite(storageInfo.freeBytes)) {
    if (Number.isFinite(required) && required > 0) {
      return storageInfo.freeBytes < required;
    }
    return storageInfo.isFull === true || storageInfo.freeBytes <= 0;
  }
  return storageInfo.isFull === true;
}

function getCachedByseAccountStorage(accountId, options = {}) {
  if (!accountId) return null;
  const entry = storageCache.get(String(accountId));
  if (!entry) return null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttl = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  if (now() - entry.checkedAt >= ttl) {
    storageCache.delete(String(accountId));
    return null;
  }
  return { ...entry };
}

function clearByseStorageCache(accountId) {
  if (accountId !== undefined && accountId !== null) {
    const key = String(accountId);
    storageCache.delete(key);
    inFlightFetches.delete(key);
    cacheEpochs.set(key, (cacheEpochs.get(key) || 0) + 1);
    return;
  }
  storageCache.clear();
  inFlightFetches.clear();
  globalCacheEpoch += 1;
}

function awaitInFlightEntry(entry, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError());
  }
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.then(
      (res) => {
        entry.waiters = Math.max(0, entry.waiters - 1);
        return { ...res };
      },
      (err) => {
        entry.waiters = Math.max(0, entry.waiters - 1);
        throw err;
      }
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.controller.abort();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve({ ...res });
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      }
    );
  });
}

async function fetchByseAccountStorage(accountOrKey, options = {}) {
  const apiKey = resolveApiKey(accountOrKey);
  if (!apiKey) {
    const err = new Error('BYSE Kontoabfrage: API-Key fehlt');
    err.accountError = true;
    throw err;
  }

  if (options.signal && options.signal.aborted) {
    throw createAbortError();
  }

  const cacheKey = resolveCacheKey(accountOrKey, options);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;

  if (!options.forceRefresh) {
    const cached = getCachedByseAccountStorage(cacheKey, { cacheTtlMs, now });
    if (cached) return cached;
    const existing = inFlightFetches.get(cacheKey);
    if (existing) {
      return awaitInFlightEntry(existing, options.signal);
    }
  } else {
    inFlightFetches.delete(cacheKey);
    cacheEpochs.set(cacheKey, (cacheEpochs.get(cacheKey) || 0) + 1);
  }

  const fetchEpoch = getCacheEpoch(cacheKey);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;
  const url = `${BYSE_ACCOUNT_INFO_URL}?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  let timedOut = false;

  const entry = {
    controller,
    waiters: 0,
    promise: null
  };

  entry.promise = (async () => {
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' }
      });
      const text = await res.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        const err = new Error(`BYSE Account-Info war kein JSON (HTTP ${res.status})`);
        if (res.status === 507) {
          err.storageFull = true;
          err.accountError = true;
        } else if (isCloudflareChallenge(res.status, res.headers, text) || res.status >= 500 || res.status === 200) {
          err.transientNetwork = true;
        } else if ([401, 403, 429].includes(res.status)) {
          err.accountError = true;
        }
        throw err;
      }

      if (!payload || typeof payload !== 'object') {
        const err = new Error(`BYSE Account-Info lieferte ungültige Antwort (HTTP ${res.status})`);
        if (res.status >= 500 || res.status === 200) err.transientNetwork = true;
        else if ([401, 403, 429].includes(res.status)) err.accountError = true;
        throw err;
      }

      const apiStatus = Number(payload.status) || 0;
      if (res.status < 200 || res.status >= 300 || apiStatus >= 400) {
        const status = apiStatus >= 400 ? apiStatus : res.status;
        const msg = redactSecret(String(payload.msg || payload.message || `HTTP ${status}`), apiKey);
        const err = new Error(`BYSE Account-Info fehlgeschlagen: ${msg}`);
        if (status === 507) {
          err.storageFull = true;
          err.accountError = true;
        } else if (status >= 500) {
          err.transientNetwork = true;
        } else if ([401, 403, 429].includes(status)) {
          err.accountError = true;
        }
        throw err;
      }

      const parsed = parseByseAccountInfo(payload, { now });
      if (!parsed) {
        throw new Error('BYSE Account-Info enthält keine gültigen Speicherdaten');
      }

      if (getCacheEpoch(cacheKey) === fetchEpoch) {
        storageCache.set(cacheKey, parsed);
      }
      return parsed;
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error('BYSE Account-Info Zeitüberschreitung');
        timeoutErr.transientNetwork = true;
        throw timeoutErr;
      }
      if (err && err.name === 'AbortError' && entry.waiters === 0) {
        throw createAbortError();
      }
      redactErrorSecrets(err, apiKey);
      throw err;
    } finally {
      clearTimeout(timeout);
      if (inFlightFetches.get(cacheKey) === entry) {
        inFlightFetches.delete(cacheKey);
      }
    }
  })();

  entry.promise.catch(() => {});
  if (!options.forceRefresh) {
    inFlightFetches.set(cacheKey, entry);
  }

  return awaitInFlightEntry(entry, options.signal);
}

module.exports = {
  BYSE_ACCOUNT_INFO_URL,
  DEFAULT_CACHE_TTL_MS,
  parseByseAccountInfo,
  isByseStorageFull,
  fetchByseAccountStorage,
  getCachedByseAccountStorage,
  clearByseStorageCache
};
