const { statUploadFile, readUploadFile } = require('./upload-file-io');
const path = require('path');
const crypto = require('crypto');
const { request, Agent } = require('undici');
const { parseVoeAccountStorage, isVoeStorageFull } = require('./voe-account-storage');
const { isStorageExhaustedMessage, classifyAccountFailure } = require('./account-rotation');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('./http-error-utils');

const BASE_URL = 'https://voe.sx';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UPLOAD_TIMEOUT = 1800000;
const UPLOAD_STALL_TIMEOUT_MS = 120000;
const RESPONSE_BODY_TIMEOUT_MS = 30000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const CONTROL_TIMEOUT_MS = 30000;
const CONTROL_TRANSIENT_RETRIES = 3;
const CONTROL_RETRY_BASE_DELAYS_MS = [1200, 2500, 5000];
const CONTROL_RETRY_AFTER_CAP_MS = 15000;
const TRANSIENT_CONTROL_STATUSES = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);
const RESULT_POLL_ATTEMPTS = 10;
const RESULT_POLL_DELAY_MS = 2000;
const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mpg|mpeg|3gp|ogv)$/i;

const FILE_CODES_CACHE_TTL_MS = 5 * 60 * 1000;
const UPLOAD_PARAMS_CACHE_TTL_MS = 90 * 1000;
const CONTROL_CACHE_MAX_ENTRIES = 128;

const UPLOAD_AGENT_OPTIONS = {
  connectTimeout: 15_000,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connect: {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: 256 * 1024
  }
};
const uploadAgent = new Agent(UPLOAD_AGENT_OPTIONS);

const cacheConfig = {
  fileCodesTtlMs: FILE_CODES_CACHE_TTL_MS,
  uploadParamsTtlMs: UPLOAD_PARAMS_CACHE_TTL_MS,
  maxEntries: CONTROL_CACHE_MAX_ENTRIES
};
const fileCodesCache = new Map();
const fileCodesInFlight = new Map();
const claimedFileCodesCache = new Map();
const uploadParamsCache = new Map();
const uploadParamsInFlight = new Map();
const fileCodesEpoch = new Map();
const uploadParamsEpoch = new Map();
const CLAIMED_CODES_MAX_PER_SESSION = 500;

function hashSessionToken(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 24);
}

function bumpEpoch(epochMap, key) {
  if (!key) return;
  epochMap.set(key, (epochMap.get(key) || 0) + 1);
  if (epochMap.size > cacheConfig.maxEntries * 4) {
    const oldest = epochMap.keys().next().value;
    epochMap.delete(oldest);
  }
}

function pruneControlCache(cacheMap, ttlMs, maxEntries, now) {
  for (const [k, entry] of cacheMap.entries()) {
    if (!entry || now - entry.cachedAt >= ttlMs) {
      cacheMap.delete(k);
    }
  }
  while (cacheMap.size > maxEntries) {
    const oldestKey = cacheMap.keys().next().value;
    cacheMap.delete(oldestKey);
  }
}

function raceWithAbortSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function awaitSharedControlCall(inFlightMap, key, signal, runner) {
  if (signal && signal.aborted) throw createAbortError();
  let entry = inFlightMap.get(key);
  let isLeader = false;
  if (!entry) {
    isLeader = true;
    const controller = new AbortController();
    entry = {
      controller,
      waiters: 0,
      settled: false,
      promise: null
    };
    const sharedPromise = Promise.resolve().then(() => runner(controller.signal)).finally(() => {
      entry.settled = true;
      if (inFlightMap.get(key) === entry) {
        inFlightMap.delete(key);
      }
    });
    sharedPromise.catch(() => {});
    entry.promise = sharedPromise;
    inFlightMap.set(key, entry);
  }
  entry.waiters += 1;
  let released = false;
  const releaseWaiter = () => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0 && !entry.settled && !entry.controller.signal.aborted) {
      entry.controller.abort();
    }
  };
  const onAbort = () => releaseWaiter();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const value = await raceWithAbortSignal(entry.promise, signal);
    return { value, isLeader };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    releaseWaiter();
  }
}

function isCsrfOrForbiddenError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
  if (err.storageFull === true || err.transientNetwork === true) return false;
  const status = Number(err.httpStatus) || 0;
  if (status === 403 || status === 419) return true;
  const msg = String(err.message || '');
  if (/csrf|token mismatch|page expired|\b419\b/i.test(msg)) return true;
  return false;
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isSocketClosedError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
  const seen = new Set();
  let cur = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8 && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (cur.name === 'AbortError' || cur.code === 'ABORT_ERR') return false;
    const code = typeof cur.code === 'string' ? cur.code.trim().toUpperCase() : '';
    if (code === 'UND_ERR_SOCKET') return true;
    if (typeof cur.message === 'string' && /other side closed/i.test(cur.message)) return true;
    cur = cur.cause;
  }
  return false;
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

function parseRetryAfterMs(headers) {
  const raw = getHeader(headers, 'retry-after').trim();
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(Math.round(secs * 1000), CONTROL_RETRY_AFTER_CAP_MS);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, CONTROL_RETRY_AFTER_CAP_MS);
  }
  return 0;
}

function isTransientControlStatus(statusCode, headers, bodyText) {
  const code = Number(statusCode) || 0;
  return TRANSIENT_CONTROL_STATUSES.has(code) || code >= 500 || isCloudflareChallenge(code, headers, bodyText);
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

function isVoeOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'voe.sx' || host.endsWith('.voe.sx');
  } catch {
    return false;
  }
}

function isLoginUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return /^\/login\/?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  if (hasControlChars(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || (!parsed.hostname.includes('.') && !parsed.hostname.startsWith('['))) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizeHeaderValue(value) {
  let out = '';
  const src = String(value || '');
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += ' ';
    } else {
      out += src[i];
    }
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

function encodeRFC5987(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function clampUtf8Filename(rawName, maxBytes = 180) {
  const clean = sanitizeHeaderValue(rawName) || 'upload.bin';
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  const rawExt = path.extname(clean);
  const ext = rawExt && Buffer.byteLength(rawExt, 'utf8') <= 16 ? rawExt : '';
  const base = ext ? clean.slice(0, clean.length - ext.length) : clean;
  const budget = Math.max(1, maxBytes - Buffer.byteLength(ext, 'utf8'));
  let result = '';
  let used = 0;
  for (const ch of Array.from(base)) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > budget) break;
    result += ch;
    used += bytes;
  }
  return (result.trim() || 'upload') + ext;
}

