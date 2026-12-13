'use strict';

const crypto = require('crypto');
const VoeUploader = require('./voe-upload');
const { redactMegaUrl } = require('./mega-metadata');
const { parseVoeAccountStorage, isVoeStorageFull } = require('./voe-account-storage');
const { isStorageExhaustedMessage } = require('./account-rotation');

const VOE_BASE_URL = 'https://voe.sx';
const VOE_SETTINGS_URL = `${VOE_BASE_URL}/settings`;
const VOE_REMOTE_SUBMIT_URL = `${VOE_BASE_URL}/api/upload/url`;
const VOE_REMOTE_LIST_URL = `${VOE_BASE_URL}/api/upload/url/list`;
const VOE_REMOTE_DELETE_URL = `${VOE_BASE_URL}/api/upload/url/delete`;
const VOE_FILE_INFO_URL = `${VOE_BASE_URL}/api/file/info`;

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 45 * 60 * 1000;
const DEFAULT_ENCODING_POLL_INTERVAL_MS = 15000;
const DEFAULT_MISSING_GRACE_MS = 15000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const CANCEL_DELETE_TIMEOUT_MS = 3000;
const VOE_API_KEY_CACHE_TTL_MS = 30 * 60 * 1000;

const PLACEHOLDER_KEYS = new Set([
  'your_api_key',
  'your-api-key',
  'api_key',
  'apikey',
  'example',
  'null',
  'undefined',
  'none'
]);

const voeApiKeyCache = new Map();
const voeApiKeyInFlight = new Map();
const voeApiKeyEpochs = new Map();
let globalApiKeyEpoch = 0;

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
  return str.replace(/https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/[^\s"'`<>]+/gi, (m) => redactMegaUrl(m));
}

function redactErrorSecrets(err, secret, maxDepth = 5) {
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

function hashAccountKey(apiKey) {
  return `key:${crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16)}`;
}

function getApiKeyEpoch(accountKey) {
  return globalApiKeyEpoch + (voeApiKeyEpochs.get(accountKey) || 0);
}

function getCachedApiKey(accountId) {
  const entry = voeApiKeyCache.get(String(accountId));
  if (!entry) return null;
  if (Date.now() - entry.cachedAt >= VOE_API_KEY_CACHE_TTL_MS) {
    voeApiKeyCache.delete(String(accountId));
    return null;
  }
  return entry.key;
}

function setCachedApiKey(accountId, key) {
  if (!accountId || !key) return;
  voeApiKeyCache.set(String(accountId), { key, cachedAt: Date.now() });
}

function isValidApiKeyCandidate(candidate) {
  const val = String(candidate || '').trim();
  if (val.length < 16 || val.length > 128) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(val)) return false;
  if (PLACEHOLDER_KEYS.has(val.toLowerCase())) return false;
  return true;
}

function isCsrfInputTag(tag) {
  return /\b(?:name|id)\s*=\s*["'][^"']{0,60}(?:_token|csrf)[^"']{0,60}["']/i.test(tag);
}

function isApiKeyNamedInputTag(tag) {
  return /\b(?:name|id)\s*=\s*["'][^"']{0,40}api[_-]?key[^"']{0,40}["']/i.test(tag);
}

function isHiddenInputTag(tag) {
  return /\btype\s*=\s*["']hidden["']/i.test(tag);
}

function extractVoeApiKeyFromHtml(html) {
  const src = String(html || '');
  if (!src) return null;

  const inputTagMatches = src.match(/<input\b[^>]{1,600}>/gi) || [];
  for (const tag of inputTagMatches) {
    if (isCsrfInputTag(tag) || !isApiKeyNamedInputTag(tag)) continue;
    const valMatch = tag.match(/\bvalue\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i);
    if (valMatch && isValidApiKeyCandidate(valMatch[1])) return valMatch[1];
  }

  const labelRe = /api[\s_-]*key/gi;
  let labelMatch;
  while ((labelMatch = labelRe.exec(src)) !== null) {
    const windowSlice = src.slice(labelMatch.index, labelMatch.index + 1200);
    const windowInputs = windowSlice.match(/<input\b[^>]{1,600}>/gi) || [];
    for (const tag of windowInputs) {
      if (isCsrfInputTag(tag)) continue;
      if (isHiddenInputTag(tag) && !isApiKeyNamedInputTag(tag)) continue;
      const valMatch = tag.match(/\bvalue\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i);
      if (valMatch && isValidApiKeyCandidate(valMatch[1])) return valMatch[1];
    }

    const patterns = [
      /\bdata-clipboard-text\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i,
      /<code\b[^>]{0,120}>([A-Za-z0-9_-]{16,128})<\/code>/i,
      /["']?api_?key["']?\s*[:=]\s*["']([A-Za-z0-9_-]{16,128})["']/i
    ];
    for (const pattern of patterns) {
      const m = windowSlice.match(pattern);
      if (m && isValidApiKeyCandidate(m[1])) return m[1];
    }
  }

  const urlKeyMatch = src.match(/voe\.sx\/api\/[a-z0-9/_-]{1,60}\?key=([A-Za-z0-9_-]{16,128})/i);
  if (urlKeyMatch && isValidApiKeyCandidate(urlKeyMatch[1])) return urlKeyMatch[1];

  return null;
}

function createVoeStorageFullError(storage) {
  const detail = storage && storage.used && storage.total
    ? ` (${storage.used.value} ${storage.used.unit} von ${storage.total.value} ${storage.total.unit})`
    : '';
  const err = new Error(`VOE Remote Upload-Fehler: Maximum storage space of the account used up.${detail}`);
  err.storageFull = true;
  err.storageExhausted = true;
  err.accountError = true;
  err.remoteErrorCode = 'storageFull';
  return err;
}

function classifyVoeRemoteError(rawMessage, options = {}) {
  const secret = options.apiKey || '';
  const httpStatus = Number(options.httpStatus) || 0;
  const message = redactSecret(rawMessage || 'VOE Remote Upload fehlgeschlagen', secret);
  const err = new Error(message);

  if (httpStatus === 507 || isStorageExhaustedMessage(message)) {
    err.storageFull = true;
    err.storageExhausted = true;
    err.accountError = true;
    err.remoteErrorCode = 'storageFull';
    return err;
  }

  if (
    /\b509\b/.test(message)
    || /bandwidth/i.test(message)
    || /mega[^.\n]{0,30}quota/i.test(message)
    || /transfer quota/i.test(message)
    || /over quota/i.test(message)
  ) {
    err.megaQuota = true;
    err.remoteErrorCode = 'megaQuota';
    return err;
  }

  if (
    httpStatus === 429
    || /\b429\b|rate[- ]?limit|too many requests/i.test(message)
    || /quota\s*(?:exceeded|reached|full|voll|überschritten)/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'rateLimit';
    return err;
  }

  if (
    httpStatus === 401
    || httpStatus === 403
    || /\b(?:401|403)\b|invalid key|invalid api key|invalid api-key|wrong auth|unauthori[sz]ed|not authorized|forbidden/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'authError';
    return err;
  }

  if (/\b(?:banned|suspended|disabled|gesperrt|deaktiviert)\b/i.test(message)) {
    err.accountError = true;
    err.remoteErrorCode = 'accountDisabled';
    return err;
  }

  if (httpStatus >= 500) {
    err.transientNetwork = true;
  }
  err.remoteErrorCode = 'remoteFailed';
  return err;
}

async function readTextWithTimeout(res, signal, timeoutMs, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (signal && signal.aborted) {
    if (res && res.body && typeof res.body.cancel === 'function') {
      res.body.cancel().catch(() => {});
    }
    throw createAbortError();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let reader = null;
    const cancelBody = () => {
      if (reader) {
        reader.cancel().catch(() => {});
      } else if (res && res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      cancelBody();
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      cancelBody();
      const timeoutErr = new Error('VOE API Zeitüberschreitung');
      timeoutErr.transientNetwork = true;
      timeoutErr.remoteErrorCode = 'remoteFailed';
      reject(timeoutErr);
    }, timeoutMs);

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const readCapped = async () => {
      if (!res) return '';
      const contentType = getHeader(res.headers, 'content-type');
      const isExpectedJson = res.status >= 200 && res.status < 300 && /json/i.test(contentType);
      if (isExpectedJson || !res.body || typeof res.body.getReader !== 'function') {
        const text = typeof res.text === 'function' ? await res.text() : '';
        return isExpectedJson ? text : text.slice(0, maxBytes);
      }
      reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      let truncated = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (total + buf.length > maxBytes) {
            const remaining = maxBytes - total;
            if (remaining > 0) chunks.push(buf.subarray(0, remaining));
            truncated = true;
            break;
          }
          chunks.push(buf);
          total += buf.length;
        }
      } finally {
        if (truncated && reader) {
          await reader.cancel().catch(() => {});
        }
      }
      return Buffer.concat(chunks).toString('utf8');
    };

    Promise.resolve(readCapped()).then(
      (text) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(text);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal && signal.aborted) {
          reject(createAbortError());
          return;
        }
        reject(err);
      }
    );
  });
}

