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
const HARD_UNLIMITED_UPPER_BYTES = 40.05 * TIB;

const storageCache = new Map();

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

  if (usedBytes >= HARD_UNLIMITED_LOWER_BYTES && usedBytes <= HARD_UNLIMITED_UPPER_BYTES) {
    const totalBytes = HARD_UNLIMITED_CAP_BYTES;
    const freeBytes = Math.max(0, totalBytes - usedBytes);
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
    storageCache.delete(String(accountId));
    return;
  }
  storageCache.clear();
}

async function fetchByseAccountStorage(accountOrKey, options = {}) {
  const apiKey = resolveApiKey(accountOrKey);
  if (!apiKey) {
    const err = new Error('BYSE Kontoabfrage: API-Key fehlt');
    err.accountError = true;
    throw err;
  }

  const cacheKey = resolveCacheKey(accountOrKey, options);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;

  if (!options.forceRefresh) {
    const cached = getCachedByseAccountStorage(cacheKey, { cacheTtlMs, now });
    if (cached) return cached;
  }

  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const url = `${BYSE_ACCOUNT_INFO_URL}?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timeout);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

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
      if (res.status >= 500) err.transientNetwork = true;
      throw err;
    }

    if (res.status < 200 || res.status >= 300 || (payload.status && Number(payload.status) >= 400)) {
      const status = Number(payload.status) || res.status;
      const msg = String(payload.msg || payload.message || `HTTP ${status}`).replaceAll(apiKey, '<redacted>');
      const err = new Error(`BYSE Account-Info fehlgeschlagen: ${msg}`);
      if (status >= 500) err.transientNetwork = true;
      else if (status === 401 || status === 403) err.accountError = true;
      throw err;
    }

    const parsed = parseByseAccountInfo(payload, { now });
    if (!parsed) {
      throw new Error('BYSE Account-Info enthält keine gültigen Speicherdaten');
    }

    storageCache.set(cacheKey, parsed);
    return { ...parsed };
  } catch (err) {
    if (err && err.message && apiKey) {
      const encoded = encodeURIComponent(apiKey);
      err.message = String(err.message).replaceAll(apiKey, '<redacted>').replaceAll(encoded, '<redacted>');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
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