function clampAsciiFilename(asciiName, maxBytes = 180) {
  if (asciiName.length <= maxBytes) return asciiName;
  const rawExt = path.extname(asciiName);
  const ext = rawExt && rawExt.length <= 16 ? rawExt : '';
  const base = ext ? asciiName.slice(0, asciiName.length - ext.length) : asciiName;
  const budget = Math.max(1, maxBytes - ext.length);
  let cut = base.slice(0, budget);
  if (cut.endsWith('%2')) cut = cut.slice(0, -2);
  else if (cut.endsWith('%')) cut = cut.slice(0, -1);
  return (cut.trim() || 'upload') + ext;
}

function toAsciiFallbackFilename(name) {
  const translit = name
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/Ä/g, 'Ae')
    .replace(/Ö/g, 'Oe')
    .replace(/Ü/g, 'Ue')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  let ascii = '';
  for (let i = 0; i < translit.length; i++) {
    const code = translit.charCodeAt(i);
    ascii += code >= 0x20 && code <= 0x7e ? translit[i] : '_';
  }
  return clampAsciiFilename((ascii.trim() || 'upload.bin').replace(/"/g, '%22'), 180);
}

function formatMultipartFilenameParams(fileName) {
  const clamped = clampUtf8Filename(fileName, 180);
  let hasNonAscii = false;
  for (let i = 0; i < clamped.length; i++) {
    if (clamped.charCodeAt(i) > 0x7e) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) {
    return `filename="${clampAsciiFilename(clamped.replace(/"/g, '%22'), 180)}"`;
  }
  return `filename="${toAsciiFallbackFilename(clamped)}"; filename*=UTF-8''${encodeRFC5987(clamped)}`;
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;|&#x0*27;/gi, "'")
    .replace(/&nbsp;|&#0*160;|&#x0*a0;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function normalizeTitleBase(value) {
  return decodeHtmlEntities(value)
    .trim()
    .replace(VIDEO_EXT_RE, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeTitleTranslit(value) {
  return decodeHtmlEntities(value)
    .trim()
    .replace(VIDEO_EXT_RE, '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function titlesMatch(localName, serverTitle) {
  const localBase = normalizeTitleBase(localName);
  const serverBase = normalizeTitleBase(serverTitle);
  if (!localBase || !serverBase) return false;

  const localTranslit = normalizeTitleTranslit(localName);
  const serverTranslit = normalizeTitleTranslit(serverTitle);
  const localForms = localBase === localTranslit ? [localBase] : [localBase, localTranslit];
  const serverForms = serverBase === serverTranslit ? [serverBase] : [serverBase, serverTranslit];

  for (const a of localForms) {
    for (const b of serverForms) {
      if (a === b) return true;
      if (a.length >= 80 && b.length >= 80 && a.startsWith(b)) return true;
    }
  }
  return false;
}

async function readUndiciBodyCapped(body, statusCode, headers, maxBytes = MAX_ERROR_BODY_BYTES) {
  const contentType = getHeader(headers, 'content-type');
  const isExpectedJson = statusCode >= 200 && statusCode < 300 && /json/i.test(contentType);
  if (isExpectedJson || !body || typeof body[Symbol.asyncIterator] !== 'function') {
    const text = body && typeof body.text === 'function' ? await body.text() : '';
    return isExpectedJson ? text : text.slice(0, maxBytes);
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + buf.length > maxBytes) {
      const remaining = maxBytes - total;
      if (remaining > 0) chunks.push(buf.subarray(0, remaining));
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  if (truncated && typeof body.destroy === 'function') {
    try { body.destroy(); } catch {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readResponseTextWithTimeout(res, signal, timeoutMs = CONTROL_TIMEOUT_MS, label = 'VOE Antwort', maxBytes = MAX_ERROR_BODY_BYTES) {
  if (signal && signal.aborted) {
    if (res && res.body && typeof res.body.cancel === 'function') {
      res.body.cancel().catch(() => {});
    }
    return Promise.reject(createAbortError());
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
      const err = new Error(`${label} Zeitüberschreitung`);
      err.transientNetwork = true;
      reject(err);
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

function readUndiciBodyWithTimeout(body, signal, timeoutMs = RESPONSE_BODY_TIMEOUT_MS, statusCode = 200, headers = null) {
  if (signal && signal.aborted) {
    if (body && typeof body.destroy === 'function') {
      try { body.destroy(); } catch {}
    }
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const destroyBody = () => {
      if (body && typeof body.destroy === 'function') {
        try { body.destroy(); } catch {}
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
      destroyBody();
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyBody();
      const err = new Error('VOE Upload-Antwort Zeitüberschreitung');
      err.transientNetwork = true;
      reject(err);
    }, timeoutMs);

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve(readUndiciBodyCapped(body, statusCode, headers, MAX_ERROR_BODY_BYTES)).then(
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

class VoeUploader {
  constructor(session = null) {
    this.cookies = new Map();
    this._controlRetryDelaysMs = CONTROL_RETRY_BASE_DELAYS_MS;
    this._sessionKey = session && typeof session.sessionKey === 'string' && session.sessionKey.trim()
      ? session.sessionKey.trim()
      : '';
    this._latchedSessionKey = '';
    if (session && session.cookies) {
      const entries = session.cookies instanceof Map
        ? session.cookies.entries()
        : (Array.isArray(session.cookies) ? session.cookies : []);
      for (const [k, v] of entries) {
        if (k && v !== undefined && v !== null) {
          this.cookies.set(String(k), String(v));
        }
      }
    }
  }

  setSessionKey(key) {
    this._sessionKey = typeof key === 'string' ? key.trim() : '';
    if (this._sessionKey) this._latchedSessionKey = '';
  }

  _resolveControlCacheKey() {
    if (this._sessionKey) return this._sessionKey;
    if (this._latchedSessionKey) return this._latchedSessionKey;
    const voeSess = this.cookies.get('voe_session');
    if (voeSess) {
      this._latchedSessionKey = `cookie:voe_session:${hashSessionToken(voeSess)}`;
      return this._latchedSessionKey;
    }
    const laravelSess = this.cookies.get('laravel_session');
    if (laravelSess) {
      this._latchedSessionKey = `cookie:laravel_session:${hashSessionToken(laravelSess)}`;
      return this._latchedSessionKey;
    }
    if (this.cookies.size > 0) {
      const serialized = Array.from(this.cookies.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      this._latchedSessionKey = `cookie:jar:${hashSessionToken(serialized)}`;
      return this._latchedSessionKey;
    }
    return '';
  }

  hasValidSession() {
    return this.cookies.has('voe_session')
      || this.cookies.has('laravel_session')
      || this.cookies.size > 2;
  }

  cloneSession() {
    return new VoeUploader({
      cookies: Array.from(this.cookies.entries()),
      sessionKey: this._sessionKey || this._resolveControlCacheKey()
    });
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  _parseCookiesFromHeaders(headers) {
    if (!headers) return;
    let setCookies;
    if (typeof headers.getSetCookie === 'function') {
      setCookies = headers.getSetCookie();
    } else if (headers['set-cookie']) {
      setCookies = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']];
    } else {
      return;
    }
    const nowMs = Date.now();
    for (const raw of setCookies) {
      const parts = String(raw || '').split(';');
      const pair = parts[0] || '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.substring(0, eq).trim();
      const value = pair.substring(eq + 1).trim();
      if (!name) continue;

      let expired = !value || value.toLowerCase() === 'deleted';
      for (let i = 1; i < parts.length && !expired; i++) {
        const attr = parts[i].trim();
        const attrEq = attr.indexOf('=');
        if (attrEq <= 0) continue;
        const attrName = attr.substring(0, attrEq).trim().toLowerCase();
        const attrVal = attr.substring(attrEq + 1).trim();
        if (attrName === 'max-age') {
          const seconds = Number(attrVal);
          if (Number.isFinite(seconds) && seconds <= 0) expired = true;
        } else if (attrName === 'expires') {
          const parsedDate = Date.parse(attrVal);
          if (Number.isFinite(parsedDate) && parsedDate <= nowMs) expired = true;
        }
      }

      if (expired) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  async _fetch(url, opts = {}, _redirectCount = 0) {
    const MAX_REDIRECTS = 10;
    const signal = opts.signal || null;
    if (signal && signal.aborted) throw createAbortError();

    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : CONTROL_TIMEOUT_MS;
    const voeOrigin = isVoeOrigin(url);
    const headers = {
      'User-Agent': USER_AGENT,
      ...(opts.headers || {})
    };
    if (voeOrigin && this.cookies.size > 0) {
      headers['Cookie'] = this._cookieHeader();
    } else {
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'cookie') delete headers[k];
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let res;
    try {
      const fetchOpts = { ...opts };
      delete fetchOpts.timeoutMs;
      res = await fetch(url, {
        ...fetchOpts,
        headers,
        signal: controller.signal,
        redirect: 'manual'
      });
    } catch (err) {
      if (signal && signal.aborted) throw createAbortError();
      if (timedOut || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
        const timeoutErr = new Error('VOE Anfrage Zeitüberschreitung');
        timeoutErr.transientNetwork = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    if (voeOrigin) {
      this._parseCookiesFromHeaders(res.headers);
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      if (_redirectCount >= MAX_REDIRECTS) {
        throw new Error('Zu viele Redirects');
      }
      const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
      if (location) {
        let nextUrl;
        try {
          nextUrl = new URL(location, url).href;
        } catch {
          throw new Error('VOE Ungültige Redirect-URL');
        }
        const preserveMethod = res.status === 307 || res.status === 308;
        const nextHeaders = { ...(opts.headers || {}) };
        const nextIsVoe = isVoeOrigin(nextUrl);
        for (const k of Object.keys(nextHeaders)) {
          const lower = k.toLowerCase();
          if (!preserveMethod && (lower === 'content-type' || lower === 'content-length')) {
            delete nextHeaders[k];
          } else if (!nextIsVoe && (lower === 'cookie' || lower === 'referer' || lower === 'origin')) {
            delete nextHeaders[k];
          }
        }
        const nextOpts = preserveMethod
          ? { ...opts, headers: nextHeaders }
          : { ...opts, method: 'GET', body: undefined, headers: nextHeaders };
        return this._fetch(nextUrl, nextOpts, _redirectCount + 1);
      }
    }

    try {
      Object.defineProperty(res, '_finalUrl', { value: url, configurable: true });
    } catch {}
    return res;
  }

  _extractCsrfToken(html) {
    const metaMatch = html.match(/<meta\s+name=["']csrf-token["']\s+content=["']([^"']+)["']/i);
    if (metaMatch) return metaMatch[1];

    const inputMatch = html.match(/<input[^>]*name=["']_token["'][^>]*value=["']([^"']+)["']/i)
      || html.match(/<input[^>]*value=["']([^"']+)["'][^>]*name=["']_token["']/i);
    if (inputMatch) return inputMatch[1];

    return null;
  }

  _controlRetryDelayMs(attempt, headers) {
    const delays = Array.isArray(this._controlRetryDelaysMs) && this._controlRetryDelaysMs.length > 0
      ? this._controlRetryDelaysMs
      : CONTROL_RETRY_BASE_DELAYS_MS;
    const base = delays[Math.min(attempt, delays.length - 1)] || 0;
    const retryAfter = parseRetryAfterMs(headers);
    if (retryAfter > 0) return Math.max(base, retryAfter);
    if (base <= 0) return 0;
    const jitter = Math.round(base * (0.15 + Math.random() * 0.35));
    return base + jitter;
  }

  async login(email, password, signal = null) {
    for (let attempt = 0; attempt <= CONTROL_TRANSIENT_RETRIES; attempt += 1) {
      if (signal && signal.aborted) throw createAbortError();

      const loginPageRes = await this._fetch(`${BASE_URL}/login`, { signal });
      const loginHtml = await readResponseTextWithTimeout(loginPageRes, signal, CONTROL_TIMEOUT_MS, 'VOE Login-Seite');

      if (isTransientControlStatus(loginPageRes.status, loginPageRes.headers, loginHtml)) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, loginPageRes.headers), signal);
          continue;
        }
        const err = new Error(`VOE Login-Seite nicht erreichbar (HTTP ${loginPageRes.status})`);
        err.httpStatus = loginPageRes.status;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if (loginPageRes.status === 429) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, loginPageRes.headers), signal);
          continue;
        }
        const err = new Error('VOE Login fehlgeschlagen: HTTP 429');
        err.httpStatus = 429;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if (loginPageRes.status < 200 || loginPageRes.status >= 300) {
        const err = new Error(`VOE Login-Seite fehlgeschlagen (HTTP ${loginPageRes.status})`);
        err.httpStatus = loginPageRes.status;
        if (loginPageRes.status === 401 || loginPageRes.status === 403) err.accountError = true;
        throw err;
      }

      const csrfToken = this._extractCsrfToken(loginHtml);
      if (!csrfToken) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, loginPageRes.headers), signal);
          continue;
        }
        const err = new Error('VOE Login: CSRF-Token nicht gefunden');
        err.httpStatus = loginPageRes.status;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }

      const loginData = new URLSearchParams({
        _token: csrfToken,
        email: email,
        password: password
      });

      const res = await this._fetch(`${BASE_URL}/login`, {
        method: 'POST',
        body: loginData.toString(),
        signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': `${BASE_URL}/login`
        }
      });

      const body = await readResponseTextWithTimeout(res, signal, CONTROL_TIMEOUT_MS, 'VOE Login');

      if (isTransientControlStatus(res.status, res.headers, body)) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const err = new Error(`VOE Login vorübergehend nicht erreichbar (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if (res.status === 429) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const err = new Error('VOE Login fehlgeschlagen: HTTP 429');
        err.httpStatus = 429;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if (res.status === 419) {
        const err = new Error('VOE Session konnte nicht verifiziert werden (HTTP 419)');
        err.httpStatus = 419;
        err.accountError = true;
        throw err;
      }
      if (res.status === 401 || res.status === 403) {
        const err = new Error(`VOE Login fehlgeschlagen (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.accountError = true;
        throw err;
      }

      if (/(?:these )?credentials do not match|wrong password|invalid (?:email|password|credentials|login)|incorrect (?:email|password|username|credentials|login)/i.test(body)) {
        const err = new Error('VOE Login fehlgeschlagen: Falscher Username oder Passwort');
        err.accountError = true;
        throw err;
      }

      const finalUrl = res.url || res._finalUrl || '';
      const hasLoginForm = /<input[^>]*name=["']password["']/i.test(body)
        && /action=["'][^"']*\/login["']/i.test(body);
      if (res.status === 422) {
        const err = new Error('VOE Login fehlgeschlagen: Falscher Username oder Passwort');
        err.httpStatus = 422;
        err.accountError = true;
        throw err;
      }
      if (res.status < 200 || res.status >= 300 || isLoginUrl(finalUrl) || hasLoginForm) {
        const err = new Error('VOE Login fehlgeschlagen: Keine Session erhalten');
        err.accountError = true;
        throw err;
      }

      if (!this.hasValidSession()) {
        const err = new Error('VOE Login fehlgeschlagen: Keine Session erhalten');
        err.accountError = true;
        throw err;
      }
      const prevKey = this._sessionKey || this._latchedSessionKey;
      if (prevKey) {
        VoeUploader.invalidateSessionCaches(prevKey);
      }
      this._latchedSessionKey = '';
      if (!this._sessionKey && email) {
        this._sessionKey = `email:${String(email).trim().toLowerCase()}`;
      }
      const nextKey = this._resolveControlCacheKey();
      if (nextKey) {
        VoeUploader.invalidateSessionCaches(nextKey);
      }
      return;
    }
  }

  async _fetchUploadParamsUncached(signal = null) {
    const cookiesBefore = new Map(this.cookies);
    for (let attempt = 0; attempt <= CONTROL_TRANSIENT_RETRIES; attempt += 1) {
      if (signal && signal.aborted) throw createAbortError();

      const res = await this._fetch(`${BASE_URL}/file-upload`, { signal });
      const html = await readResponseTextWithTimeout(res, signal, CONTROL_TIMEOUT_MS, 'VOE Upload-Seite');

      if (res.status === 507 || isStorageExhaustedMessage(html)) {
        const err = new Error(`VOE Upload-Seite abgelehnt (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.storageFull = true;
        err.accountError = true;
        throw err;
      }
      if (isTransientControlStatus(res.status, res.headers, html)) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const err = new Error(`VOE Upload-Seite nicht erreichbar (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if (res.status === 429) {
        if (attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const err = new Error('VOE Upload-Seite abgelehnt (HTTP 429)');
        err.httpStatus = 429;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      if ([401, 403].includes(res.status)) {
        const err = new Error(`VOE Upload-Seite abgelehnt (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.accountError = true;
        throw err;
      }
      if (res.status === 404 || res.status === 408) {
        const err = new Error(`VOE Upload-Seite nicht erreichbar (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.hosterTransient = true;
        if (res.status === 408) err.transientNetwork = true;
        throw err;
      }
      if (res.status < 200 || res.status >= 300) {
        const err = new Error(`VOE Upload-Seite fehlgeschlagen (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.hosterTransient = true;
        throw err;
      }

      const finalUrl = res.url || res._finalUrl || '';
      if (isLoginUrl(finalUrl)) {
        const err = new Error('VOE Upload: Session abgelaufen');
        err.accountError = true;
        throw err;
      }

      const csrfToken = this._extractCsrfToken(html);
      if (!csrfToken) {
        const err = new Error('VOE Upload: CSRF-Token nicht gefunden. Bist du eingeloggt?');
        err.accountError = true;
        throw err;
      }

      const updatedCookies = [];
      for (const [k, v] of this.cookies.entries()) {
        if (cookiesBefore.get(k) !== v) {
          updatedCookies.push([k, v]);
        }
      }

      return { csrfToken, storage: parseVoeAccountStorage(html), updatedCookies };
    }
  }

  _applyUpdatedCookies(updatedCookies) {
    if (!Array.isArray(updatedCookies) || updatedCookies.length === 0) return;
    for (const [k, v] of updatedCookies) {
      if (k && v !== undefined && v !== null) {
        this.cookies.set(k, v);
      }
    }
  }

  async _getUploadParams(signal = null, opts = null) {
    if (signal && signal.aborted) throw createAbortError();
    const forceRefresh = Boolean(opts && opts.forceRefresh);
    const cacheKey = this._resolveControlCacheKey();

    if (!cacheKey) {
      const fresh = await this._fetchUploadParamsUncached(signal);
      return { csrfToken: fresh.csrfToken, storage: fresh.storage, fromCache: false };
    }

    if (forceRefresh) {
      VoeUploader.invalidateUploadParamsCache(cacheKey);
    } else {
      const cached = uploadParamsCache.get(cacheKey);
      if (cached) {
        if (Date.now() - cached.cachedAt < cacheConfig.uploadParamsTtlMs) {
          this._applyUpdatedCookies(cached.updatedCookies);
          return { csrfToken: cached.csrfToken, storage: cached.storage, fromCache: true };
        }
        uploadParamsCache.delete(cacheKey);
      }
    }

    const { value, isLeader } = await awaitSharedControlCall(
      uploadParamsInFlight,
      cacheKey,
      signal,
      async (sharedSignal) => {
        const startEpoch = uploadParamsEpoch.get(cacheKey) || 0;
        const fresh = await this._fetchUploadParamsUncached(sharedSignal);
        if ((uploadParamsEpoch.get(cacheKey) || 0) === startEpoch) {
          const now = Date.now();
          uploadParamsCache.delete(cacheKey);
          uploadParamsCache.set(cacheKey, {
            csrfToken: fresh.csrfToken,
            storage: fresh.storage,
            updatedCookies: fresh.updatedCookies,
            cachedAt: now
          });
          pruneControlCache(uploadParamsCache, cacheConfig.uploadParamsTtlMs, cacheConfig.maxEntries, now);
        }
        return fresh;
      }
    );

    if (!isLeader) {
      this._applyUpdatedCookies(value.updatedCookies);
    }
    return { csrfToken: value.csrfToken, storage: value.storage, fromCache: false };
  }

  async _getDeliveryNode(csrfToken, signal = null) {
    for (let attempt = 0; attempt <= CONTROL_TRANSIENT_RETRIES; attempt += 1) {
      if (signal && signal.aborted) throw createAbortError();

      const res = await this._fetch(`${BASE_URL}/engine/delivery-node`, {
        signal,
        headers: {
          'X-CSRF-TOKEN': csrfToken,
          'X-Requested-With': 'XMLHttpRequest',
          'Accept': 'application/json'
        }
      });
      const body = await readResponseTextWithTimeout(res, signal, CONTROL_TIMEOUT_MS, 'VOE Delivery-Node');
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        if (isTransientControlStatus(res.status, res.headers, body) && attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const snippet = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        const err = new Error(`VOE: Upload-Server Antwort war kein JSON (HTTP ${res.status}): ${snippet}`);
        err.httpStatus = res.status;
        if (res.status === 507 || isStorageExhaustedMessage(body)) {
          err.storageFull = true;
          err.accountError = true;
        } else if (isCloudflareChallenge(res.status, res.headers, body) || res.status >= 500 || res.status === 200) {
          err.transientNetwork = true;
          err.hosterTransient = true;
        } else if ([401, 403, 419, 429].includes(res.status)) {
          err.accountError = true;
        }
        throw err;
      }

      if (!data || typeof data !== 'object' || !data.success || !data.server || !isHttpUrl(data.server)) {
        if ((res.status >= 500 || res.status === 429) && attempt < CONTROL_TRANSIENT_RETRIES) {
          await this._sleep(this._controlRetryDelayMs(attempt, res.headers), signal);
          continue;
        }
        const detail = String(data?.message || data?.error || data?.msg || '').trim();
        const statusSuffix = res.status && (res.status < 200 || res.status >= 300) ? ` (HTTP ${res.status})` : '';
        const msg = detail
          ? `VOE: Kein Upload-Server erhalten von delivery-node: ${detail}${statusSuffix}`
          : `VOE: Kein Upload-Server erhalten von delivery-node${statusSuffix}`;
        const err = new Error(msg);
        if (res.status) err.httpStatus = res.status;
        if (res.status === 507 || isStorageExhaustedMessage(msg)) {
          err.storageFull = true;
          err.accountError = true;
        } else if (res.status >= 500) {
          err.transientNetwork = true;
          err.hosterTransient = true;
        } else if ([401, 403, 419, 429].includes(res.status) || classifyAccountFailure(err) !== 'none') {
          err.accountError = true;
        } else {
          err.hosterTransient = true;
        }
        throw err;
      }

      return { uploadServer: new URL(data.server.trim()).href, sessionId: data.session_id || '' };
    }
  }

  async _fetchFileList(signal = null) {
    if (signal && signal.aborted) throw createAbortError();
    try {
      const res = await this._fetch(`${BASE_URL}/api2/my-files?sort=date&order=dsc&page=1&per_page=50`, { signal });
      const body = await readResponseTextWithTimeout(res, signal, CONTROL_TIMEOUT_MS, 'VOE Dateiliste');
      if (res.status < 200 || res.status >= 300) return null;
      const data = JSON.parse(body);
      if (data && Array.isArray(data.data)) return data.data;
      if (data && Array.isArray(data.files)) return data.files;
      return null;
    } catch (err) {
      if (signal && signal.aborted) throw createAbortError();
      if (err && err.name === 'AbortError') throw err;
      return null;
    }
  }

  _recordCachedFileCode(fileCode) {
    const code = String(fileCode || '').trim();
    if (!code) return;
    const cacheKey = this._resolveControlCacheKey();
    if (!cacheKey) return;
    const cached = fileCodesCache.get(cacheKey);
    if (cached && cached.codes instanceof Set) {
      cached.codes.add(code);
    }
    const now = Date.now();
    let claimed = claimedFileCodesCache.get(cacheKey);
    if (!claimed || !(claimed.codes instanceof Set)) {
      claimed = { codes: new Set(), cachedAt: now };
    } else {
      claimed.cachedAt = now;
    }
    claimed.codes.add(code);
    while (claimed.codes.size > CLAIMED_CODES_MAX_PER_SESSION) {
      const oldestCode = claimed.codes.values().next().value;
      claimed.codes.delete(oldestCode);
    }
    claimedFileCodesCache.delete(cacheKey);
    claimedFileCodesCache.set(cacheKey, claimed);
    pruneControlCache(claimedFileCodesCache, cacheConfig.fileCodesTtlMs, cacheConfig.maxEntries, now);
  }

  _mergeFreshFileCodesIntoCache(files, extraCode = '') {
    const cacheKey = this._resolveControlCacheKey();
    if (!cacheKey || !Array.isArray(files)) return;
    const now = Date.now();
    const existing = fileCodesCache.get(cacheKey);
    const nextCodes = new Set(existing && existing.codes instanceof Set ? existing.codes : []);
    for (const f of files) {
      const code = String(f?.file_code || f?.slug || '').trim();
      if (code) nextCodes.add(code);
    }
    const extra = String(extraCode || '').trim();
    if (extra) nextCodes.add(extra);
    fileCodesCache.delete(cacheKey);
    fileCodesCache.set(cacheKey, { codes: nextCodes, cachedAt: now });
    pruneControlCache(fileCodesCache, cacheConfig.fileCodesTtlMs, cacheConfig.maxEntries, now);
  }

  _buildEffectiveBaseline(baselineCodes) {
    if (!(baselineCodes instanceof Set)) return null;
    const merged = new Set(baselineCodes);
    const cacheKey = this._resolveControlCacheKey();
    if (cacheKey) {
      const claimed = claimedFileCodesCache.get(cacheKey);
      if (claimed && claimed.codes instanceof Set) {
        if (Date.now() - claimed.cachedAt < cacheConfig.fileCodesTtlMs) {
          for (const code of claimed.codes) {
            merged.add(code);
          }
        } else {
          claimedFileCodesCache.delete(cacheKey);
        }
      }
    }
    return merged;
  }

  async _captureFileCodes(signal = null, opts = null) {
    if (signal && signal.aborted) throw createAbortError();
    const forceRefresh = Boolean(opts && opts.forceRefresh);
    const cacheKey = this._resolveControlCacheKey();

    if (!cacheKey) {
      const files = await this._fetchFileList(signal);
      if (!Array.isArray(files)) return null;
      return new Set(files.map(f => String(f?.file_code || f?.slug || '').trim()).filter(Boolean));
    }

    if (forceRefresh) {
      VoeUploader.invalidateFileCodesCache(cacheKey);
    } else {
      const cached = fileCodesCache.get(cacheKey);
      if (cached) {
        if (Date.now() - cached.cachedAt < cacheConfig.fileCodesTtlMs) {
          return new Set(cached.codes);
        }
        fileCodesCache.delete(cacheKey);
      }
    }

    const { value } = await awaitSharedControlCall(
      fileCodesInFlight,
      cacheKey,
      signal,
      async (sharedSignal) => {
        const startEpoch = fileCodesEpoch.get(cacheKey) || 0;
        const files = await this._fetchFileList(sharedSignal);
        if (!Array.isArray(files)) return null;
        const codes = new Set(files.map(f => String(f?.file_code || f?.slug || '').trim()).filter(Boolean));
        if ((fileCodesEpoch.get(cacheKey) || 0) === startEpoch) {
          const now = Date.now();
          const existing = fileCodesCache.get(cacheKey);
          if (existing && existing.codes instanceof Set) {
            for (const c of existing.codes) codes.add(c);
          }
          fileCodesCache.delete(cacheKey);
          fileCodesCache.set(cacheKey, { codes, cachedAt: now });
          pruneControlCache(fileCodesCache, cacheConfig.fileCodesTtlMs, cacheConfig.maxEntries, now);
        }
        return codes;
      }
    );

    return value instanceof Set ? new Set(value) : null;
  }

  async upload(filePath, onProgress, signal, throttle) {
    if (signal && signal.aborted) throw createAbortError();

    const fileName = path.basename(filePath);
    const preAbort = new AbortController();
    const onPreParentAbort = () => preAbort.abort();
    if (signal) signal.addEventListener('abort', onPreParentAbort, { once: true });

    let fileStat;
    let baselineCodes;
    let uploadParams;
    try {
      [fileStat, baselineCodes, uploadParams] = await Promise.all([
        statUploadFile(filePath, preAbort.signal),
        this._captureFileCodes(preAbort.signal).catch(() => null),
        this._getUploadParams(preAbort.signal)
      ]);
    } catch (err) {
      preAbort.abort();
      if (signal && signal.aborted) throw createAbortError();
      throw err;
    } finally {
      if (signal) signal.removeEventListener('abort', onPreParentAbort);
    }
    const fileSize = fileStat.size;
    const cacheKey = this._resolveControlCacheKey();
    let csrfToken = uploadParams.csrfToken;
    let storage = uploadParams.storage;
    let uploadParamsFromCache = Boolean(uploadParams.fromCache);
    let retriedFreshParams = false;

    for (;;) {
      if (signal && signal.aborted) throw createAbortError();

      if (isVoeStorageFull(storage, fileSize)) {
        if (uploadParamsFromCache && !retriedFreshParams) {
          retriedFreshParams = true;
          uploadParams = await this._getUploadParams(signal, { forceRefresh: true });
          csrfToken = uploadParams.csrfToken;
          storage = uploadParams.storage;
          uploadParamsFromCache = Boolean(uploadParams.fromCache);
          continue;
        }
        const error = new Error(`VOE Upload-Fehler: Maximum storage space of the account used up. (${storage.used.value} ${storage.used.unit} von ${storage.total.value} ${storage.total.unit})`);
        error.accountError = true;
        error.storageFull = true;
        throw error;
      }

      let deliveryNode;
      try {
        deliveryNode = await this._getDeliveryNode(csrfToken, signal);
      } catch (err) {
        if (!(signal && signal.aborted) && err && err.storageFull === true && cacheKey) {
          VoeUploader.invalidateUploadParamsCache(cacheKey);
        }
        if (!(signal && signal.aborted) && isCsrfOrForbiddenError(err)) {
          if (cacheKey) VoeUploader.invalidateUploadParamsCache(cacheKey);
          if (uploadParamsFromCache && !retriedFreshParams) {
            retriedFreshParams = true;
            uploadParams = await this._getUploadParams(signal, { forceRefresh: true });
            csrfToken = uploadParams.csrfToken;
            storage = uploadParams.storage;
            uploadParamsFromCache = Boolean(uploadParams.fromCache);
            continue;
          }
        }
        throw err;
      }

      try {
        return await this._uploadToDeliveryNode(
          filePath,
          fileName,
          fileSize,
          deliveryNode.uploadServer,
          deliveryNode.sessionId,
          csrfToken,
          baselineCodes,
          onProgress,
          signal,
          throttle
        );
      } catch (err) {
        if (!(signal && signal.aborted) && err && err.storageFull === true && cacheKey) {
          VoeUploader.invalidateUploadParamsCache(cacheKey);
        }
        if (!(signal && signal.aborted) && isCsrfOrForbiddenError(err)) {
          if (cacheKey) VoeUploader.invalidateUploadParamsCache(cacheKey);
          if (uploadParamsFromCache && !retriedFreshParams) {
            retriedFreshParams = true;
            uploadParams = await this._getUploadParams(signal, { forceRefresh: true });
            csrfToken = uploadParams.csrfToken;
            storage = uploadParams.storage;
            uploadParamsFromCache = Boolean(uploadParams.fromCache);
            continue;
          }
        }
        if (!(signal && signal.aborted) && cacheKey) {
          VoeUploader.invalidateFileCodesCache(cacheKey);
        }
        throw err;
      }
    }
  }

  async _uploadToDeliveryNode(filePath, fileName, fileSize, uploadServer, sessionId, csrfToken, baselineCodes, onProgress, signal, throttle) {
    const cacheKey = this._resolveControlCacheKey();
    const boundary = '----FormBoundary' + crypto.randomBytes(16).toString('hex');

    let preamble = '';
    if (sessionId) {
      const cleanSessionId = sanitizeHeaderValue(sessionId);
      preamble += `--${boundary}\r\n`;
      preamble += `Content-Disposition: form-data; name="session_id"\r\n\r\n`;
      preamble += `${cleanSessionId}\r\n`;
    }
    preamble += `--${boundary}\r\n`;
    preamble += `Content-Disposition: form-data; name="file"; ${formatMultipartFilenameParams(fileName)}\r\n`;
    preamble += `Content-Type: application/octet-stream\r\n\r\n`;

    const epilogue = `\r\n--${boundary}--\r\n`;

    const preambleBuf = Buffer.from(preamble, 'utf-8');
    const epilogueBuf = Buffer.from(epilogue, 'utf-8');
    const totalSize = preambleBuf.length + fileSize + epilogueBuf.length;

    const reqAbort = new AbortController();
    const bodyAbort = new AbortController();
    let stalled = false;
    let stallTimer = null;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const resetStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stalled = true;
        bodyAbort.abort();
        reqAbort.abort();
      }, UPLOAD_STALL_TIMEOUT_MS);
    };

    const onParentAbort = () => {
      clearStallTimer();
      bodyAbort.abort();
      reqAbort.abort();
    };
    if (signal) {
      if (signal.aborted) {
        onParentAbort();
        throw createAbortError();
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    let bytesRead = 0;
    let bodyTransmitted = false;

    async function* generate() {
      resetStallTimer();
      try {
        yield preambleBuf;
        resetStallTimer();
        for await (const chunk of readUploadFile(filePath, bodyAbort.signal, { expectedSize: fileSize })) {
          if (bodyAbort.signal.aborted) throw createAbortError();
          if (throttle) {
            clearStallTimer();
            await throttle.consume(chunk.length, bodyAbort.signal);
            if (bodyAbort.signal.aborted) throw createAbortError();
          }
          bytesRead += chunk.length;
          resetStallTimer();
          yield chunk;
          resetStallTimer();
          if (onProgress) onProgress(bytesRead, fileSize);
        }
        resetStallTimer();
        yield epilogueBuf;
        bodyTransmitted = true;
      } finally {
        clearStallTimer();
      }
    }

    const iterable = generate();
    let iterableClosed = false;
    const closeIterable = async () => {
      if (iterableClosed) return;
      iterableClosed = true;
      bodyAbort.abort();
      if (typeof iterable.return === 'function') {
        await iterable.return().catch(() => {});
      }
    };

    const uploadHeaders = {
      'User-Agent': USER_AGENT,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(totalSize),
      'X-CSRF-TOKEN': csrfToken,
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': `${BASE_URL}/file-upload`,
      'Origin': BASE_URL
    };
    const sendCookies = isVoeOrigin(uploadServer);
    if (sendCookies && this.cookies.size > 0) {
      uploadHeaders['Cookie'] = this._cookieHeader();
    }

    const recoverFromFallback = async () => {
      const effectiveBaseline = this._buildEffectiveBaseline(baselineCodes);
      if (!(effectiveBaseline instanceof Set)) {
        if (cacheKey) VoeUploader.invalidateFileCodesCache(cacheKey);
        return null;
      }
      const recovered = await this._resolveUploadedFile(fileName, effectiveBaseline, signal);
      if (signal && signal.aborted) throw createAbortError();
      if (recovered && recovered.file_code) {
        this._recordCachedFileCode(recovered.file_code);
        return recovered;
      }
      if (cacheKey) VoeUploader.invalidateFileCodesCache(cacheKey);
      return null;
    };

    let statusCode;
    let headers;
    let rawBody;
    try {
      const response = await request(uploadServer, {
        method: 'POST',
        body: iterable,
        signal: reqAbort.signal,
        dispatcher: uploadAgent,
        headers: uploadHeaders,
        headersTimeout: UPLOAD_TIMEOUT,
        bodyTimeout: UPLOAD_TIMEOUT
      });
      clearStallTimer();
      await closeIterable();
      statusCode = response.statusCode;
      headers = response.headers || {};
      if (sendCookies) {
        this._parseCookiesFromHeaders(headers);
      }
      rawBody = await readUndiciBodyWithTimeout(response.body, signal, RESPONSE_BODY_TIMEOUT_MS, statusCode, headers);
    } catch (err) {
      clearStallTimer();
      reqAbort.abort();
      await closeIterable();
      if (signal && signal.aborted) throw createAbortError();
      if (stalled) {
        const stallErr = new Error(`VOE Upload abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`);
        stallErr.transientNetwork = true;
        throw stallErr;
      }
      if (err && err.name === 'TimeoutError') {
        err.transientNetwork = true;
      }
      if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err) || isSocketClosedError(err)) {
        if ((bodyTransmitted || bytesRead >= fileSize) && baselineCodes instanceof Set) {
          const recovered = await recoverFromFallback();
          if (recovered) return recovered;
        }
        if (err && typeof err === 'object') {
          err.transientNetwork = true;
        }
      }
      throw err;
    } finally {
      clearStallTimer();
      if (signal) signal.removeEventListener('abort', onParentAbort);
      await closeIterable();
    }

    let json = null;
    let parsedJson = false;
    if (rawBody && rawBody.trim()) {
      try {
        json = JSON.parse(rawBody);
        parsedJson = true;
      } catch {}
    }

    if (statusCode === 524) {
      if (baselineCodes instanceof Set) {
        const recovered = await recoverFromFallback();
        if (recovered) return recovered;
      }
      const err = new Error('VOE Upload-Antwort Zeitüberschreitung (HTTP 524)');
      err.transientNetwork = true;
      throw err;
    }

    if (statusCode < 200 || statusCode >= 300) {
      const jsonDetail = parsedJson && json && typeof json === 'object'
        ? String(json.error || json.message || json.msg || '').trim()
        : '';
      const snippet = jsonDetail || (rawBody ? rawBody.slice(0, 200).replace(/\s+/g, ' ').trim() : '');
      const cfChallenge = !parsedJson && isCloudflareChallenge(statusCode, headers, rawBody);
      const errMsg = cfChallenge
        ? `VOE Upload-Fehler: Cloudflare-Schutzseite (HTTP ${statusCode})`
        : `VOE Upload-Fehler (HTTP ${statusCode}${snippet ? `): ${snippet}` : ')'}`;
      const err = new Error(errMsg);
      err.httpStatus = statusCode;
      if (statusCode === 507 || isStorageExhaustedMessage(snippet || rawBody)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (cfChallenge || statusCode >= 500) {
        err.transientNetwork = true;
      } else if (statusCode === 413) {
        err.fileRejected = true;
      } else if ([401, 403, 419, 429].includes(statusCode) || classifyAccountFailure(err) !== 'none') {
        err.accountError = true;
      }
      throw err;
    }

    if (parsedJson && json && typeof json === 'object') {
      const fileCode = String(
        json.file_code || json.filecode || json.slug
        || (json.file && (json.file.file_code || json.file.slug))
        || (json.data && (json.data.file_code || json.data.slug))
        || ''
      ).trim();

      if (fileCode) {
        this._recordCachedFileCode(fileCode);
        return this._buildUrls(fileCode);
      }

      const jsonStatus = Number(json.status) || 0;
      const rawMsg = String(json.error || json.message || json.msg || '').trim();
      const isJsonError = jsonStatus >= 400
        || json.success === false
        || Boolean(json.error)
        || (rawMsg !== '' && isStorageExhaustedMessage(rawMsg));
      if (isJsonError) {
        const detail = rawMsg || (jsonStatus >= 400 ? `HTTP ${jsonStatus}` : 'Unbekannter Fehler');
        const err = new Error(`VOE Upload-Fehler: ${detail}`);
        if (jsonStatus >= 400) err.httpStatus = jsonStatus;
        if (jsonStatus === 507 || isStorageExhaustedMessage(detail)) {
          err.storageFull = true;
          err.accountError = true;
        } else if (jsonStatus >= 500 || jsonStatus === 408) {
          err.transientNetwork = true;
        } else if (jsonStatus === 413) {
          err.fileRejected = true;
        } else if ([401, 403, 419, 429].includes(jsonStatus) || classifyAccountFailure(err) !== 'none') {
          err.accountError = true;
        }
        throw err;
      }
    } else if (!parsedJson && isCloudflareChallenge(statusCode, headers, rawBody)) {
      const err = new Error(`VOE Upload-Fehler: Cloudflare-Schutzseite (HTTP ${statusCode})`);
      err.transientNetwork = true;
      throw err;
    } else if (!parsedJson && isStorageExhaustedMessage(rawBody)) {
      const err = new Error(`VOE Upload-Fehler: ${rawBody.slice(0, 200).replace(/\s+/g, ' ').trim()}`);
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }

    if (baselineCodes instanceof Set) {
      const result = await recoverFromFallback();
      if (result) return result;
    } else if (cacheKey) {
      VoeUploader.invalidateFileCodesCache(cacheKey);
    }

    const err = new Error('VOE Upload: Kein file_code in der Antwort gefunden');
    err.hosterTransient = true;
    throw err;
  }

  async _resolveUploadedFile(fileName, baselineCodes, signal) {
    if (!(baselineCodes instanceof Set)) return null;

    for (let attempt = 0; attempt < RESULT_POLL_ATTEMPTS; attempt++) {
      if (signal && signal.aborted) {
        throw createAbortError();
      }

      const files = await this._fetchFileList(signal);
      if (Array.isArray(files)) {
        const withCode = files.filter(f => f && String(f.file_code || f.slug || '').trim());
        const newFiles = withCode.filter(f => !baselineCodes.has(String(f.file_code || f.slug || '').trim()));

        const match = newFiles.find(f => titlesMatch(fileName, f.title || f.name || ''));
        if (match) {
          const code = match.file_code || match.slug;
          this._recordCachedFileCode(code);
          this._mergeFreshFileCodesIntoCache(files, code);
          return this._buildUrls(code);
        }
      }

      if (attempt < RESULT_POLL_ATTEMPTS - 1) {
        await this._sleep(RESULT_POLL_DELAY_MS, signal);
      }
    }

    return null;
  }

  _normalizeTitle(value) {
    return normalizeTitleBase(value);
  }

  _scoreCandidate(file, expectedTitle) {
    if (!file || !(file.file_code || file.slug)) return -1;
    if (!expectedTitle) return 0;

    const title = this._normalizeTitle(file.title || file.name || '');
    if (!title) return -1;
    if (title === expectedTitle) return 120;
    if (expectedTitle.length >= 80 && title.length >= 80 && expectedTitle.startsWith(title)) return 100;
    return 0;
  }

  _buildUrls(fileCode) {
    const code = String(fileCode || '').trim();
    if (!code) return null;
    return {
      download_url: `${BASE_URL}/${code}`,
      embed_url: `${BASE_URL}/e/${code}`,
      file_code: code
    };
  }

  _sleep(ms, signal) {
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

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

VoeUploader.invalidateUploadParamsCache = function invalidateUploadParamsCache(sessionKey) {
  if (!sessionKey) return;
  uploadParamsCache.delete(sessionKey);
  uploadParamsInFlight.delete(sessionKey);
  bumpEpoch(uploadParamsEpoch, sessionKey);
};

VoeUploader.invalidateFileCodesCache = function invalidateFileCodesCache(sessionKey) {
  if (!sessionKey) return;
  fileCodesCache.delete(sessionKey);
  fileCodesInFlight.delete(sessionKey);
  bumpEpoch(fileCodesEpoch, sessionKey);
};

VoeUploader.invalidateSessionCaches = function invalidateSessionCaches(sessionKey) {
  if (!sessionKey) return;
  VoeUploader.invalidateUploadParamsCache(sessionKey);
  VoeUploader.invalidateFileCodesCache(sessionKey);
  claimedFileCodesCache.delete(sessionKey);
};

VoeUploader.clearControlCaches = function clearControlCaches() {
  fileCodesCache.clear();
  fileCodesInFlight.clear();
  claimedFileCodesCache.clear();
  uploadParamsCache.clear();
  uploadParamsInFlight.clear();
  fileCodesEpoch.clear();
  uploadParamsEpoch.clear();
};

VoeUploader.AGENT_OPTIONS = UPLOAD_AGENT_OPTIONS;
VoeUploader.__test = {
  uploadAgent,
  UPLOAD_AGENT_OPTIONS,
  cacheConfig,
  fileCodesCache,
  fileCodesInFlight,
  claimedFileCodesCache,
  uploadParamsCache,
  uploadParamsInFlight,
  clearControlCaches: VoeUploader.clearControlCaches
};

module.exports = VoeUploader;