async function fetchJsonWithTimeout(url, fetchOpts, options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const signal = options.signal || null;
  const apiKey = options.apiKey || '';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;

  if (signal && signal.aborted) throw createAbortError();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetchImpl(url, {
      ...fetchOpts,
      signal: controller.signal
    });
    const text = await readTextWithTimeout(res, controller.signal, timeoutMs);
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (res.status === 507 || isStorageExhaustedMessage(text)) {
        throw classifyVoeRemoteError(`VOE API-Antwort war kein JSON (HTTP ${res.status})`, {
          apiKey,
          httpStatus: 507
        });
      }
      if (isCloudflareChallenge(res.status, res.headers, text) || res.status === 200 || res.status >= 500) {
        const transientErr = new Error(
          isCloudflareChallenge(res.status, res.headers, text)
            ? `VOE API lieferte Cloudflare-Schutzseite (HTTP ${res.status})`
            : `VOE API-Antwort war kein JSON (HTTP ${res.status})`
        );
        transientErr.transientNetwork = true;
        transientErr.remoteErrorCode = 'remoteFailed';
        throw transientErr;
      }
      throw classifyVoeRemoteError(`VOE API-Antwort war kein JSON (HTTP ${res.status})`, {
        apiKey,
        httpStatus: res.status
      });
    }
    if (!data || typeof data !== 'object') {
      data = {};
    }
    return { res, data };
  } catch (err) {
    if (signal && signal.aborted) throw createAbortError();
    if (timedOut || (err && err.name === 'AbortError')) {
      const timeoutErr = new Error('VOE API Zeitüberschreitung');
      timeoutErr.transientNetwork = true;
      timeoutErr.remoteErrorCode = 'remoteFailed';
      throw timeoutErr;
    }
    redactErrorSecrets(err, apiKey);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function fetchHtmlWithTimeout(url, uploader, options = {}) {
  const signal = options.signal || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;
  if (signal && signal.aborted) throw createAbortError();

  if (typeof options.fetchImpl === 'function') {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const headers = {};
      if (typeof uploader._cookieHeader === 'function' && uploader.cookies && uploader.cookies.size > 0) {
        headers.Cookie = uploader._cookieHeader();
      }
      const res = await options.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal
      });
      const html = await readTextWithTimeout(res, controller.signal, timeoutMs);
      return { res, html };
    } catch (err) {
      if (signal && signal.aborted) throw createAbortError();
      if (timedOut || (err && err.name === 'AbortError')) {
        const timeoutErr = new Error('VOE Seitenabruf Zeitüberschreitung');
        timeoutErr.transientNetwork = true;
        timeoutErr.remoteErrorCode = 'remoteFailed';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  const res = await uploader._fetch(url, {
    method: 'GET',
    signal,
    timeoutMs
  });
  const html = await readTextWithTimeout(res, signal, timeoutMs);
  return { res, html };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(createAbortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function clearVoeApiKeyCache(accountId) {
  if (accountId !== undefined && accountId !== null) {
    const key = String(accountId);
    voeApiKeyCache.delete(key);
    voeApiKeyInFlight.delete(key);
    voeApiKeyEpochs.set(key, (voeApiKeyEpochs.get(key) || 0) + 1);
    return;
  }
  voeApiKeyCache.clear();
  voeApiKeyInFlight.clear();
  globalApiKeyEpoch += 1;
}

function awaitSharedEntry(entry, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError());
  }
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.then(
      (res) => {
        entry.waiters = Math.max(0, entry.waiters - 1);
        return res;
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
        resolve(res);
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

async function performVoeApiKeyDerivation(account, options, runSignal) {
  const uploader = options.voeUploader || new VoeUploader();
  const hasSession = Boolean(uploader.cookies && uploader.cookies.size > 0);
  if (!hasSession) {
    const email = String(account.email || account.username || '').trim();
    const password = String(account.password || '');
    if (!email || !password) {
      const err = new Error('VOE API-Key fehlt und Login-Zugangsdaten sind unvollständig');
      err.accountError = true;
      throw err;
    }
    await uploader.login(email, password, runSignal);
  }

  if (runSignal && runSignal.aborted) throw createAbortError();

  const { res, html } = await fetchHtmlWithTimeout(VOE_SETTINGS_URL, uploader, {
    fetchImpl: options.fetchImpl,
    signal: runSignal,
    timeoutMs: options.timeoutMs
  });

  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`VOE Einstellungen konnten nicht geladen werden (HTTP ${res.status})`);
    if (res.status === 507 || isStorageExhaustedMessage(html)) {
      err.storageFull = true;
      err.accountError = true;
    } else if (isCloudflareChallenge(res.status, res.headers, html) || res.status >= 500) {
      err.transientNetwork = true;
    } else {
      err.accountError = true;
    }
    throw err;
  }

  const storage = parseVoeAccountStorage(html);

  const derivedKey = extractVoeApiKeyFromHtml(html);
  if (!derivedKey) {
    if (storage && isVoeStorageFull(storage, 0)) {
      throw createVoeStorageFullError(storage);
    }
    const err = new Error('VOE API-Key konnte nicht aus /settings ausgelesen werden');
    if (isCloudflareChallenge(res.status, res.headers, html)) {
      err.transientNetwork = true;
    } else {
      err.accountError = true;
    }
    throw err;
  }

  return { derivedKey, storage };
}

async function deriveVoeApiKey(account, options = {}) {
  if (!account || typeof account !== 'object') {
    const err = new Error('VOE Konto fehlt');
    err.accountError = true;
    throw err;
  }

  const directKey = typeof account.apiKey === 'string' ? account.apiKey.trim() : '';
  if (directKey && !options.forceRefresh) {
    if (account.id) setCachedApiKey(account.id, directKey);
    return directKey;
  }

  const accountKey = account.id ? String(account.id) : null;
  if (accountKey && !options.forceRefresh) {
    const cached = getCachedApiKey(accountKey);
    if (cached) return cached;
  }

  if (options.signal && options.signal.aborted) throw createAbortError();

  if (accountKey && !options.forceRefresh && !options.voeUploader) {
    const existing = voeApiKeyInFlight.get(accountKey);
    if (existing) {
      const shared = await awaitSharedEntry(existing, options.signal);
      if (shared.storage && isVoeStorageFull(shared.storage, options.fileSize || 0)) {
        throw createVoeStorageFullError(shared.storage);
      }
      return shared.derivedKey;
    }

    const epoch = getApiKeyEpoch(accountKey);
    const controller = new AbortController();
    const entry = {
      controller,
      waiters: 0,
      promise: null
    };
    entry.promise = performVoeApiKeyDerivation(account, options, controller.signal)
      .then((res) => {
        if (getApiKeyEpoch(accountKey) === epoch && (!res.storage || !isVoeStorageFull(res.storage, 0))) {
          setCachedApiKey(accountKey, res.derivedKey);
        }
        return res;
      })
      .finally(() => {
        if (voeApiKeyInFlight.get(accountKey) === entry) {
          voeApiKeyInFlight.delete(accountKey);
        }
      });
    entry.promise.catch(() => {});
    voeApiKeyInFlight.set(accountKey, entry);

    const shared = await awaitSharedEntry(entry, options.signal);
    if (shared.storage && isVoeStorageFull(shared.storage, options.fileSize || 0)) {
      throw createVoeStorageFullError(shared.storage);
    }
    return shared.derivedKey;
  }

  if (accountKey && options.forceRefresh) {
    voeApiKeyInFlight.delete(accountKey);
    voeApiKeyEpochs.set(accountKey, (voeApiKeyEpochs.get(accountKey) || 0) + 1);
  }
  const epoch = accountKey ? getApiKeyEpoch(accountKey) : 0;
  const { derivedKey, storage } = await performVoeApiKeyDerivation(account, options, options.signal || null);
  if (accountKey && getApiKeyEpoch(accountKey) === epoch && (!storage || !isVoeStorageFull(storage, 0))) {
    setCachedApiKey(accountKey, derivedKey);
  }
  if (storage && isVoeStorageFull(storage, options.fileSize || 0)) {
    throw createVoeStorageFullError(storage);
  }
  return derivedKey;
}

async function checkVoeRemoteStorage(account, fileSize = 0, options = {}) {
  if (!account || typeof account !== 'object') {
    return { checked: false, storage: null, isFull: false };
  }
  if (options.signal && options.signal.aborted) throw createAbortError();

  const uploader = options.voeUploader || new VoeUploader();
  const hasSession = Boolean(uploader.cookies && uploader.cookies.size > 0);
  const email = String(account.email || account.username || '').trim();
  const password = String(account.password || '');

  if (!hasSession) {
    if (email && password) {
      await uploader.login(email, password, options.signal || null);
    } else if (typeof options.fetchImpl !== 'function') {
      return { checked: false, storage: null, isFull: false };
    }
  }

  if (options.signal && options.signal.aborted) throw createAbortError();

  const targetUrl = options.pageUrl || VOE_SETTINGS_URL;
  const { res, html } = await fetchHtmlWithTimeout(targetUrl, uploader, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    timeoutMs: options.timeoutMs
  });

  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`VOE Speicherprüfung fehlgeschlagen (HTTP ${res.status})`);
    if (res.status === 507 || isStorageExhaustedMessage(html)) {
      err.storageFull = true;
      err.accountError = true;
    } else if (isCloudflareChallenge(res.status, res.headers, html) || res.status >= 500) {
      err.transientNetwork = true;
    } else {
      err.accountError = true;
    }
    throw err;
  }

  if (account.id && !getCachedApiKey(account.id)) {
    const derivedKey = extractVoeApiKeyFromHtml(html);
    if (derivedKey) setCachedApiKey(account.id, derivedKey);
  }

  const storage = parseVoeAccountStorage(html);
  if (storage && isVoeStorageFull(storage, fileSize)) {
    throw createVoeStorageFullError(storage);
  }

  return {
    checked: Boolean(storage),
    storage,
    isFull: false
  };
}

