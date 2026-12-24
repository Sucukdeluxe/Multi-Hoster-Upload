const { statUploadFile, readUploadFile } = require('./upload-file-io');
const { findAttachmentVoidPatches, applyPatches } = require('./matroska-attachments');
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
    apiBase: 'https://api.byse.sx',
    serverEndpoints: ['/upload/server'],
    buildUploadUrl: (url, key) => appendKeyParam(url, key),
    formFields: (key) => ({ key }),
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
  let file_code = null;
  let perFileError = null;

  if (Array.isArray(payload.files) && payload.files.length > 0) {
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

async function createUploadBody(filePath, formFields, onProgress, throttle, signal, patches = [], opts = {}) {
  const { boundary, preambleBuf, epilogueBuf, totalSize, fileSize } = await buildMultipart(
    filePath,
    formFields,
    opts && Number.isFinite(opts.fileSize) ? opts.fileSize : null
  );
  const onActivity = opts && typeof opts.onActivity === 'function' ? opts.onActivity : null;
  const onBeforeThrottle = opts && typeof opts.onBeforeThrottle === 'function' ? opts.onBeforeThrottle : null;
  const onBodyComplete = opts && typeof opts.onBodyComplete === 'function' ? opts.onBodyComplete : null;

  let bytesRead = 0;
  let bodyTransmitted = false;

  async function* generate() {
    if (onActivity) onActivity();
    try {
      yield preambleBuf;
      if (onActivity) onActivity();
      for await (const chunk of readUploadFile(filePath, signal, { expectedSize: fileSize })) {
        if (signal && signal.aborted) throw createAbortError();
        if (throttle) {
          if (onBeforeThrottle) onBeforeThrottle();
          await throttle.consume(chunk.length, signal);
          if (signal && signal.aborted) throw createAbortError();
        }
        const chunkOffset = bytesRead;
        bytesRead += chunk.length;
        if (onActivity) onActivity();
        yield patches.length ? applyPatches(chunk, chunkOffset, patches) : chunk;
        if (onActivity) onActivity();
        if (onProgress) onProgress(bytesRead, fileSize);
      }
      if (onActivity) onActivity();
      yield epilogueBuf;
      bodyTransmitted = true;
    } finally {
      if (onBodyComplete) onBodyComplete();
    }
  }

  return {
    iterable: generate(),
    boundary,
    totalSize,
    getBytesSent: () => bytesRead,
    isBodyTransmitted: () => bodyTransmitted
  };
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
  const url = `https://api.byse.sx/file/list?key=${encodeURIComponent(apiKey)}&per_page=100&sort=date&order=desc`;
  try {
    const { body, statusCode, headers } = await request(url, {
      method: 'GET',
      signal,
      dispatcher: uploadAgent,
      headers: { 'Accept': 'application/json', 'User-Agent': 'multi-hoster-uploader/1.1' },
      headersTimeout: 30_000,
      bodyTimeout: 30_000
    });
    const text = await readUndiciBodyWithTimeout(body, signal, RESPONSE_BODY_TIMEOUT_MS, 'byse.sx', statusCode, headers);
    if (statusCode < 200 || statusCode >= 300) return null;
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return null;
    const src = Array.isArray(data.files) ? data.files
      : (data.result && Array.isArray(data.result.files) ? data.result.files
        : (Array.isArray(data.result) ? data.result : null));
    if (!Array.isArray(src)) return null;
    return src.map(f => ({
      file_code: String(f?.file_code || f?.filecode || '').trim(),
      file_name: String(f?.title || f?.name || f?.file_name || '').trim()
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
      const match = newFiles.find(f => _titlesMatch(fileName, f.file_name));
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

async function uploadFile(hosterName, filePath, apiKey, onProgress, signal, throttle, opts) {
  const config = HOSTER_CONFIGS[hosterName];
  if (!config) throw new Error(`Unbekannter Hoster: ${hosterName}`);
  if (signal && signal.aborted) throw createAbortError();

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

  const { iterable, boundary, totalSize, getBytesSent, isBodyTransmitted } = await createUploadBody(
    filePath,
    formFields,
    onProgress,
    throttle,
    bodyAbort.signal,
    patches,
    {
      fileSize: fileStat.size,
      onActivity: resetStallTimer,
      onBeforeThrottle: clearStallTimer,
      onBodyComplete: clearStallTimer
    }
  );

  let iterableClosed = false;
  const closeIterable = async () => {
    if (iterableClosed) return;
    iterableClosed = true;
    bodyAbort.abort();
    if (typeof iterable.return === 'function') {
      await iterable.return().catch(() => {});
    }
  };

  let statusCode;
  let headers;
  let rawBody;
  try {
    const response = await request(targetUrl, {
      method: 'POST',
      body: iterable,
      signal: reqAbort.signal,
      dispatcher: uploadAgent,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(totalSize),
        'Accept': 'application/json, text/plain;q=0.9, */*;q=0.8',
        'User-Agent': 'multi-hoster-uploader/1.1'
      },
      headersTimeout: UPLOAD_TIMEOUT,
      bodyTimeout: UPLOAD_TIMEOUT
    });
    clearStallTimer();
    await closeIterable();
    statusCode = response.statusCode;
    headers = response.headers || {};
    rawBody = await readUndiciBodyWithTimeout(response.body, signal, RESPONSE_BODY_TIMEOUT_MS, hosterName, statusCode, headers);
  } catch (err) {
    clearStallTimer();
    reqAbort.abort();
    await closeIterable();
    evictCachedUploadServer(hosterName, apiKey);
    if (signal && signal.aborted) throw createAbortError();
    if (stalled) {
      const stallErr = new Error(`Upload zu ${hosterName} abgebrochen (keine Datenübertragung seit ${Math.round(UPLOAD_STALL_TIMEOUT_MS / 1000)}s)`);
      stallErr.transientNetwork = true;
      throw stallErr;
    }
    if (err && err.name === 'TimeoutError') {
      err.transientNetwork = true;
    }
    if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err) || isSocketClosedError(err)) {
      if (isBodyTransmitted() || getBytesSent() >= fileStat.size) {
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
  } finally {
    clearStallTimer();
    if (signal) signal.removeEventListener('abort', onParentAbort);
    await closeIterable();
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
    createUploadBody,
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
    DOODSTREAM_POLL,
    UPLOAD_AGENT_OPTIONS,
    uploadAgent,
    ATTACHMENT_VOID_PATCHES_CACHE,
    ATTACHMENT_VOID_PATCHES_MAX_ENTRIES,
    getCachedAttachmentVoidPatches,
    clearAttachmentVoidPatchesCache
  }
};
