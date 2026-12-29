'use strict';

const crypto = require('crypto');

const BYSE_ACCOUNT_INFO_URL = 'https://api.byse.sx/v2/account';
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const GIB = 1024 ** 3;
const TRANSIENT_ERROR_CODES = new Set(['server_error', 'file_server', 'no_upload_server', 'maintenance', 'timeout']);
const ACCOUNT_ERROR_CODES = new Set([
  'key_missing',
  'key_invalid',
  'key_in_address',
  'account_banned',
  'account_not_confirmed',
  'account_disabled',
  'address_banned',
  'too_many_requests',
  'too_many_at_once'
]);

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
  const src = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : payload;
  const storage = src.storage && typeof src.storage === 'object' && !Array.isArray(src.storage)
    ? src.storage
    : null;
  if (!storage) return null;

  const usedBytes = parseNumericField(storage.used_bytes);
  if (usedBytes === null || usedBytes < 0) return null;

  const now = typeof options.now === 'function' ? options.now : Date.now;
  const checkedAt = now();
  const rawLimit = storage.limit_bytes !== undefined ? storage.limit_bytes : null;
  const limitBytes = parseNumericField(rawLimit);
  const fileLimitBytes = parseNumericField(src.limits?.file_bytes);

  if (limitBytes !== null && limitBytes > 0) {
    const freeBytes = Math.max(0, limitBytes - usedBytes);
    return {
      usedBytes,
      totalBytes: limitBytes,
      freeBytes,
      unlimited: false,
      isFull: isEffectivelyFull(limitBytes, freeBytes),
      fileLimitBytes,
      rawStorageUsedBytes: usedBytes,
      rawStorageLimitBytes: limitBytes,
      checkedAt
    };
  }

  return {
    usedBytes,
    totalBytes: null,
    freeBytes: null,
    unlimited: true,
    isFull: false,
    fileLimitBytes,
    rawStorageUsedBytes: usedBytes,
    rawStorageLimitBytes: rawLimit,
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
  const url = BYSE_ACCOUNT_INFO_URL;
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
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json'
        }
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

      const errObj = payload.error && typeof payload.error === 'object' ? payload.error : null;
      const errCode = String(errObj?.code || '').trim().toLowerCase();
      if (res.status < 200 || res.status >= 300 || errObj) {
        const rawMsg = errObj?.message || payload.message || payload.msg || `HTTP ${res.status}`;
        const msg = redactSecret(String(rawMsg), apiKey);
        const err = new Error(`BYSE Account-Info fehlgeschlagen: ${errCode ? `${errCode}: ${msg}` : msg}`);
        err.httpStatus = res.status;
        if (errCode) err.apiErrorCode = errCode;
        if (errCode === 'no_space' || res.status === 507) {
          err.storageFull = true;
          err.accountError = true;
        } else if (TRANSIENT_ERROR_CODES.has(errCode) || res.status >= 500) {
          err.transientNetwork = true;
        } else if (ACCOUNT_ERROR_CODES.has(errCode) || [401, 403, 429].includes(res.status)) {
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