async function resolveKey(account, options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  return deriveVoeApiKey(account, options);
}

async function submitVoeRemoteUpload(account, megaUrl, options = {}) {
  const targetUrl = String(megaUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('VOE Remote Upload: Ungültige Quell-URL');
  }

  const key = await resolveKey(account, options);
  const form = new URLSearchParams();
  form.set('key', key);
  form.set('url', targetUrl);
  if (options.folderId !== undefined && options.folderId !== null && String(options.folderId).trim() !== '') {
    form.set('folder_id', String(options.folderId).trim());
  }

  const { res, data } = await fetchJsonWithTimeout(
    VOE_REMOTE_SUBMIT_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString()
    },
    { fetchImpl: options.fetchImpl, signal: options.signal, apiKey: key }
  );

  const apiStatus = Number(data?.status) || 0;
  if (res.status < 200 || res.status >= 300 || apiStatus >= 400 || data?.success === false) {
    const effectiveStatus = apiStatus >= 400 ? apiStatus : res.status;
    const msg = data?.msg || data?.message || data?.error || `VOE Remote Upload fehlgeschlagen (HTTP ${effectiveStatus})`;
    const err = classifyVoeRemoteError(msg, { apiKey: key, httpStatus: effectiveStatus });
    if (err.remoteErrorCode === 'authError' && account && account.id) {
      clearVoeApiKeyCache(account.id);
    }
    throw err;
  }

  const src = data?.result && typeof data.result === 'object' ? data.result : data;
  const rawQueueId = src?.queueID ?? src?.queue_id ?? src?.id ?? data?.queueID ?? data?.queue_id ?? null;
  const queueId = rawQueueId !== null && rawQueueId !== undefined && String(rawQueueId).trim() !== ''
    ? rawQueueId
    : null;
  const fileCode = String(
    src?.file_code ?? src?.fileCode ?? src?.filecode ?? data?.file_code ?? data?.fileCode ?? ''
  ).trim() || null;

  if (!queueId && !fileCode) {
    const msg = data?.msg || data?.message || 'VOE Remote Upload lieferte weder queueID noch file_code';
    const err = classifyVoeRemoteError(msg, { apiKey: key, httpStatus: res.status });
    if (err.remoteErrorCode === 'authError' && account && account.id) {
      clearVoeApiKeyCache(account.id);
    }
    throw err;
  }

  return {
    queueId,
    fileCode,
    accountId: account?.id || null,
    submittedAt: Date.now()
  };
}

