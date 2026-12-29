const { statUploadFile } = require('./upload-file-io');
const { uploadStreamInWorker } = require('./upload-worker-host');
const { findAttachmentVoidPatches } = require('./matroska-attachments');
const { isStorageExhaustedMessage } = require('./account-rotation');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('./http-error-utils');
const path = require('path');
const crypto = require('crypto');
const { request, Agent } = require('undici');

const UPLOAD_TIMEOUT = 1800000;
const UPLOAD_STALL_TIMEOUT_MS = 120000;
const RESPONSE_BODY_TIMEOUT_MS = 30000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const API_TIMEOUT = 45000;
const SERVER_LOOKUP_RETRY = { attempts: 6, delayMs: 2500 };
const LAST_UPLOAD_SERVERS = new Map();
const LAST_UPLOAD_SERVER_TTL_MS = 5 * 60 * 1000;
const URL_BEARING_KEYS = ['upload_url', 'uploadUrl', 'url', 'server', 'srv', 'result'];
const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mpg|mpeg|3gp|ogv)$/i;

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

const ATTACHMENT_VOID_PATCHES_CACHE = new Map();
const ATTACHMENT_VOID_PATCHES_IN_FLIGHT = new Map();
const ATTACHMENT_VOID_PATCHES_MAX_ENTRIES = 500;

async function getCachedAttachmentVoidPatches(filePath, fileStat, finder = findAttachmentVoidPatches) {
  if (!filePath || !fileStat || !Number.isFinite(fileStat.size) || !Number.isFinite(fileStat.mtimeMs)) {
    return finder(filePath);
  }
  const cacheKey = `${filePath}|${fileStat.size}|${fileStat.mtimeMs}`;
  if (ATTACHMENT_VOID_PATCHES_CACHE.has(cacheKey)) {
    const cached = ATTACHMENT_VOID_PATCHES_CACHE.get(cacheKey);
    ATTACHMENT_VOID_PATCHES_CACHE.delete(cacheKey);
    ATTACHMENT_VOID_PATCHES_CACHE.set(cacheKey, cached);
    return cached;
  }
  const inFlight = ATTACHMENT_VOID_PATCHES_IN_FLIGHT.get(cacheKey);
  if (inFlight) return inFlight;
  const pending = Promise.resolve()
    .then(() => finder(filePath))
    .then((result) => {
      const normalized = Array.isArray(result) ? result : [];
      ATTACHMENT_VOID_PATCHES_CACHE.delete(cacheKey);
      ATTACHMENT_VOID_PATCHES_CACHE.set(cacheKey, normalized);
      while (ATTACHMENT_VOID_PATCHES_CACHE.size > ATTACHMENT_VOID_PATCHES_MAX_ENTRIES) {
        const oldestKey = ATTACHMENT_VOID_PATCHES_CACHE.keys().next().value;
        ATTACHMENT_VOID_PATCHES_CACHE.delete(oldestKey);
      }
      return normalized;
    })
    .finally(() => {
      if (ATTACHMENT_VOID_PATCHES_IN_FLIGHT.get(cacheKey) === pending) {
        ATTACHMENT_VOID_PATCHES_IN_FLIGHT.delete(cacheKey);
      }
    });
  ATTACHMENT_VOID_PATCHES_IN_FLIGHT.set(cacheKey, pending);
  return pending;
}

function clearAttachmentVoidPatchesCache() {
  ATTACHMENT_VOID_PATCHES_CACHE.clear();
  ATTACHMENT_VOID_PATCHES_IN_FLIGHT.clear();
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

function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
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

function sanitizeUrlForLog(rawUrl, secret = '') {
  const raw = String(rawUrl || '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    let cleaned = raw.split('?')[0].split('#')[0];
    if (secret) {
      const s = String(secret);
      cleaned = cleaned.replaceAll(s, '<redacted>').replaceAll(encodeURIComponent(s), '<redacted>');
    }
    return cleaned;
  }
}

function redactErrorUrlSecrets(err, url, maxDepth = 5) {
  let keyParam = '';
  try {
    const parsed = new URL(url);
    keyParam = parsed.searchParams.get('key') || '';
  } catch {}
  if (!keyParam) return;
  const encoded = encodeURIComponent(keyParam);
  let current = err;
  const seen = new Set();
  for (let depth = 0; current && typeof current === 'object' && depth <= maxDepth; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current.message === 'string' && current.message) {
      try {
        current.message = current.message.replaceAll(keyParam, '<redacted>').replaceAll(encoded, '<redacted>');
      } catch {}
    }
    current = current.cause;
  }
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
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

function cleanCode(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function appendRawQuery(url, rawQuery) {
  const parsed = new URL(url);
  const cleanQuery = String(rawQuery || '').trim().replace(/^\?+/, '');
  if (!cleanQuery) return parsed.toString();

  if (parsed.search && parsed.search.length > 1) {
    parsed.search = `${parsed.search.slice(1)}&${cleanQuery}`;
  } else {
    parsed.search = cleanQuery;
  }

  return parsed.toString();
}

function appendKeyParam(url, key) {
  const parsed = new URL(url);
  parsed.searchParams.set('key', key);
  return parsed.toString();
}

const BYSE_V2_API_BASE = 'https://api.byse.sx/v2';
const BYSE_V2_CONFIG = {
  maxPartsConcurrency: 4,
  partRetryAttempts: 6,
  partRetryBaseDelayMs: 1000,
  statePollIntervalMs: 2000,
  stateMaxWaitMs: 30 * 60 * 1000,
  cancelTimeoutMs: 3000
};
const BYSE_V2_ACCOUNT_ERROR_CODES = new Set([
  'key_missing',
  'key_invalid',
  'key_in_address',
  'account_banned',
  'account_not_confirmed',
  'account_disabled',
  'address_banned'
]);
const BYSE_V2_FILE_REJECT_CODES = new Set([
  'file_too_big',
  'body_too_large',
  'invalid_value',
  'invalid_json'
]);
const BYSE_V2_TRANSIENT_CODES = new Set([
  'no_upload_server',
  'server_error',
  'file_server',
  'maintenance',
  'timeout',
  'too_many_at_once',
  'too_many_uploads'
]);

const HOSTER_CONFIGS = {
  'doodstream.com': {
    apiBase: 'https://doodapi.co',
    serverEndpoints: ['/api/upload/server'],
    allowStaleServerReuse: false,
    buildUploadUrl: (url, key) => appendRawQuery(url, key),
    formFields: (key) => ({ api_key: key }),
    parseResult: parseDoodstreamResult
  },
  'voe.sx': {
    apiBase: 'https://voe.sx',
    serverEndpoints: ['/api/upload/server', '/api/v1/upload/server'],
    buildUploadUrl: (url, key) => appendKeyParam(url, key),
    formFields: () => ({}),
    parseResult: parseVoeResult
  },
  'byse.sx': {
    apiBase: BYSE_V2_API_BASE,
    apiVersion: 2,
    serverEndpoints: ['/uploads'],
    buildUploadUrl: (url) => url,
    formFields: () => ({}),
    parseResult: parseByseResult
  }
};

function normalizeAbsoluteUrl(raw, apiBase) {
  if (typeof raw !== 'string') return null;
  if (hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^\[object\s+Object\]$/i.test(trimmed)) return null;
  if (/\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  } else if (candidate.startsWith('/')) {
    try {
      candidate = new URL(candidate, apiBase).href;
    } catch {
      return null;
    }
  } else if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-z][a-z\d+.-]*:/i.test(candidate)) return null;
    const slashIdx = candidate.indexOf('/');
    if (slashIdx <= 0) return null;
    const hostPort = candidate.slice(0, slashIdx);
    const hostOnly = hostPort.replace(/:\d{1,5}$/, '');
    if (!hostOnly.includes('.') || hostOnly.startsWith('.') || hostOnly.endsWith('.') || hostOnly.includes('..')) {
      return null;
    }
    if (!/^[a-z0-9.-]+$/i.test(hostOnly)) return null;
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname;
    if (!host) return null;
    if (!host.includes('.') && !host.startsWith('[')) return null;
    if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function collectUploadUrlCandidates(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }

  if (Array.isArray(value)) {
    for (const entry of value) collectUploadUrlCandidates(entry, out);
    return out;
  }

  if (value && typeof value === 'object') {
    for (const key of URL_BEARING_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        collectUploadUrlCandidates(value[key], out);
      }
    }
  }

  return out;
}