async function deleteVoeRemoteQueueItem(apiKey, target = {}, options = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return false;
  const form = new URLSearchParams();
  form.set('key', key);
  if (target.queueId !== undefined && target.queueId !== null && String(target.queueId).trim() !== '') {
    form.set('queue_id', String(target.queueId).trim());
    form.set('id', String(target.queueId).trim());
  }
  if (target.fileCode) {
    form.set('file_code', String(target.fileCode).trim());
  }

  try {
    await fetchJsonWithTimeout(
      VOE_REMOTE_DELETE_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: form.toString()
      },
      {
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        apiKey: key,
        timeoutMs: options.timeoutMs
      }
    );
    return true;
  } catch {
    return false;
  }
}

async function fetchVoeFileInfo(apiKey, fileCode, options = {}) {
  const key = String(apiKey || '').trim();
  const code = String(fileCode || '').trim();
  if (!key || !code) {
    return {
      exists: false,
      status: 400,
      itemStatus: 400,
      hasContent: false,
      isDeleted: false,
      hasError: false,
      fileCode: code,
      name: '',
      title: '',
      length: 0,
      fileSize: 0,
      raw: null
    };
  }

  const url = `${VOE_FILE_INFO_URL}?key=${encodeURIComponent(key)}&file_code=${encodeURIComponent(code)}`;
  const { res, data } = await fetchJsonWithTimeout(
    url,
    {
      method: 'GET',
      headers: { Accept: 'application/json' }
    },
    { fetchImpl: options.fetchImpl, signal: options.signal, apiKey: key }
  );

  const apiStatus = Number(data?.status) || 0;
  const effectiveStatus = apiStatus >= 400 ? apiStatus : res.status;
  const outerStatus = apiStatus >= 400 ? apiStatus : (res.status < 200 || res.status >= 300 ? res.status : (apiStatus || res.status));
  const isOuterNotFound = res.status === 404 || apiStatus === 404;
  if (
    !isOuterNotFound
    && (
      res.status >= 500
      || apiStatus >= 500
      || [401, 403, 429].includes(res.status)
      || [401, 403, 429].includes(apiStatus)
      || res.status < 200
      || res.status >= 400
      || (data?.success === false && apiStatus >= 400)
    )
  ) {
    const msg = data?.msg || data?.message || data?.error || `VOE File-Info fehlgeschlagen (HTTP ${effectiveStatus})`;
    throw classifyVoeRemoteError(msg, { apiKey: key, httpStatus: effectiveStatus });
  }

  if (data?.success === false && !isOuterNotFound) {
    const msg = String(data?.msg || data?.message || data?.error || '').trim();
    if (msg) {
      const classified = classifyVoeRemoteError(msg, { apiKey: key, httpStatus: outerStatus });
      if (classified.accountError || classified.storageFull || classified.transientNetwork) {
        throw classified;
      }
    }
  }

  const rawResult = Array.isArray(data?.result) ? data.result[0] : data?.result;
  const info = rawResult && typeof rawResult === 'object' ? rawResult : data;
  const itemStatus = info && info.status !== undefined && info.status !== null
    ? Number(info.status)
    : outerStatus;
  const returnedCode = String(info?.fileCode ?? info?.file_code ?? info?.filecode ?? '').trim();
  const isDeleted = info?.deleted === true
    || info?.deleted === 1
    || (typeof info?.deleted === 'string' && info.deleted.trim() !== '' && info.deleted.trim() !== '0' && info.deleted.trim().toLowerCase() !== 'false');
  const hasError = Boolean(info?.error)
    && String(info.error).trim() !== '0'
    && String(info.error).trim().toLowerCase() !== 'false';
  const exists = res.status >= 200
    && res.status < 300
    && data?.success !== false
    && outerStatus === 200
    && itemStatus === 200
    && returnedCode.toLowerCase() === code.toLowerCase()
    && !isDeleted
    && !hasError;
  const rawFileSize = Number(info?.file_size ?? info?.fileSize ?? info?.size);
  const fileSize = Number.isFinite(rawFileSize) && rawFileSize > 0 ? rawFileSize : 0;
  const rawLength = Number(info?.length);
  const length = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0;
  const hasContent = exists && fileSize > 0;

  return {
    exists,
    status: outerStatus,
    itemStatus,
    hasContent,
    isDeleted,
    hasError,
    errorText: hasError ? String(info.error).trim() : '',
    fileCode: returnedCode || code,
    name: String(info?.name || info?.title || '').trim(),
    title: String(info?.title || info?.name || '').trim(),
    length,
    fileSize,
    raw: data
  };
}

function buildVoeResult(fileCode, name = '') {
  const code = String(fileCode || '').trim();
  return {
    file_code: code,
    download_url: `${VOE_BASE_URL}/${code}`,
    embed_url: `${VOE_BASE_URL}/e/${code}`,
    name: String(name || '').trim()
  };
}

function extractQueueItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.result)) return payload.result;
  if (Array.isArray(payload?.list)) return payload.list;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function findMatchingQueueItem(items, job) {
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemQueueId = item.id ?? item.queueID ?? item.queue_id ?? null;
    if (job.queueId !== null && itemQueueId !== null && String(itemQueueId) === String(job.queueId)) {
      return item;
    }
    const itemFileCode = String(item.file_code ?? item.fileCode ?? item.filecode ?? '').trim();
    if (job.fileCode && itemFileCode && itemFileCode.toLowerCase() === job.fileCode.toLowerCase()) {
      return item;
    }
  }
  return null;
}

function createVoeRemotePoller(options = {}) {
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  const defaultMaxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
  const missingGraceMs = options.missingGraceMs !== undefined && Number.isFinite(Number(options.missingGraceMs))
    ? Math.max(0, Number(options.missingGraceMs))
    : DEFAULT_MISSING_GRACE_MS;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const buckets = new Map();
  let disposed = false;

  function scheduleBucket(bucket) {
    if (disposed || bucket.polling || bucket.timer !== null || bucket.jobs.size === 0) return;
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      pollBucket(bucket);
    }, pollIntervalMs);
  }

  function cleanupBucketIfEmpty(bucket) {
    if (bucket.jobs.size === 0) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      if (bucket.controller) {
        bucket.controller.abort();
      }
      if (buckets.get(bucket.key) === bucket) {
        buckets.delete(bucket.key);
      }
    }
  }

  function detachJob(bucket, job) {
    bucket.jobs.delete(job);
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    cleanupBucketIfEmpty(bucket);
  }

  function sendDeleteOnce(bucket, job, timeoutMs) {
    if (job.deleteSent) return Promise.resolve(false);
    job.deleteSent = true;
    return deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl, timeoutMs });
  }

  function rejectBucketForAccountError(bucket, err) {
    if (err && err.remoteErrorCode === 'authError' && bucket.accountId) {
      clearVoeApiKeyCache(bucket.accountId);
    }
    for (const job of [...bucket.jobs]) {
      detachJob(bucket, job);
      job.reject(err);
    }
  }

  function combineJobSignal(bucket, job) {
    if (!job.signal) return bucket.controller.signal;
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([job.signal, bucket.controller.signal]);
    }
    return job.signal;
  }

  async function confirmCompletedJob(bucket, job) {
    if (disposed || !bucket.jobs.has(job)) return;
    if (!job.fileCode) {
      await sendDeleteOnce(bucket, job, 5000);
      if (disposed || !bucket.jobs.has(job)) return;
      const err = classifyVoeRemoteError('VOE Remote Upload abgeschlossen, aber kein file_code vorhanden', {
        apiKey: bucket.apiKey
      });
      detachJob(bucket, job);
      job.reject(err);
      return;
    }

    const info = await fetchVoeFileInfo(bucket.apiKey, job.fileCode, { fetchImpl, signal: combineJobSignal(bucket, job) });
    if (disposed || !bucket.jobs.has(job)) return;
    if (info.exists && info.fileSize > 0) {
      detachJob(bucket, job);
      job.resolve(buildVoeResult(info.fileCode || job.fileCode, info.name || info.title));
      return;
    }

    job.missingInfoRetries += 1;
    if (job.missingInfoRetries >= 2) {
      await sendDeleteOnce(bucket, job, 5000);
      if (disposed || !bucket.jobs.has(job)) return;
      const detail = info.exists && info.fileSize <= 0
        ? ' (0 Bytes)'
        : (info.itemStatus === 404 ? ' (HTTP 404)' : '');
      const err = classifyVoeRemoteError(
        `VOE Datei ${job.fileCode} nach Remote Upload nicht über /api/file/info bestätigt${detail}`,
        { apiKey: bucket.apiKey }
      );
      err.remoteErrorCode = 'remoteFailed';
      detachJob(bucket, job);
      job.reject(err);
    }
  }

  async function processJob(bucket, job, items) {
    if (disposed || !bucket.jobs.has(job)) return;

    if (job.signal && job.signal.aborted) {
      detachJob(bucket, job);
      sendDeleteOnce(bucket, job, CANCEL_DELETE_TIMEOUT_MS).catch(() => {});
      job.reject(createAbortError());
      return;
    }

    if (now() - job.startedAt >= job.maxWaitMs) {
      detachJob(bucket, job);
      await sendDeleteOnce(bucket, job, 5000);
      const err = classifyVoeRemoteError('VOE Remote Upload Zeitüberschreitung', { apiKey: bucket.apiKey });
      err.timedOut = true;
      job.reject(err);
      return;
    }

    const item = findMatchingQueueItem(items, job);
    if (!item) {
      let lastInfo = null;
      if (job.fileCode) {
        try {
          lastInfo = await fetchVoeFileInfo(bucket.apiKey, job.fileCode, {
            fetchImpl,
            signal: combineJobSignal(bucket, job)
          });
          if (disposed || !bucket.jobs.has(job)) return;
          if (lastInfo.exists && lastInfo.fileSize > 0) {
            detachJob(bucket, job);
            job.resolve(buildVoeResult(lastInfo.fileCode || job.fileCode, lastInfo.name || lastInfo.title));
            return;
          }
        } catch (infoErr) {
          if (disposed || !bucket.jobs.has(job)) return;
          if (job.signal && job.signal.aborted) {
            detachJob(bucket, job);
            sendDeleteOnce(bucket, job, CANCEL_DELETE_TIMEOUT_MS).catch(() => {});
            job.reject(createAbortError());
            return;
          }
          if (infoErr && infoErr.accountError) {
            if (infoErr.remoteErrorCode === 'authError' && bucket.accountId) {
              clearVoeApiKeyCache(bucket.accountId);
            }
            detachJob(bucket, job);
            job.reject(infoErr);
            return;
          }
          if (now() - job.startedAt >= job.maxWaitMs) {
            detachJob(bucket, job);
            job.reject(classifyVoeRemoteError(infoErr?.message || 'VOE Remote Upload fehlgeschlagen', { apiKey: bucket.apiKey }));
          }
          return;
        }
      }
      if (disposed || !bucket.jobs.has(job)) return;
      job.missingPolls += 1;
      if (!job.seenInList && now() - job.startedAt < missingGraceMs) {
        return;
      }
      detachJob(bucket, job);
      await sendDeleteOnce(bucket, job, 5000);
      const detail = lastInfo && lastInfo.exists && lastInfo.fileSize <= 0
        ? ' (0 Bytes)'
        : (lastInfo && !lastInfo.exists && lastInfo.itemStatus === 404 ? ' (HTTP 404)' : '');
      const err = classifyVoeRemoteError(
        `VOE Remote Upload Eintrag ist ohne bestätigte Datei aus der Queue verschwunden${detail}`,
        { apiKey: bucket.apiKey }
      );
      err.remoteErrorCode = 'remoteFailed';
      job.reject(err);
      return;
    }

    job.seenInList = true;
    job.missingPolls = 0;

    const itemFileCode = String(item.file_code ?? item.fileCode ?? item.filecode ?? '').trim();
    if (itemFileCode && !job.fileCode) {
      job.fileCode = itemFileCode;
    }

    const status = Number(item.status);
    const loadedSize = Number(item.loaded_size) || 0;
    const totalSize = Number(item.total_size) || 0;
    if (totalSize > 0) job.lastTotalSize = totalSize;
    if (loadedSize > 0) job.lastLoadedSize = loadedSize;

    if (status === 3) {
      if (typeof job.onDetail === 'function') {
        try {
          job.onDetail({
            status: 3,
            percent: 100,
            loaded_size: job.lastTotalSize || job.lastLoadedSize || 0,
            total_size: job.lastTotalSize || job.lastLoadedSize || 0,
            speed: 0,
            status_note: String(item.status_note || 'Completed.')
          });
        } catch {}
      }
      try {
        await confirmCompletedJob(bucket, job);
      } catch (confirmErr) {
        if (disposed || !bucket.jobs.has(job)) return;
        if (job.signal && job.signal.aborted) {
          detachJob(bucket, job);
          sendDeleteOnce(bucket, job, CANCEL_DELETE_TIMEOUT_MS).catch(() => {});
          job.reject(createAbortError());
        } else if (confirmErr && confirmErr.accountError) {
          if (confirmErr.remoteErrorCode === 'authError' && bucket.accountId) {
            clearVoeApiKeyCache(bucket.accountId);
          }
          detachJob(bucket, job);
          job.reject(confirmErr);
        } else if (now() - job.startedAt >= job.maxWaitMs) {
          detachJob(bucket, job);
          job.reject(classifyVoeRemoteError(confirmErr?.message || 'VOE Remote Upload Bestätigung fehlgeschlagen', { apiKey: bucket.apiKey }));
        }
      }
      return;
    }

    if (status === 4) {
      const reason = String(item.status_note || item.error || item.msg || 'VOE Remote Upload fehlgeschlagen');
      detachJob(bucket, job);
      await sendDeleteOnce(bucket, job, 5000);
      job.reject(classifyVoeRemoteError(reason, { apiKey: bucket.apiKey }));
      return;
    }

    const rawPercent = item.percent !== undefined && item.percent !== null ? Number(item.percent) : NaN;
    const percent = Number.isFinite(rawPercent)
      ? rawPercent
      : (totalSize > 0 ? Math.min(100, Math.round((loadedSize / totalSize) * 100)) : 0);

    if (typeof job.onDetail === 'function') {
      try {
        job.onDetail({
          status: Number.isFinite(status) ? status : 1,
          percent,
          loaded_size: loadedSize,
          total_size: totalSize,
          speed: item.speed !== undefined ? item.speed : null,
          status_note: String(item.status_note || '')
        });
      } catch {}
    }
  }

  async function pollBucket(bucket) {
    if (disposed || bucket.jobs.size === 0) {
      cleanupBucketIfEmpty(bucket);
      return;
    }
    bucket.polling = true;
    try {
      const listUrl = `${VOE_REMOTE_LIST_URL}?key=${encodeURIComponent(bucket.apiKey)}`;
      const { res, data } = await fetchJsonWithTimeout(
        listUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json' }
        },
        { fetchImpl, apiKey: bucket.apiKey, signal: bucket.controller.signal }
      );

      if (disposed || bucket.jobs.size === 0) return;

      const apiStatus = Number(data?.status) || 0;
      if (res.status < 200 || res.status >= 300 || apiStatus >= 400 || data?.success === false) {
        const effectiveStatus = apiStatus >= 400 ? apiStatus : res.status;
        const msg = data?.msg || data?.message || data?.error || `VOE Queue-Abfrage fehlgeschlagen (HTTP ${effectiveStatus})`;
        const err = classifyVoeRemoteError(msg, { apiKey: bucket.apiKey, httpStatus: effectiveStatus });
        if (err.accountError) {
          rejectBucketForAccountError(bucket, err);
          return;
        }
        throw err;
      }

      const items = extractQueueItems(data);
      await Promise.allSettled([...bucket.jobs].map((job) => processJob(bucket, job, items)));
    } catch (err) {
      if (disposed || bucket.controller.signal.aborted) return;
      if (err && err.accountError) {
        rejectBucketForAccountError(bucket, err);
        return;
      }
      const currentNow = now();
      for (const job of [...bucket.jobs]) {
        if (currentNow - job.startedAt >= job.maxWaitMs) {
          detachJob(bucket, job);
          await sendDeleteOnce(bucket, job, 5000);
          const timeoutErr = classifyVoeRemoteError(err?.message || 'VOE Remote Upload Zeitüberschreitung', {
            apiKey: bucket.apiKey
          });
          timeoutErr.timedOut = true;
          job.reject(timeoutErr);
        }
      }
    } finally {
      bucket.polling = false;
      if (bucket.jobs.size > 0 && !disposed) {
        scheduleBucket(bucket);
      } else {
        cleanupBucketIfEmpty(bucket);
      }
    }
  }

  function track(jobSpec) {
    if (disposed) return Promise.reject(createAbortError('VOE remote poller disposed'));
    const apiKey = String(jobSpec?.apiKey || jobSpec?.account?.apiKey || '').trim();
    if (!apiKey) {
      const err = new Error('VOE Remote Poller: API-Key fehlt');
      err.accountError = true;
      return Promise.reject(err);
    }

    const signal = jobSpec?.signal || null;
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    const accountId = jobSpec?.account?.id ? String(jobSpec.account.id) : null;
    const accountKey = accountId || hashAccountKey(apiKey);
    let bucket = buckets.get(accountKey);
    if (!bucket) {
      bucket = {
        key: accountKey,
        accountId,
        apiKey,
        jobs: new Set(),
        timer: null,
        polling: false,
        controller: new AbortController()
      };
      buckets.set(accountKey, bucket);
    } else {
      bucket.apiKey = apiKey;
      if (accountId) bucket.accountId = accountId;
      if (bucket.controller.signal.aborted) {
        bucket.controller = new AbortController();
      }
    }

    return new Promise((resolve, reject) => {
      const job = {
        queueId: jobSpec.queueId ?? null,
        fileCode: jobSpec.fileCode ? String(jobSpec.fileCode).trim() : null,
        signal,
        onDetail: typeof jobSpec.onDetail === 'function' ? jobSpec.onDetail : null,
        maxWaitMs: Math.max(100, Number(jobSpec.maxWaitMs) || defaultMaxWaitMs),
        startedAt: now(),
        seenInList: false,
        missingPolls: 0,
        missingInfoRetries: 0,
        deleteSent: false,
        lastTotalSize: 0,
        lastLoadedSize: 0,
        resolve,
        reject,
        onAbort: null
      };

      if (signal) {
        job.onAbort = () => {
          detachJob(bucket, job);
          sendDeleteOnce(bucket, job, CANCEL_DELETE_TIMEOUT_MS).catch(() => {});
          reject(createAbortError());
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }

      bucket.jobs.add(job);
      scheduleBucket(bucket);
    });
  }

  function getActiveCount() {
    let total = 0;
    for (const bucket of buckets.values()) total += bucket.jobs.size;
    return total;
  }

  function dispose() {
    disposed = true;
    for (const bucket of buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      if (bucket.controller) {
        bucket.controller.abort();
      }
      for (const job of [...bucket.jobs]) {
        if (job.signal && job.onAbort) {
          job.signal.removeEventListener('abort', job.onAbort);
        }
        job.reject(createAbortError('VOE remote poller disposed'));
      }
      bucket.jobs.clear();
    }
    buckets.clear();
  }

  return Object.freeze({
    track,
    getActiveCount,
    dispose
  });
}