function extractUploadServerUrl(payload, apiBase) {
  if (!payload || typeof payload !== 'object') return null;
  const source = Object.prototype.hasOwnProperty.call(payload, 'result')
    ? payload.result
    : payload;

  const candidates = collectUploadUrlCandidates(source, []);
  for (const candidate of candidates) {
    const normalized = normalizeAbsoluteUrl(candidate, apiBase);
    if (normalized) return normalized;
  }

  return null;
}

function setCachedUploadServer(hosterName, apiKey, uploadUrl) {
  const keyHash = hashApiKey(apiKey);
  const cachedAt = Date.now();
  const prev = LAST_UPLOAD_SERVERS.get(hosterName);
  const byAccount = prev && typeof prev === 'object' && prev.byAccount instanceof Map
    ? prev.byAccount
    : new Map();
  byAccount.set(keyHash, { url: uploadUrl, cachedAt });
  LAST_UPLOAD_SERVERS.set(hosterName, { url: uploadUrl, cachedAt, keyHash, byAccount });
}

function getCachedUploadServer(hosterName, apiKey) {
  const entry = LAST_UPLOAD_SERVERS.get(hosterName);
  if (!entry || typeof entry !== 'object') return null;
  const keyHash = hashApiKey(apiKey);
  const now = Date.now();

  if (entry.byAccount instanceof Map) {
    const acctEntry = entry.byAccount.get(keyHash);
    if (!acctEntry || typeof acctEntry.url !== 'string') return null;
    const cachedAt = Number(acctEntry.cachedAt);
    if (Number.isFinite(cachedAt) && (now - cachedAt) <= LAST_UPLOAD_SERVER_TTL_MS) {
      return acctEntry.url;
    }
    entry.byAccount.delete(keyHash);
    if (entry.byAccount.size === 0) {
      LAST_UPLOAD_SERVERS.delete(hosterName);
    }
    return null;
  }

  if (entry.keyHash && entry.keyHash !== keyHash) return null;
  const cachedUrl = typeof entry.url === 'string' ? entry.url : null;
  const cachedAt = Number(entry.cachedAt);
  if (cachedUrl && Number.isFinite(cachedAt) && (now - cachedAt) <= LAST_UPLOAD_SERVER_TTL_MS) {
    return cachedUrl;
  }
  LAST_UPLOAD_SERVERS.delete(hosterName);
  return null;
}

function evictCachedUploadServer(hosterName, apiKey) {
  const entry = LAST_UPLOAD_SERVERS.get(hosterName);
  if (!entry || typeof entry !== 'object') return;
  const keyHash = hashApiKey(apiKey);
  if (entry.byAccount instanceof Map) {
    entry.byAccount.delete(keyHash);
    if (entry.byAccount.size === 0) {
      LAST_UPLOAD_SERVERS.delete(hosterName);
    } else if (entry.keyHash === keyHash) {
      const [nextKey, nextVal] = entry.byAccount.entries().next().value;
      entry.keyHash = nextKey;
      entry.url = nextVal.url;
      entry.cachedAt = nextVal.cachedAt;
    }
    return;
  }
  if (!entry.keyHash || entry.keyHash === keyHash) {
    LAST_UPLOAD_SERVERS.delete(hosterName);
  }
}

function isAccountServerLookupError(message) {
  const raw = String(message || '');
  if (!raw.trim()) return false;
  if (isStorageExhaustedMessage(raw)) return true;
  const msg = raw.toLowerCase();
  if (msg.includes('invalid') && msg.includes('key')) return true;
  if (msg.includes('unauthorized') || msg.includes('forbidden')) return true;
  if (msg.includes('wrong auth')) return true;
  if (msg.includes('quota exceeded') || msg.includes('quota reached') || msg.includes('too many requests')) return true;
  if (/\b(?:401|403|429)\b/.test(raw)) return true;
  if (/rate[- ]?limit/i.test(raw)) return true;
  if (/\b(?:banned|suspended|disabled|gesperrt|deaktiviert)\b/i.test(raw)) return true;
  return false;
}

function shouldRetryServerLookup(message) {
  const msg = String(message || '').trim();
  if (!msg) return true;
  if (isAccountServerLookupError(msg)) return false;
  const lower = msg.toLowerCase();
  if (lower.includes('no servers available')) return true;
  if (lower.includes('temporar') || lower.includes('busy') || lower.includes('try again')) return true;
  return true;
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

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function parseDoodstreamResult(payload) {
  let item = {};
  const result = payload && typeof payload === 'object' ? payload.result : null;
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object') {
    item = result[0];
  } else if (result && typeof result === 'object') {
    item = result;
  }

  const file_code = cleanCode(item.filecode) || cleanCode(item.file_code) || null;
  return {
    download_url: cleanCode(item.download_url) || cleanCode(item.protected_dl) || (file_code ? `https://doodstream.com/d/${file_code}` : null),
    embed_url: cleanCode(item.protected_embed) || (file_code ? `https://doodstream.com/e/${file_code}` : null),
    file_code
  };
}

function parseVoeResult(payload) {
  let source = payload && typeof payload === 'object' ? payload : {};
  if (Array.isArray(source.result) && source.result.length > 0 && source.result[0] && typeof source.result[0] === 'object') {
    source = source.result[0];
  } else if (source.result && typeof source.result === 'object' && !Array.isArray(source.result)) {
    source = source.result;
  }
  const file = source && typeof source.file === 'object' ? source.file : null;
  const file_code = cleanCode(file?.file_code)
    || cleanCode(file?.filecode)
    || cleanCode(source?.file_code)
    || cleanCode(source?.filecode)
    || null;

  return {
    download_url: file_code ? `https://voe.sx/${file_code}` : null,
    embed_url: file_code ? `https://voe.sx/e/${file_code}` : null,
    file_code
  };
}

function parseByseResult(payload) {
  if (!payload || typeof payload !== 'object') payload = {};
  let file_code = cleanCode(payload.file_code) || cleanCode(payload.code) || null;
  let perFileError = null;

  if (!file_code && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    file_code = cleanCode(payload.data.code) || cleanCode(payload.data.file_code) || cleanCode(payload.data.filecode) || null;
  }
  if (!file_code && Array.isArray(payload.files) && payload.files.length > 0) {
    const f = payload.files[0];
    file_code = (f && (cleanCode(f.filecode) || cleanCode(f.file_code))) || null;
    if (!file_code && f && f.status && !/^(ok|success|done)$/i.test(String(f.status).trim())) {
      perFileError = String(f.status).trim();
    }
  }
  if (!file_code && payload.result) {
    const result = payload.result;
    if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object') {
      file_code = cleanCode(result[0].filecode) || cleanCode(result[0].file_code);
    } else if (typeof result === 'object' && !Array.isArray(result)) {
      file_code = cleanCode(result.filecode) || cleanCode(result.file_code);
    }
  }

  if (!file_code && perFileError) {
    const storageFull = isStorageExhaustedMessage(perFileError);
    const accountLevel = storageFull || isAccountServerLookupError(perFileError);
    const err = new Error(`Byse lehnte Datei ab: ${perFileError}`);
    if (accountLevel) {
      err.accountError = true;
      if (storageFull) err.storageFull = true;
    } else {
      err.fileRejected = true;
      if (/not video file format/i.test(perFileError)) err.suspectReject = true;
    }
    throw err;
  }

  return {
    download_url: file_code ? `https://byse.sx/d/${file_code}` : null,
    embed_url: file_code ? `https://byse.sx/e/${file_code}` : null,
    file_code
  };
}