async function waitForVoeEncodingReady(account, fileCode, options = {}) {
  const code = String(fileCode || '').trim();
  if (!code) throw new Error('VOE Encoding-Prüfung: fileCode fehlt');

  const key = await resolveKey(account, options);
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs) || DEFAULT_ENCODING_POLL_INTERVAL_MS);
  const maxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const signal = options.signal || null;
  const onDetail = typeof options.onDetail === 'function' ? options.onDetail : null;

  const deadline = now() + maxWaitMs;
  let consecutiveTransient = 0;
  let consecutiveNotFound = 0;

  while (now() <= deadline) {
    if (signal && signal.aborted) throw createAbortError();

    let info;
    try {
      info = await fetchVoeFileInfo(key, code, { fetchImpl, signal });
      consecutiveTransient = 0;
    } catch (err) {
      if ((signal && signal.aborted) || (err && err.name === 'AbortError')) {
        throw createAbortError();
      }
      if (err && err.accountError) {
        if (err.remoteErrorCode === 'authError' && account && account.id) {
          clearVoeApiKeyCache(account.id);
        }
        throw err;
      }
      if (now() >= deadline) throw err;
      consecutiveTransient += 1;
      const backoff = Math.min(pollIntervalMs * (2 ** Math.min(consecutiveTransient - 1, 3)), 60000);
      await sleep(Math.min(backoff, Math.max(10, deadline - now())), signal);
      continue;
    }

    if (info.isDeleted || info.hasError) {
      const detail = info.isDeleted ? 'Datei wurde gelöscht' : (info.errorText || 'Datei nicht verfügbar');
      const err = classifyVoeRemoteError(`VOE Encoding fehlgeschlagen für ${code}: ${detail}`, { apiKey: key });
      err.remoteErrorCode = 'remoteFailed';
      throw err;
    }

    if (!info.exists && (info.itemStatus === 404 || info.status === 404)) {
      consecutiveNotFound += 1;
      if (consecutiveNotFound >= 3) {
        const err = classifyVoeRemoteError(`VOE Datei ${code} beim Encoding nicht gefunden (HTTP 404)`, { apiKey: key });
        err.remoteErrorCode = 'remoteFailed';
        throw err;
      }
    } else if (info.exists) {
      consecutiveNotFound = 0;
    }

    const ready = info.exists && info.fileSize > 0 && info.length > 0;
    if (onDetail) {
      try {
        onDetail({
          fileCode: code,
          fileSize: info.fileSize,
          length: info.length,
          ready,
          name: info.name
        });
      } catch {}
    }

    if (ready) {
      return {
        ...buildVoeResult(info.fileCode || code, info.name || info.title),
        length: info.length,
        fileSize: info.fileSize
      };
    }

    if (now() >= deadline) break;
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())), signal);
  }

  const err = new Error(`VOE Encoding für ${code} hat das Zeitlimit überschritten`);
  err.timedOut = true;
  err.remoteErrorCode = 'encodingTimeout';
  throw err;
}

module.exports = {
  VOE_BASE_URL,
  VOE_REMOTE_SUBMIT_URL,
  VOE_REMOTE_LIST_URL,
  VOE_REMOTE_DELETE_URL,
  VOE_FILE_INFO_URL,
  extractVoeApiKeyFromHtml,
  classifyVoeRemoteError,
  deriveVoeApiKey,
  checkVoeRemoteStorage,
  clearVoeApiKeyCache,
  submitVoeRemoteUpload,
  deleteVoeRemoteQueueItem,
  fetchVoeFileInfo,
  createVoeRemotePoller,
  waitForVoeEncodingReady
};