async function buildMultipart(filePath, formFields, precomputedFileSize = null) {
  const boundary = '----FormBoundary' + crypto.randomBytes(16).toString('hex');
  const fileName = path.basename(filePath);
  const fileSize = Number.isFinite(precomputedFileSize)
    ? precomputedFileSize
    : (await statUploadFile(filePath)).size;

  let preamble = '';
  for (const [key, value] of Object.entries(formFields || {})) {
    const safeKey = sanitizeHeaderValue(key).replace(/"/g, '%22');
    const safeVal = String(value ?? '');
    preamble += `--${boundary}\r\n`;
    preamble += `Content-Disposition: form-data; name="${safeKey}"\r\n\r\n`;
    preamble += `${safeVal}\r\n`;
  }
  preamble += `--${boundary}\r\n`;
  preamble += `Content-Disposition: form-data; name="file"; ${formatMultipartFilenameParams(fileName)}\r\n`;
  preamble += `Content-Type: application/octet-stream\r\n\r\n`;

  const epilogue = `\r\n--${boundary}--\r\n`;

  const preambleBuf = Buffer.from(preamble, 'utf-8');
  const epilogueBuf = Buffer.from(epilogue, 'utf-8');
  const totalSize = preambleBuf.length + fileSize + epilogueBuf.length;

  return { boundary, preambleBuf, epilogueBuf, totalSize, fileSize };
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

async function readFetchTextCapped(res, signal, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (!res) return '';
  const contentType = getHeader(res.headers, 'content-type');
  const isExpectedJson = res.status >= 200 && res.status < 300 && /json/i.test(contentType);
  if (isExpectedJson || !res.body || typeof res.body.getReader !== 'function') {
    const text = typeof res.text === 'function' ? await res.text() : '';
    return isExpectedJson ? text : text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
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
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (truncated) {
      await reader.cancel().catch(() => {});
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readUndiciBodyWithTimeout(body, signal, timeoutMs = RESPONSE_BODY_TIMEOUT_MS, hosterName = 'Hoster', statusCode = 200, headers = null) {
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
      const err = new Error(`Upload-Antwort von ${hosterName} Zeitüberschreitung`);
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

async function apiGet(url, signal) {
  if (signal && signal.aborted) throw createAbortError();

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, API_TIMEOUT);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'follow'
    });
    const text = await readFetchTextCapped(res, controller.signal, MAX_ERROR_BODY_BYTES);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const cfChallenge = isCloudflareChallenge(res.status, res.headers, text);
      const err = new Error(
        cfChallenge
          ? `API-Antwort war Cloudflare-Schutzseite (HTTP ${res.status})`
          : `API-Antwort war kein JSON (HTTP ${res.status}): ${(text || '').slice(0, 200)}`
      );
      if (res.status === 507 || isStorageExhaustedMessage(text)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (cfChallenge || res.status >= 500 || res.status === 200) {
        err.transientNetwork = true;
      } else if ([401, 403, 429].includes(res.status)) {
        err.accountError = true;
      }
      throw err;
    }

    if (!data || typeof data !== 'object') {
      data = {};
    }

    const apiStatus = Number(data?.status) || 0;
    const effectiveStatus = apiStatus >= 400
      ? apiStatus
      : (res.status && res.status !== 200 ? res.status : 0);
    if (effectiveStatus >= 400) {
      const baseMsg = String(data?.msg || data?.message || data?.error || '').trim() || JSON.stringify(data);
      const hasStatus = baseMsg.includes(String(effectiveStatus));
      const fullMsg = hasStatus ? baseMsg : `${effectiveStatus} ${baseMsg}`;
      const err = new Error(fullMsg);
      err.httpStatus = effectiveStatus;
      if (effectiveStatus === 507 || isStorageExhaustedMessage(fullMsg)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (effectiveStatus >= 500 || effectiveStatus === 408) {
        err.transientNetwork = true;
      } else if ([401, 403, 429].includes(effectiveStatus) || isAccountServerLookupError(fullMsg)) {
        err.accountError = true;
      }
      throw err;
    }
    return data;
  } catch (err) {
    if (signal && signal.aborted) throw createAbortError();
    if (timedOut || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      const timeoutErr = new Error(`API-Zeitüberschreitung nach ${Math.round(API_TIMEOUT / 1000)}s`);
      timeoutErr.transientNetwork = true;
      throw timeoutErr;
    }
    redactErrorUrlSecrets(err, url);
    throw err;
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function getUploadServer(hosterName, hosterConfig, apiKey, signal) {
  if (signal && signal.aborted) throw createAbortError();

  let lastMessage = '';
  let lastTransient = false;
  let lastAccountError = false;
  let lastStorageFull = false;

  for (let attempt = 1; attempt <= SERVER_LOOKUP_RETRY.attempts; attempt++) {
    for (const endpoint of hosterConfig.serverEndpoints) {
      const url = `${hosterConfig.apiBase}${endpoint}?key=${encodeURIComponent(apiKey)}`;
      try {
        const data = await apiGet(url, signal);
        const uploadUrl = extractUploadServerUrl(data, hosterConfig.apiBase);
        if (uploadUrl) {
          if (hosterName !== 'doodstream.com' && hosterConfig.allowStaleServerReuse !== false) {
            setCachedUploadServer(hosterName, apiKey, uploadUrl);
          }
          return uploadUrl;
        }

        const apiMessage = data && (data.msg || data.message || data.error)
          ? String(data.msg || data.message || data.error).trim()
          : '';
        if (apiMessage) {
          lastMessage = apiMessage;
          if (isStorageExhaustedMessage(apiMessage)) {
            lastStorageFull = true;
            lastAccountError = true;
          } else if (isAccountServerLookupError(apiMessage)) {
            lastAccountError = true;
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (err && err.message) lastMessage = err.message;
        if (err && err.storageFull === true) {
          lastStorageFull = true;
          lastAccountError = true;
        } else if (err && err.transientNetwork === true) {
          lastTransient = true;
        } else if (err && isStorageExhaustedMessage(err.message)) {
          lastStorageFull = true;
          lastAccountError = true;
        } else if (err && (err.accountError === true || isAccountServerLookupError(err.message))) {
          lastAccountError = true;
        }
      }

      const retryable = !lastAccountError && !lastStorageFull && (lastTransient || shouldRetryServerLookup(lastMessage));
      if (!retryable) {
        break;
      }
    }

    const canRetry = !lastAccountError && !lastStorageFull && (lastTransient || shouldRetryServerLookup(lastMessage));
    if (attempt < SERVER_LOOKUP_RETRY.attempts && canRetry) {
      await sleep(SERVER_LOOKUP_RETRY.delayMs, signal);
      continue;
    }

    break;
  }

  const isAccountFailure = lastAccountError || lastStorageFull || (!lastTransient && !shouldRetryServerLookup(lastMessage));

  const allowCachedReuse = hosterName !== 'doodstream.com' && hosterConfig.allowStaleServerReuse !== false;
  if (allowCachedReuse && !isAccountFailure) {
    const cachedUrl = getCachedUploadServer(hosterName, apiKey);
    if (cachedUrl) {
      return cachedUrl;
    }
  }

  if (!isAccountFailure && Array.isArray(hosterConfig.fallbackUploadServers)) {
    for (const fallback of hosterConfig.fallbackUploadServers) {
      const normalized = normalizeAbsoluteUrl(fallback, hosterConfig.apiBase);
      if (normalized) {
        if (allowCachedReuse) {
          setCachedUploadServer(hosterName, apiKey, normalized);
        }
        return normalized;
      }
    }
  }

  if (lastMessage) {
    const e = new Error(`Kein Upload-Server erhalten: ${lastMessage}`);
    if (isAccountFailure) {
      e.accountError = true;
      if (lastStorageFull || isStorageExhaustedMessage(lastMessage)) {
        e.storageFull = true;
      }
    } else {
      e.hosterTransient = true;
      if (lastTransient) e.transientNetwork = true;
    }
    throw e;
  }
  const fallbackErr = new Error('Kein Upload-Server erhalten.');
  fallbackErr.hosterTransient = true;
  if (lastTransient) fallbackErr.transientNetwork = true;
  throw fallbackErr;
}

async function _fetchByseFileList(apiKey, signal) {
  if (signal && signal.aborted) return null;
  const key = String(apiKey || '').trim();
  if (!key) return null;
  const url = `${BYSE_V2_API_BASE}/files?limit=100`;
  try {
    const { body, statusCode, headers } = await request(url, {
      method: 'GET',
      signal,
      dispatcher: uploadAgent,
      headers: {
        'Authorization': `Bearer ${key}`,
        'Accept': 'application/json',
        'User-Agent': 'multi-hoster-uploader/1.1'
      },
      headersTimeout: 30_000,
      bodyTimeout: 30_000
    });
    const text = await readUndiciBodyWithTimeout(body, signal, RESPONSE_BODY_TIMEOUT_MS, 'byse.sx', statusCode, headers);
    if (statusCode < 200 || statusCode >= 300) return null;
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return null;
    const src = Array.isArray(data.data) ? data.data
      : (Array.isArray(data.files) ? data.files
        : (data.result && Array.isArray(data.result.files) ? data.result.files
          : (Array.isArray(data.result) ? data.result : null)));
    if (!Array.isArray(src)) return null;
    return src.map(f => ({
      file_code: String(f?.code || f?.file_code || f?.filecode || '').trim(),
      file_name: String(f?.file_name || f?.title || f?.name || '').trim(),
      title: String(f?.title || '').trim()
    })).filter(f => f.file_code);
  } catch {
    return null;
  }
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

function _normalizeFileTitle(s) {
  return decodeHtmlEntities(s)
    .trim()
    .replace(VIDEO_EXT_RE, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function _normalizeFileTitleTranslit(s) {
  return decodeHtmlEntities(s)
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

function _titlesMatch(localFileName, serverFileName) {
  const localBase = _normalizeFileTitle(localFileName);
  const serverBase = _normalizeFileTitle(serverFileName);
  if (!localBase || !serverBase) return false;

  const localTranslit = _normalizeFileTitleTranslit(localFileName);
  const serverTranslit = _normalizeFileTitleTranslit(serverFileName);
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

const BYSE_POLL = { attempts: 15, delayMs: 2000 };

async function _resolveByseUploadByName(apiKey, fileName, baselineCodes, signal) {
  if (!(baselineCodes instanceof Set)) return null;
  const POLL_ATTEMPTS = BYSE_POLL.attempts;
  const POLL_DELAY_MS = BYSE_POLL.delayMs;
  for (let i = 0; i < POLL_ATTEMPTS; i++) {
    if (signal && signal.aborted) return null;
    const list = await _fetchByseFileList(apiKey, signal);
    if (Array.isArray(list)) {
      const newFiles = list.filter(f => !baselineCodes.has(f.file_code));
      const match = newFiles.find(f => _titlesMatch(fileName, f.file_name) || (f.title && _titlesMatch(fileName, f.title)));
      if (match) {
        return {
          download_url: `https://byse.sx/d/${match.file_code}`,
          embed_url: `https://byse.sx/e/${match.file_code}`,
          file_code: match.file_code
        };
      }
    }
    if (i < POLL_ATTEMPTS - 1) {
      try {
        await sleep(POLL_DELAY_MS, signal);
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function _fetchDoodstreamFileList(apiKey, signal) {
  if (signal && signal.aborted) return null;
  const url = `https://doodapi.co/api/file/list?key=${encodeURIComponent(apiKey)}&per_page=200&sort=created&order=desc`;
  try {
    const { body, statusCode, headers } = await request(url, {
      method: 'GET',
      signal,
      dispatcher: uploadAgent,
      headers: { 'Accept': 'application/json', 'User-Agent': 'multi-hoster-uploader/1.1' },
      headersTimeout: 30_000,
      bodyTimeout: 30_000
    });
    const text = await readUndiciBodyWithTimeout(body, signal, RESPONSE_BODY_TIMEOUT_MS, 'doodstream.com', statusCode, headers);
    if (statusCode < 200 || statusCode >= 300) return null;
    const data = JSON.parse(text);
    const files = data && data.result && Array.isArray(data.result.files) ? data.result.files : null;
    if (!Array.isArray(files)) return null;
    return files.map(f => ({
      file_code: String(f?.file_code || f?.filecode || '').trim(),
      file_name: String(f?.title || f?.file_name || f?.name || '').trim()
    })).filter(f => f.file_code);
  } catch {
    return null;
  }
}

const DOODSTREAM_POLL = { attempts: 12, delayMs: 2500 };

async function _resolveDoodstreamUploadByName(apiKey, fileName, baselineCodes, signal) {
  if (!(baselineCodes instanceof Set)) return null;
  const POLL_ATTEMPTS = DOODSTREAM_POLL.attempts;
  const POLL_DELAY_MS = DOODSTREAM_POLL.delayMs;
  for (let i = 0; i < POLL_ATTEMPTS; i++) {
    if (signal && signal.aborted) return null;
    const list = await _fetchDoodstreamFileList(apiKey, signal);
    if (Array.isArray(list)) {
      const fresh = list.filter(f => !baselineCodes.has(f.file_code));
      const match = fresh.find(f => _titlesMatch(fileName, f.file_name));
      if (match) {
        return {
          download_url: `https://doodstream.com/d/${match.file_code}`,
          embed_url: `https://doodstream.com/e/${match.file_code}`,
          file_code: match.file_code
        };
      }
    }
    if (i < POLL_ATTEMPTS - 1) {
      try {
        await sleep(POLL_DELAY_MS, signal);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function redactByseSecret(text, secret) {
  let out = String(text || '');
  if (secret) {
    const s = String(secret);
    out = out.replaceAll(s, '<redacted>').replaceAll(encodeURIComponent(s), '<redacted>');
  }
  return out;
}

function parseRetryAfterMs(headers, fallbackMs, maxMs = 15_000) {
  const raw = getHeader(headers, 'retry-after').trim();
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxMs, Math.max(100, Math.ceil(seconds * 1000)));
    }
  }
  return Math.min(maxMs, Math.max(1, Number(fallbackMs) || 1000));
}

function classifyByseV2Error(statusCode, payload, rawText, headers, apiKey) {
  const errObj = payload && typeof payload.error === 'object' && payload.error !== null ? payload.error : null;
  const code = String(errObj?.code || '').trim().toLowerCase();
  const baseMsg = String(errObj?.message || payload?.message || payload?.msg || '').trim();
  const cfChallenge = isCloudflareChallenge(statusCode, headers, rawText);
  const rawMessage = baseMsg
    ? (code ? `${code}: ${baseMsg}` : baseMsg)
    : (cfChallenge
      ? `BYSE API lieferte Cloudflare-Schutzseite (HTTP ${statusCode})`
      : `BYSE API fehlgeschlagen (HTTP ${statusCode})`);
  const message = redactByseSecret(rawMessage, apiKey);
  const err = new Error(message);
  err.httpStatus = statusCode;
  if (code) err.apiErrorCode = code;

  if (code === 'no_space' || statusCode === 507 || isStorageExhaustedMessage(message)) {
    err.storageFull = true;
    err.accountError = true;
    return err;
  }
  if (BYSE_V2_FILE_REJECT_CODES.has(code) || statusCode === 413) {
    err.fileRejected = true;
    return err;
  }
  if (BYSE_V2_ACCOUNT_ERROR_CODES.has(code) || (!cfChallenge && (statusCode === 401 || statusCode === 403))) {
    err.accountError = true;
    return err;
  }
  if (code === 'too_many_at_once' || code === 'too_many_uploads') {
    err.transientNetwork = true;
    err.hosterTransient = true;
    err.retryAfterMs = parseRetryAfterMs(headers, SERVER_LOOKUP_RETRY.delayMs);
    return err;
  }
  if (code === 'too_many_requests' || statusCode === 429) {
    err.accountError = true;
    err.retryAfterMs = parseRetryAfterMs(headers, SERVER_LOOKUP_RETRY.delayMs);
    return err;
  }
  if (BYSE_V2_TRANSIENT_CODES.has(code) || cfChallenge || statusCode >= 500 || statusCode === 408) {
    err.transientNetwork = true;
    err.hosterTransient = true;
    return err;
  }
  return err;
}

function classifyByseV2StateFailure(errorReason) {
  const code = String(errorReason || 'failed').trim().toLowerCase();
  if (code === 'space') {
    const err = new Error('Byse Speicher voll (space)');
    err.storageFull = true;
    err.accountError = true;
    err.apiErrorCode = code;
    return err;
  }
  if (code === 'banned') {
    const err = new Error('Byse Account gesperrt (banned)');
    err.accountError = true;
    err.apiErrorCode = code;
    return err;
  }
  if (code === 'not_video') {
    const err = new Error('Byse lehnte Datei ab: not_video');
    err.fileRejected = true;
    err.suspectReject = true;
    err.apiErrorCode = code;
    return err;
  }
  if (code === 'too_long' || code === 'too_short') {
    const err = new Error(`Byse lehnte Datei ab: ${code}`);
    err.fileRejected = true;
    err.apiErrorCode = code;
    return err;
  }
  const err = new Error(`Byse Upload fehlgeschlagen: ${code}`);
  err.hosterTransient = true;
  err.apiErrorCode = code;
  return err;
}

async function createByseV2Upload(apiKey, fileName, sizeBytes, signal) {
  if (signal && signal.aborted) throw createAbortError();
  const key = String(apiKey || '').trim();
  if (!key) {
    const err = new Error('BYSE Upload: API-Key fehlt');
    err.accountError = true;
    throw err;
  }

  const endpoint = `${BYSE_V2_API_BASE}/uploads`;
  const requestBody = JSON.stringify({ file_name: fileName, size_bytes: sizeBytes });
  let lastError = null;

  for (let attempt = 1; attempt <= SERVER_LOOKUP_RETRY.attempts; attempt += 1) {
    if (signal && signal.aborted) throw createAbortError();

    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, API_TIMEOUT);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'multi-hoster-uploader/1.1'
        },
        body: requestBody,
        signal: controller.signal,
        redirect: 'follow'
      });
      const text = await readFetchTextCapped(res, controller.signal, MAX_ERROR_BODY_BYTES);
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        const parseErr = classifyByseV2Error(res.status, null, text, res.headers, key);
        if (res.status >= 200 && res.status < 300) {
          parseErr.transientNetwork = true;
          parseErr.hosterTransient = true;
        }
        throw parseErr;
      }

      if (res.status < 200 || res.status >= 300 || (payload && payload.error)) {
        throw classifyByseV2Error(res.status, payload, text, res.headers, key);
      }

      const data = payload && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? payload.data
        : null;
      const partUrl = data ? normalizeAbsoluteUrl(data.part_url, BYSE_V2_API_BASE) : null;
      const stateUrl = data ? normalizeAbsoluteUrl(data.state_url, BYSE_V2_API_BASE) : null;
      const cancelUrl = data && data.cancel_url ? normalizeAbsoluteUrl(data.cancel_url, BYSE_V2_API_BASE) : null;
      const partSize = Number(data?.part_size);
      const parts = Number(data?.parts);
      const partsAtOnce = Number(data?.parts_at_once);

      if (
        !partUrl
        || !stateUrl
        || !Number.isSafeInteger(partSize) || partSize <= 0
        || !Number.isSafeInteger(parts) || parts <= 0
      ) {
        const invalidErr = new Error('Byse v2 Upload-Initialisierung lieferte ungültige Upload-Daten');
        invalidErr.hosterTransient = true;
        invalidErr.transientNetwork = true;
        throw invalidErr;
      }

      return {
        id: String(data.id || '').trim(),
        partSize,
        parts,
        partsAtOnce: Number.isSafeInteger(partsAtOnce) && partsAtOnce > 0 ? partsAtOnce : BYSE_V2_CONFIG.maxPartsConcurrency,
        partUrl,
        stateUrl,
        cancelUrl
      };
    } catch (err) {
      if (signal && signal.aborted) throw createAbortError();
      if (timedOut || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
        const timeoutErr = new Error(`Byse Upload-Start Zeitüberschreitung nach ${Math.round(API_TIMEOUT / 1000)}s`);
        timeoutErr.transientNetwork = true;
        timeoutErr.hosterTransient = true;
        lastError = timeoutErr;
      } else {
        if (err && typeof err.message === 'string') {
          err.message = redactByseSecret(err.message, key);
        }
        lastError = err;
      }

      const retryable = Boolean(
        lastError
        && !lastError.accountError
        && !lastError.storageFull
        && !lastError.fileRejected
        && (lastError.transientNetwork || lastError.hosterTransient || !lastError.httpStatus)
      );
      if (!retryable || attempt >= SERVER_LOOKUP_RETRY.attempts) {
        if (lastError && !lastError.accountError && !lastError.storageFull && !lastError.fileRejected && !lastError.hosterTransient && !lastError.httpStatus) {
          lastError.transientNetwork = true;
          lastError.hosterTransient = true;
        }
        throw lastError;
      }
      const delayMs = lastError.retryAfterMs || SERVER_LOOKUP_RETRY.delayMs;
      await sleep(delayMs, signal);
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  throw lastError || Object.assign(new Error('Byse Upload-Start fehlgeschlagen'), { hosterTransient: true, transientNetwork: true });
}

async function cancelByseV2Upload(cancelUrl) {
  if (!cancelUrl) return;
  const doCancel = async (method) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BYSE_V2_CONFIG.cancelTimeoutMs);
    timer.unref?.();
    try {
      return await fetch(cancelUrl, {
        method,
        signal: controller.signal,
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'multi-hoster-uploader/1.1'
        }
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const res = await doCancel('POST');
    if (res && res.status === 405) {
      const allow = getHeader(res.headers, 'allow')
        .split(',')
        .map(m => m.trim().toUpperCase())
        .filter(Boolean);
      const nextMethod = allow.find(m => m === 'DELETE' || m === 'GET' || m === 'PUT') || 'DELETE';
      await doCancel(nextMethod);
    }
  } catch {}
}

function filterPatchesForRange(patches, start, length) {
  if (!Array.isArray(patches) || patches.length === 0) return [];
  const end = start + length;
  const out = [];
  for (const patch of patches) {
    if (patch.offset < end && (patch.offset + patch.bytes.length) > start) {
      out.push(patch);
    }
  }
  return out;
}

function findMissingByseParts(totalParts, receivedRanges) {
  const seen = new Uint8Array(totalParts);
  if (Array.isArray(receivedRanges)) {
    for (const range of receivedRanges) {
      if (!Array.isArray(range) || range.length < 2) continue;
      const from = Math.max(0, Math.floor(Number(range[0])));
      const to = Math.min(totalParts - 1, Math.floor(Number(range[1])));
      if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) continue;
      for (let i = from; i <= to; i += 1) seen[i] = 1;
    }
  }
  const missing = [];
  for (let i = 0; i < totalParts; i += 1) {
    if (!seen[i]) missing.push(i);
  }
  return missing;
}

function isPartInReceivedRanges(partIndex, receivedRanges) {
  if (!Array.isArray(receivedRanges)) return false;
  for (const range of receivedRanges) {
    if (!Array.isArray(range) || range.length < 2) continue;
    const from = Math.floor(Number(range[0]));
    const to = Math.floor(Number(range[1]));
    if (Number.isFinite(from) && Number.isFinite(to) && partIndex >= from && partIndex <= to) {
      return true;
    }
  }
  return false;
}

async function probeByseV2PartArrival(stateUrl, partIndex, signal) {
  if (!stateUrl || (signal && signal.aborted)) return 'unknown';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(API_TIMEOUT, 10_000));
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(stateUrl, {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'User-Agent': 'multi-hoster-uploader/1.1' },
      signal: controller.signal,
      redirect: 'follow'
    });
    if (res.status < 200 || res.status >= 300) return 'unknown';
    const text = await readFetchTextCapped(res, controller.signal, MAX_ERROR_BODY_BYTES);
    const payload = text ? JSON.parse(text) : null;
    const state = String(payload?.state || '').trim().toLowerCase();
    if (state === 'done' || state === 'failed') return 'closed';
    if (state === 'receiving' && isPartInReceivedRanges(partIndex, payload?.received)) return 'received';
    return 'missing';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function sendByseV2Part(upload, partIndex, filePath, fileSize, patches, throttle, reportPartBytes, signal) {
  const start = partIndex * upload.partSize;
  const length = Math.min(upload.partSize, fileSize - start);
  const partUrl = upload.partUrl.replace(/\{n\}/gi, String(partIndex));
  const rangePatches = filterPatchesForRange(patches, start, length);

  for (let attempt = 0; attempt < BYSE_V2_CONFIG.partRetryAttempts; attempt += 1) {
    if (signal && signal.aborted) throw createAbortError();
    let res;
    try {
      res = await uploadStreamInWorker({
        url: partUrl,
        method: 'POST',
        mode: 'raw',
        filePath,
        fileSize,
        rangeOffset: start,
        rangeLength: length,
        patches: rangePatches,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(length),
          'Accept': 'application/json, text/plain;q=0.9, */*;q=0.8',
          'User-Agent': 'multi-hoster-uploader/1.1'
        },
        headersTimeout: UPLOAD_TIMEOUT,
        bodyTimeout: UPLOAD_TIMEOUT,
        responseBodyTimeoutMs: RESPONSE_BODY_TIMEOUT_MS,
        responseBodyTimeoutMessage: 'Upload-Antwort von byse.sx Zeitüberschreitung',
        stallTimeoutMs: UPLOAD_STALL_TIMEOUT_MS,
        stallMessage: `Upload zu byse.sx abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`,
        keepStallTimerForResponse: false,
        maxResponseBytes: MAX_ERROR_BODY_BYTES,
        onProgress: (uploaded) => reportPartBytes(partIndex, Math.min(length, uploaded)),
        throttle,
        signal
      });
    } catch (err) {
      if (signal && signal.aborted) throw createAbortError();
      if (err && (err.name === 'AbortError' || err.localFile === true || err.code === 'ERR_UNEXPECTED_EOF')) {
        throw err;
      }
      const postBodyDisruption = (
        isHttpParserError(err)
        || isContentLengthMismatchError(err)
        || isPrematureCloseError(err)
        || isSocketClosedError(err)
        || err?.code === 'UPLOAD_WORKER_CRASHED'
      ) && (Boolean(err && err.bodyTransmitted) || (Number.isFinite(err?.bytesSent) && err.bytesSent >= length));
      if (postBodyDisruption) {
        const arrival = await probeByseV2PartArrival(upload.stateUrl, partIndex, signal);
        if (arrival === 'closed') {
          reportPartBytes(partIndex, length);
          return { closed: true };
        }
        if (arrival === 'received') {
          reportPartBytes(partIndex, length);
          return { closed: false };
        }
      }
      if (err && err.stalled) {
        const stallErr = new Error(`Upload zu byse.sx abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`);
        stallErr.transientNetwork = true;
        if (attempt >= BYSE_V2_CONFIG.partRetryAttempts - 1) throw stallErr;
      } else if (attempt >= BYSE_V2_CONFIG.partRetryAttempts - 1) {
        if (err && typeof err === 'object') err.transientNetwork = true;
        throw err;
      }
      reportPartBytes(partIndex, 0);
      const backoff = Math.min(30_000, BYSE_V2_CONFIG.partRetryBaseDelayMs * (2 ** attempt));
      await sleep(backoff, signal);
      continue;
    }

    const { statusCode, headers, bodyText } = res;
    if (statusCode >= 200 && statusCode < 300) {
      reportPartBytes(partIndex, length);
      return { closed: false };
    }
    if (statusCode === 409) {
      return { closed: true };
    }
    if (statusCode === 404) {
      const err = new Error(`Byse Upload-Sitzung abgelaufen (Part ${partIndex}, HTTP 404)`);
      err.httpStatus = 404;
      err.transientNetwork = true;
      err.hosterTransient = true;
      err.uploadExpired = true;
      throw err;
    }
    if (statusCode === 400) {
      const err = new Error(`Byse Part ${partIndex} ungültig (HTTP 400)`);
      err.httpStatus = 400;
      err.hosterTransient = true;
      throw err;
    }
    if (statusCode === 413) {
      const err = new Error(`Byse Part ${partIndex} zu groß (HTTP 413)`);
      err.httpStatus = 413;
      err.fileRejected = true;
      throw err;
    }
    if (statusCode === 507 || isStorageExhaustedMessage(bodyText)) {
      const err = new Error(`Byse Speicher voll beim Part-Upload (HTTP ${statusCode})`);
      err.httpStatus = statusCode;
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }

    const retryable = statusCode === 429 || statusCode >= 500 || isCloudflareChallenge(statusCode, headers, bodyText);
    if (!retryable || attempt >= BYSE_V2_CONFIG.partRetryAttempts - 1) {
      const err = new Error(`Byse Part ${partIndex} fehlgeschlagen (HTTP ${statusCode})`);
      err.httpStatus = statusCode;
      if (retryable) {
        err.transientNetwork = true;
        err.hosterTransient = true;
      }
      throw err;
    }

    reportPartBytes(partIndex, 0);
    const delayMs = parseRetryAfterMs(headers, BYSE_V2_CONFIG.partRetryBaseDelayMs * (2 ** attempt), 30_000);
    await sleep(delayMs, signal);
  }

  const err = new Error(`Byse Part ${partIndex} konnte nach mehreren Versuchen nicht übertragen werden`);
  err.transientNetwork = true;
  err.hosterTransient = true;
  throw err;
}

async function pollByseV2UploadState(stateUrl, signal, options = {}) {
  const deadline = Date.now() + BYSE_V2_CONFIG.stateMaxWaitMs;
  const allowMissingResend = Boolean(options.allowMissingResend);
  let receivingPolls = 0;

  while (Date.now() <= deadline) {
    if (signal && signal.aborted) throw createAbortError();

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, API_TIMEOUT);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let res;
    let text = '';
    try {
      res = await fetch(stateUrl, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'multi-hoster-uploader/1.1'
        },
        signal: controller.signal,
        redirect: 'follow'
      });
      text = await readFetchTextCapped(res, controller.signal, MAX_ERROR_BODY_BYTES);
    } catch (err) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) throw createAbortError();
      if (Date.now() >= deadline) {
        const finalErr = timedOut ? new Error('Byse Upload-Status Zeitüberschreitung') : err;
        if (finalErr && typeof finalErr === 'object') finalErr.transientNetwork = true;
        throw finalErr;
      }
      await sleep(BYSE_V2_CONFIG.statePollIntervalMs, signal);
      continue;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    if (res.status === 404) {
      const err = new Error('Byse Upload-Status nicht mehr vorhanden (HTTP 404)');
      err.httpStatus = 404;
      err.transientNetwork = true;
      err.hosterTransient = true;
      err.uploadExpired = true;
      throw err;
    }

    if (res.status === 429 || res.status >= 500 || isCloudflareChallenge(res.status, res.headers, text)) {
      if (Date.now() >= deadline) {
        const err = new Error(`Byse Upload-Status fehlgeschlagen (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      const delayMs = parseRetryAfterMs(res.headers, BYSE_V2_CONFIG.statePollIntervalMs);
      await sleep(delayMs, signal);
      continue;
    }

    let payload = null;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      if (Date.now() >= deadline) {
        const err = new Error(`Byse Upload-Status war kein JSON (HTTP ${res.status})`);
        err.transientNetwork = true;
        err.hosterTransient = true;
        throw err;
      }
      await sleep(BYSE_V2_CONFIG.statePollIntervalMs, signal);
      continue;
    }

    const state = String(payload?.state || '').trim().toLowerCase();
    if (state === 'done') {
      const file_code = cleanCode(payload?.file_code) || cleanCode(payload?.code) || null;
      if (!file_code) {
        const err = new Error('Byse Upload-Status meldete done ohne file_code');
        err.hosterTransient = true;
        throw err;
      }
      return { state: 'done', file_code };
    }
    if (state === 'failed') {
      throw classifyByseV2StateFailure(payload?.error || payload?.reason);
    }
    if (state === 'receiving') {
      receivingPolls += 1;
      if (allowMissingResend && receivingPolls >= 3 && Array.isArray(payload?.received)) {
        return { state: 'receiving', received: payload.received };
      }
    }

    if (Date.now() >= deadline) break;
    await sleep(BYSE_V2_CONFIG.statePollIntervalMs, signal);
  }

  const timeoutErr = new Error('Byse Upload-Status hat das Zeitlimit überschritten');
  timeoutErr.transientNetwork = true;
  timeoutErr.hosterTransient = true;
  throw timeoutErr;
}

async function uploadByseV2(filePath, apiKey, onProgress, signal, throttle, opts) {
  if (signal && signal.aborted) throw createAbortError();

  const preAbort = new AbortController();
  const onPreParentAbort = () => preAbort.abort();
  if (signal) signal.addEventListener('abort', onPreParentAbort, { once: true });

  const fileStatPromise = statUploadFile(filePath, preAbort.signal);
  const patchesPromise = fileStatPromise.then((st) => getCachedAttachmentVoidPatches(filePath, st)).catch(() => []);

  let fileStat;
  let patches;
  try {
    [fileStat, patches] = await Promise.all([fileStatPromise, patchesPromise]);
  } catch (err) {
    preAbort.abort();
    if (signal && signal.aborted) throw createAbortError();
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onPreParentAbort);
  }

  if (signal && signal.aborted) throw createAbortError();
  if (!Number.isFinite(fileStat.size) || fileStat.size <= 0) {
    const err = new Error('Byse lehnte Datei ab: Datei ist leer (0 Bytes)');
    err.fileRejected = true;
    throw err;
  }

  if (patches.length && opts && typeof opts.onAttachmentsHidden === 'function') {
    opts.onAttachmentsHidden(patches.length);
  }

  const fileName = path.basename(filePath);
  const upload = await createByseV2Upload(apiKey, fileName, fileStat.size, signal);

  const partSent = new Float64Array(upload.parts);
  let totalSent = 0;
  let maxReported = 0;
  const reportPartBytes = (partIdx, bytes) => {
    const clamped = Math.max(0, Number(bytes) || 0);
    const prev = partSent[partIdx];
    if (clamped === prev) return;
    partSent[partIdx] = clamped;
    totalSent += clamped - prev;
    if (onProgress && totalSent > maxReported) {
      maxReported = Math.min(fileStat.size, totalSent);
      try { onProgress(maxReported, fileStat.size); } catch {}
    }
  };

  const runParts = async (partIndices) => {
    const partAbort = new AbortController();
    const onParentAbort = () => partAbort.abort();
    if (signal) {
      if (signal.aborted) partAbort.abort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }

    let cursor = 0;
    let closedEarly = false;
    let fatalError = null;
    const workerCount = Math.max(1, Math.min(partIndices.length, upload.partsAtOnce, BYSE_V2_CONFIG.maxPartsConcurrency));

    const worker = async () => {
      while (!fatalError && !closedEarly) {
        if (partAbort.signal.aborted) break;
        const pos = cursor;
        if (pos >= partIndices.length) break;
        cursor += 1;
        const partIdx = partIndices[pos];
        try {
          const outcome = await sendByseV2Part(
            upload,
            partIdx,
            filePath,
            fileStat.size,
            patches,
            throttle,
            reportPartBytes,
            partAbort.signal
          );
          if (outcome && outcome.closed) {
            closedEarly = true;
            partAbort.abort();
            return;
          }
        } catch (err) {
          if (closedEarly) return;
          if (!fatalError) {
            fatalError = err;
            partAbort.abort();
          }
          return;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }

    if (signal && signal.aborted) {
      await cancelByseV2Upload(upload.cancelUrl);
      throw createAbortError();
    }
    if (fatalError && !closedEarly) {
      if (!fatalError.uploadExpired) {
        await cancelByseV2Upload(upload.cancelUrl);
      }
      throw fatalError;
    }
    return { closedEarly };
  };

  const allParts = Array.from({ length: upload.parts }, (_, i) => i);
  const { closedEarly } = await runParts(allParts);

  let stateOutcome;
  try {
    stateOutcome = await pollByseV2UploadState(upload.stateUrl, signal, { allowMissingResend: !closedEarly });
    if (stateOutcome.state === 'receiving') {
      const missingParts = findMissingByseParts(upload.parts, stateOutcome.received);
      if (missingParts.length > 0) {
        for (const idx of missingParts) reportPartBytes(idx, 0);
        await runParts(missingParts);
      }
      stateOutcome = await pollByseV2UploadState(upload.stateUrl, signal, { allowMissingResend: false });
    }
  } catch (err) {
    if (signal && signal.aborted) {
      await cancelByseV2Upload(upload.cancelUrl);
      throw createAbortError();
    }
    throw err;
  }

  if (onProgress && maxReported < fileStat.size) {
    try { onProgress(fileStat.size, fileStat.size); } catch {}
  }

  const file_code = stateOutcome.file_code;
  if (opts && opts.byseBaseline instanceof Set) {
    opts.byseBaseline.add(file_code);
  }
  return {
    download_url: `https://byse.sx/d/${file_code}`,
    embed_url: `https://byse.sx/e/${file_code}`,
    file_code
  };
}

async function uploadFile(hosterName, filePath, apiKey, onProgress, signal, throttle, opts) {
  const config = HOSTER_CONFIGS[hosterName];
  if (!config) throw new Error(`Unbekannter Hoster: ${hosterName}`);
  if (signal && signal.aborted) throw createAbortError();

  if (hosterName === 'byse.sx') {
    return uploadByseV2(filePath, apiKey, onProgress, signal, throttle, opts);
  }

  const preAbort = new AbortController();
  const onPreParentAbort = () => preAbort.abort();
  if (signal) signal.addEventListener('abort', onPreParentAbort, { once: true });

  const byseBaselinePromise = hosterName === 'byse.sx'
    ? (opts && opts.byseBaseline instanceof Set
      ? Promise.resolve(opts.byseBaseline)
      : _fetchByseFileList(apiKey, preAbort.signal).then((list) => (Array.isArray(list) ? new Set(list.map(f => f.file_code)) : null)))
    : Promise.resolve(null);

  const doodBaselinePromise = hosterName === 'doodstream.com'
    ? (opts && opts.doodBaseline instanceof Set
      ? Promise.resolve(opts.doodBaseline)
      : _fetchDoodstreamFileList(apiKey, preAbort.signal).then((list) => (Array.isArray(list) ? new Set(list.map(f => f.file_code)) : null)))
    : Promise.resolve(null);

  const fileStatPromise = statUploadFile(filePath, preAbort.signal);

  const patchesPromise = hosterName === 'byse.sx'
    ? fileStatPromise.then((st) => getCachedAttachmentVoidPatches(filePath, st)).catch(() => [])
    : Promise.resolve([]);

  let byseBaseline;
  let doodBaseline;
  let uploadUrl;
  let patches;
  let fileStat;
  try {
    [byseBaseline, doodBaseline, uploadUrl, patches, fileStat] = await Promise.all([
      byseBaselinePromise,
      doodBaselinePromise,
      getUploadServer(hosterName, config, apiKey, preAbort.signal),
      patchesPromise,
      fileStatPromise
    ]);
  } catch (err) {
    preAbort.abort();
    if (signal && signal.aborted) throw createAbortError();
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onPreParentAbort);
  }

  if (signal && signal.aborted) throw createAbortError();

  const targetUrl = config.buildUploadUrl(uploadUrl, apiKey);
  const formFields = config.formFields(apiKey);

  if (patches.length && opts && typeof opts.onAttachmentsHidden === 'function') opts.onAttachmentsHidden(patches.length);

  const { boundary, preambleBuf, epilogueBuf, totalSize } = await buildMultipart(
    filePath,
    formFields,
    fileStat.size
  );

  let statusCode;
  let headers;
  let rawBody;
  try {
    const response = await uploadStreamInWorker({
      url: targetUrl,
      method: 'POST',
      mode: 'multipart',
      filePath,
      fileSize: fileStat.size,
      preamble: preambleBuf,
      epilogue: epilogueBuf,
      patches,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(totalSize),
        'Accept': 'application/json, text/plain;q=0.9, */*;q=0.8',
        'User-Agent': 'multi-hoster-uploader/1.1'
      },
      headersTimeout: UPLOAD_TIMEOUT,
      bodyTimeout: UPLOAD_TIMEOUT,
      responseBodyTimeoutMs: RESPONSE_BODY_TIMEOUT_MS,
      responseBodyTimeoutMessage: `Upload-Antwort von ${hosterName} Zeitüberschreitung`,
      stallTimeoutMs: UPLOAD_STALL_TIMEOUT_MS,
      stallMessage: `Upload zu ${hosterName} abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`,
      keepStallTimerForResponse: false,
      maxResponseBytes: MAX_ERROR_BODY_BYTES,
      onProgress,
      throttle,
      signal
    });
    statusCode = response.statusCode;
    headers = response.headers || {};
    rawBody = response.bodyText;
  } catch (err) {
    evictCachedUploadServer(hosterName, apiKey);
    if (signal && signal.aborted) throw createAbortError();
    if (err && err.stalled) {
      const stallErr = new Error(`Upload zu ${hosterName} abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`);
      stallErr.transientNetwork = true;
      throw stallErr;
    }
    if (err && err.name === 'TimeoutError') {
      err.transientNetwork = true;
    }
    if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err) || isSocketClosedError(err) || err?.code === 'UPLOAD_WORKER_CRASHED') {
      const sent = err && Number.isFinite(err.bytesSent) ? err.bytesSent : 0;
      if (Boolean(err && err.bodyTransmitted) || sent >= fileStat.size) {
        if (hosterName === 'byse.sx' && byseBaseline) {
          const polled = await _resolveByseUploadByName(apiKey, path.basename(filePath), byseBaseline, signal);
          if (signal && signal.aborted) throw createAbortError();
          if (polled) {
            if (polled.file_code) byseBaseline.add(polled.file_code);
            return polled;
          }
        } else if (hosterName === 'doodstream.com' && doodBaseline) {
          const polled = await _resolveDoodstreamUploadByName(apiKey, path.basename(filePath), doodBaseline, signal);
          if (signal && signal.aborted) throw createAbortError();
          if (polled) {
            if (polled.file_code) doodBaseline.add(polled.file_code);
            return polled;
          }
        }
      }
      if (err && typeof err === 'object') {
        err.transientNetwork = true;
      }
    }
    throw err;
  }

  let payload = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    if (statusCode === 524) {
      if (hosterName === 'byse.sx' && byseBaseline) {
        const polled = await _resolveByseUploadByName(apiKey, path.basename(filePath), byseBaseline, signal);
        if (signal && signal.aborted) throw createAbortError();
        if (polled) {
          if (polled.file_code) byseBaseline.add(polled.file_code);
          return polled;
        }
      } else if (hosterName === 'doodstream.com' && doodBaseline) {
        const polled = await _resolveDoodstreamUploadByName(apiKey, path.basename(filePath), doodBaseline, signal);
        if (signal && signal.aborted) throw createAbortError();
        if (polled) {
          if (polled.file_code) doodBaseline.add(polled.file_code);
          return polled;
        }
      }
    }
    const cfChallenge = isCloudflareChallenge(statusCode, headers, rawBody);
    const snippet = rawBody ? rawBody.slice(0, 240).replace(/\s+/g, ' ').trim() : '';
    const err = new Error(
      cfChallenge
        ? `Upload-Antwort von ${hosterName} war Cloudflare-Schutzseite (HTTP ${statusCode})`
        : `Upload-Antwort von ${hosterName} war kein JSON (HTTP ${statusCode}${snippet ? `): ${snippet}` : ')'}`
    );
    err.httpStatus = statusCode;
    if (statusCode === 507 || isStorageExhaustedMessage(rawBody)) {
      err.storageFull = true;
      err.accountError = true;
    } else if (cfChallenge || statusCode >= 500 || statusCode === 200) {
      err.transientNetwork = true;
      evictCachedUploadServer(hosterName, apiKey);
    } else if (statusCode === 413) {
      err.fileRejected = true;
    } else if ([401, 403, 429].includes(statusCode)) {
      err.accountError = true;
      if (statusCode === 401 || statusCode === 403) evictCachedUploadServer(hosterName, apiKey);
    }
    throw err;
  }

  if (payload === null || typeof payload !== 'object') {
    payload = {};
  }

  if (statusCode === 524) {
    if (hosterName === 'byse.sx' && byseBaseline) {
      const polled = await _resolveByseUploadByName(apiKey, path.basename(filePath), byseBaseline, signal);
      if (signal && signal.aborted) throw createAbortError();
      if (polled) {
        if (polled.file_code) byseBaseline.add(polled.file_code);
        return polled;
      }
    } else if (hosterName === 'doodstream.com' && doodBaseline) {
      const polled = await _resolveDoodstreamUploadByName(apiKey, path.basename(filePath), doodBaseline, signal);
      if (signal && signal.aborted) throw createAbortError();
      if (polled) {
        if (polled.file_code) doodBaseline.add(polled.file_code);
        return polled;
      }
    }
  }

  if (statusCode < 200 || statusCode >= 300) {
    const baseMsg = String(payload.msg || payload.message || payload.error || '').trim();
    const fullMsg = baseMsg
      ? (baseMsg.includes(String(statusCode)) ? baseMsg : `${statusCode} ${baseMsg}`)
      : `Upload fehlgeschlagen (HTTP ${statusCode}${headers?.['content-type'] ? `, ${headers['content-type']}` : ''})`;
    const err = new Error(fullMsg);
    err.httpStatus = statusCode;
    if (statusCode === 507 || isStorageExhaustedMessage(fullMsg)) {
      err.storageFull = true;
      err.accountError = true;
    } else if (statusCode >= 500 || statusCode === 408) {
      err.transientNetwork = true;
      evictCachedUploadServer(hosterName, apiKey);
    } else if (statusCode === 413) {
      err.fileRejected = true;
    } else if ([401, 403, 429].includes(statusCode) || isAccountServerLookupError(fullMsg)) {
      err.accountError = true;
      if (statusCode === 401 || statusCode === 403) evictCachedUploadServer(hosterName, apiKey);
    }
    throw err;
  }

  const payloadStatus = Number(payload.status) || 0;
  if (payloadStatus >= 400) {
    const baseMsg = String(payload.msg || payload.message || payload.error || '').trim() || JSON.stringify(payload);
    const fullMsg = baseMsg.includes(String(payloadStatus)) ? baseMsg : `${payloadStatus} ${baseMsg}`;
    if (payloadStatus === 507 || isStorageExhaustedMessage(fullMsg)) {
      const err = new Error(fullMsg);
      err.httpStatus = payloadStatus;
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    if (payloadStatus >= 500 || payloadStatus === 408) {
      evictCachedUploadServer(hosterName, apiKey);
      const err = new Error(fullMsg);
      err.httpStatus = payloadStatus;
      err.transientNetwork = true;
      throw err;
    }
    if (payloadStatus === 413) {
      const err = new Error(fullMsg);
      err.httpStatus = payloadStatus;
      err.fileRejected = true;
      throw err;
    }
    if ([401, 403, 429].includes(payloadStatus) || isAccountServerLookupError(fullMsg)) {
      if (payloadStatus === 401 || payloadStatus === 403) evictCachedUploadServer(hosterName, apiKey);
      const err = new Error(fullMsg);
      err.httpStatus = payloadStatus;
      err.accountError = true;
      throw err;
    }
    const err = new Error(fullMsg);
    err.httpStatus = payloadStatus;
    if (payloadStatus === 422) {
      err.fileRejected = true;
    }
    throw err;
  }

  let result = null;
  let parseErr = null;
  try {
    result = config.parseResult(payload);
  } catch (err) {
    if (err && typeof err === 'object' && !err.diagnostic) {
      try {
        err.diagnostic = {
          hoster: hosterName,
          http: statusCode,
          contentType: (headers && headers['content-type']) || null,
          payloadSnippet: JSON.stringify(payload).slice(0, 1000),
          uploadUrl: sanitizeUrlForLog(targetUrl, apiKey)
        };
      } catch {}
    }
    parseErr = err;
  }
  if (result && (result.file_code || result.download_url || result.embed_url)) {
    if (result.file_code) {
      if (byseBaseline instanceof Set) byseBaseline.add(result.file_code);
      if (doodBaseline instanceof Set) doodBaseline.add(result.file_code);
    }
    return result;
  }

  const payloadMsg = String(payload.msg || payload.message || payload.error || '').trim();
  if (!parseErr && payloadMsg && isAccountServerLookupError(payloadMsg)) {
    const err = new Error(payloadMsg);
    err.accountError = true;
    if (isStorageExhaustedMessage(payloadMsg)) {
      err.storageFull = true;
    }
    throw err;
  }

  const suspectBypass = parseErr
    && parseErr.suspectReject === true
    && !(opts && opts.probeIsVideoLike === false);
  const explicitlyRejected = parseErr
    && (parseErr.fileRejected === true || parseErr.accountError === true)
    && !suspectBypass;

  if (hosterName === 'byse.sx' && byseBaseline && !explicitlyRejected) {
    const fileName = path.basename(filePath);
    const polled = await _resolveByseUploadByName(apiKey, fileName, byseBaseline, signal);
    if (signal && signal.aborted) throw createAbortError();
    if (polled) {
      if (polled.file_code) byseBaseline.add(polled.file_code);
      return polled;
    }
  }

  if (hosterName === 'doodstream.com' && doodBaseline && !explicitlyRejected) {
    const fileName = path.basename(filePath);
    const polled = await _resolveDoodstreamUploadByName(apiKey, fileName, doodBaseline, signal);
    if (signal && signal.aborted) throw createAbortError();
    if (polled) {
      if (polled.file_code) doodBaseline.add(polled.file_code);
      return polled;
    }
  }

  if (parseErr) throw parseErr;

  if (payload.success === false) {
    throw new Error(payload.msg || payload.message || `Upload zu ${hosterName} wurde vom Server abgelehnt.`);
  }

  const msg = String(payload.msg || payload.message || '').trim();
  const isOkishNoPayload = /^(ok|success|done|accepted)$/i.test(msg);
  if (isOkishNoPayload || !msg) {
    const snippet = JSON.stringify(payload).slice(0, 400);
    const err = new Error(
      `Upload zu ${hosterName} lieferte keine file_code-Antwort (Payload: ${snippet})`
    );
    err.hosterTransient = true;
    throw err;
  }
  throw new Error(msg);
}

async function prefetchBaseline(hosterName, apiKey, signal) {
  try {
    if (hosterName === 'byse.sx') {
      const baseline = await _fetchByseFileList(apiKey, signal);
      return Array.isArray(baseline) ? new Set(baseline.map(f => f.file_code)) : null;
    }
    if (hosterName === 'doodstream.com') {
      const baseline = await _fetchDoodstreamFileList(apiKey, signal);
      return Array.isArray(baseline) ? new Set(baseline.map(f => f.file_code)) : null;
    }
  } catch {}
  return null;
}

module.exports = {
  uploadFile,
  prefetchBaseline,
  HOSTER_CONFIGS,
  __test: {
    extractUploadServerUrl,
    parseVoeResult,
    parseDoodstreamResult,
    parseByseResult,
    shouldRetryServerLookup,
    getUploadServer,
    apiGet,
    LAST_UPLOAD_SERVERS,
    LAST_UPLOAD_SERVER_TTL_MS,
    SERVER_LOOKUP_RETRY,
    BYSE_POLL,
    BYSE_V2_CONFIG,
    _fetchByseFileList,
    _resolveByseUploadByName,
    DOODSTREAM_POLL,
    UPLOAD_AGENT_OPTIONS,
    ATTACHMENT_VOID_PATCHES_CACHE,
    ATTACHMENT_VOID_PATCHES_MAX_ENTRIES,
    getCachedAttachmentVoidPatches,
    clearAttachmentVoidPatchesCache
  }
};
