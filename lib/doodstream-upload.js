const fs = require('fs');
const { statUploadFile, readUploadFile } = require('./upload-file-io');
const { isStorageExhaustedMessage } = require('./account-rotation');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('./http-error-utils');
const path = require('path');
const crypto = require('crypto');
const { request, Agent } = require('undici');
const { maybeRotateLogFileAsync } = require('./log-rotation');

const BASE_URL = 'https://doodstream.com';
const BASE_ORIGIN = new URL(BASE_URL).origin;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UPLOAD_TIMEOUT = 1800000;
const UPLOAD_STALL_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const API_KEY_VALIDATION_CONCURRENCY = 3;
const VALID_FILE_CODE_RE = /^[a-zA-Z0-9]{8,24}$/;
const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mpg|mpeg|3gp|ogv)$/i;
const FILE_REJECTED_STATUS_RE = /file too (?:large|big|small)|too (?:large|big|small)|max(?:imum)? ?file ?size|file ?size|size limit|payload too large|entity too large|invalid (?:file|format|video|codec|container|extension|media)|not (?:a )?video|wrong (?:file )?format|unsupported|corrupt|duplicate|empty file|zero (?:file )?size|file type not allowed|datei zu (?:groß|gross|klein)/i;

const _DOODSTREAM_LOG_MAX_BYTES = 10 * 1024 * 1024;
const _DOODSTREAM_LOG_MAX_BACKUPS = 1;

const DOODSTREAM_AGENT_OPTIONS = {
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
const doodstreamAgent = new Agent(DOODSTREAM_AGENT_OPTIONS);

function _doodstreamLogPath() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'doodstream-debug.log');
    }
  } catch {}
  return path.join(__dirname, '..', 'doodstream-debug.log');
}

let _debugVerbose = false;
let _debugWrite = Promise.resolve();
function setDebugVerbose(v) { _debugVerbose = !!v; }

function _debugLog(msg, force = false) {
  if (!_debugVerbose && !force) return;
  try {
    const logPath = _doodstreamLogPath();
    const ts = new Date().toISOString();
    _debugWrite = _debugWrite.then(async () => {
      await maybeRotateLogFileAsync(logPath, _DOODSTREAM_LOG_MAX_BYTES, _DOODSTREAM_LOG_MAX_BACKUPS);
      await fs.promises.appendFile(logPath, `[${ts}] ${msg}\n`);
    }).catch(() => {});
  } catch {}
}

function abortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('Aborted');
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
    /just a moment(?:\.\.\.|…)/i.test(text)
    || /<title>\s*just a moment\b/i.test(text)
    || /attention required!\s*\|\s*cloudflare/i.test(text)
    || /challenge-platform/i.test(text)
    || /cf-browser-verification|__cf_chl/i.test(text)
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

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateUploadServerUrl(raw) {
  if (typeof raw !== 'string') return null;
  if (hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname;
  if (!host || (!host.includes('.') && !host.startsWith('['))) return null;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
  return parsed.href;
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

function sanitizeFieldName(name) {
  return sanitizeHeaderValue(name).replace(/"/g, '').trim();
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

function sanitizeUrlForLog(rawUrl) {
  if (!rawUrl) return '?';
  try {
    const parsed = new URL(String(rawUrl), BASE_URL);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(rawUrl).split('?')[0];
  }
}

function scrubCredentialsFromText(value) {
  return String(value || '')
    .replace(/([?&](?:password|login|loginotp|sess_id|key|token)=)[^&\s]+/gi, '$1[redacted]');
}

function stripHtmlSnippet(text, maxLen = 200) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function isOriginSameAsBase(url) {
  try {
    return new URL(url).origin === BASE_ORIGIN;
  } catch {
    return false;
  }
}

async function readBodyText(body, headers, statusCode, maxBytes = MAX_ERROR_BODY_BYTES) {
  const rawType = headers ? (typeof headers.get === 'function' ? headers.get('content-type') : headers['content-type']) : '';
  const contentType = Array.isArray(rawType) ? rawType[0] : String(rawType || '');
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

async function readFetchResponseText(res, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (!res) return '';
  try {
    if (res.status >= 200 && res.status < 300) {
      const ctype = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
      if (/json/i.test(ctype) || !res.body || typeof res.body.getReader !== 'function') {
        return await res.text();
      }
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const text = await res.text();
      return text.slice(0, maxBytes);
    }
    const reader = res.body.getReader();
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
      if (truncated) {
        await reader.cancel().catch(() => {});
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      const timeoutErr = new Error('Doodstream Antwort Zeitüberschreitung', { cause: err });
      timeoutErr.name = 'TimeoutError';
      timeoutErr.transientNetwork = true;
      throw timeoutErr;
    }
    throw err;
  }
}

class DoodstreamUploader {
  constructor(session) {
    this.cookies = new Map();
    this.sessId = '';
    this.apiKey = '';
    if (session && typeof session === 'object') {
      if (session.cookies instanceof Map || Array.isArray(session.cookies)) {
        this.cookies = new Map(session.cookies);
      }
      if (typeof session.sessId === 'string') this.sessId = session.sessId;
      if (typeof session.apiKey === 'string') this.apiKey = session.apiKey;
    }
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  cloneSession() {
    return new DoodstreamUploader({
      cookies: new Map(this.cookies),
      sessId: this.sessId,
      apiKey: this.apiKey
    });
  }

  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortError(signal));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError(signal));
      };
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  _isTransientLoginError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
    if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err)) {
      return true;
    }
    const seen = new Set();
    for (let cur = err; cur && !seen.has(cur) && seen.size < 6; cur = cur.cause) {
      seen.add(cur);
      if (cur.name === 'AbortError' || cur.code === 'ABORT_ERR') return false;
      if (cur.name === 'TimeoutError') return true;
      const code = String(cur.code || '');
      if (
        code === 'ECONNRESET'
        || code === 'ETIMEDOUT'
        || code === 'ECONNREFUSED'
        || code === 'EPIPE'
        || code === 'EAI_AGAIN'
        || code === 'ENOTFOUND'
        || code === 'EHOSTUNREACH'
        || code === 'ENETUNREACH'
        || code === 'UND_ERR_SOCKET'
        || code === 'UND_ERR_CONNECT_TIMEOUT'
        || code === 'UND_ERR_HEADERS_TIMEOUT'
        || code === 'UND_ERR_BODY_TIMEOUT'
        || code === 'UND_ERR_HEADERS_OVERFLOW'
        || code === 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH'
        || code === 'ERR_STREAM_PREMATURE_CLOSE'
      ) {
        return true;
      }
      const msg = String(cur.message || '');
      if (/fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket hang up|other side closed|network|timeout|premature close|response does not match|content-length header/i.test(msg)) {
        return true;
      }
    }
    return false;
  }

  _isAuthenticatedPage(html) {
    return /href=["']\/settings["']/i.test(html)
      && /href=["']\/videos["']/i.test(html)
      && /href=["'][^"']*(?:op=logout|\/logout)["']/i.test(html)
      && !/<input\b[^>]*\bname=["'](?:login|password|loginotp)["']/i.test(html);
  }

  _parseCookiesFromHeaders(headers) {
    let setCookies;
    if (typeof headers.getSetCookie === 'function') {
      setCookies = headers.getSetCookie();
    } else if (headers['set-cookie']) {
      setCookies = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']];
    } else {
      return;
    }
    for (const raw of setCookies) {
      const parts = String(raw).split(';');
      const pair = parts[0] || '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.substring(0, eq).trim();
      const value = pair.substring(eq + 1).trim();
      let expired = !value || value.toLowerCase() === 'deleted';
      for (let i = 1; i < parts.length && !expired; i++) {
        const attr = parts[i].trim();
        const attrEq = attr.indexOf('=');
        if (attrEq <= 0) continue;
        const attrName = attr.substring(0, attrEq).trim().toLowerCase();
        const attrVal = attr.substring(attrEq + 1).trim();
        if (attrName === 'max-age') {
          const secs = Number(attrVal);
          if (Number.isFinite(secs) && secs <= 0) expired = true;
        } else if (attrName === 'expires') {
          const ts = Date.parse(attrVal);
          if (Number.isFinite(ts) && ts <= Date.now()) expired = true;
        }
      }
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async _fetch(url, opts = {}, _redirectCount = 0) {
    if (opts.allowedOrigin && new URL(url).origin !== opts.allowedOrigin) {
      throw new Error('Doodstream Login: Unerwartetes Weiterleitungsziel');
    }
    const MAX_REDIRECTS = 10;
    const sameOrigin = isOriginSameAsBase(url);
    const headers = {
      'User-Agent': USER_AGENT,
      ...(opts.headers || {})
    };
    if (sameOrigin && this.cookies.size > 0) {
      headers['Cookie'] = this._cookieHeader();
    } else if (!sameOrigin) {
      delete headers['Cookie'];
      delete headers['cookie'];
    }

    const method = String(opts.method || 'GET').toUpperCase();
    let res;
    for (let attempt = 1; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
      try {
        res = await fetch(url, { ...opts, headers, redirect: 'manual', signal });
        if (method === 'GET' && [502, 503, 504].includes(res.status) && attempt < 3) {
          try { await readFetchResponseText(res, 64 * 1024); } catch {}
          _debugLog(`_fetch transient HTTP ${res.status} (${attempt}/3) ${sanitizeUrlForLog(url)}: retry`);
          await this._sleep(400 * attempt, opts.signal);
          continue;
        }
        break;
      } catch (err) {
        if (opts.signal && opts.signal.aborted) throw err;
        if (attempt >= 3) {
          if (timeoutSignal.aborted || (err && err.name === 'TimeoutError')) {
            const timeoutErr = new Error('Doodstream Anfrage Zeitüberschreitung', { cause: err });
            timeoutErr.name = 'TimeoutError';
            timeoutErr.transientNetwork = true;
            throw timeoutErr;
          }
          if (this._isTransientLoginError(err) && err && typeof err === 'object') {
            err.transientNetwork = true;
          }
          throw err;
        }
        _debugLog(`_fetch transient (${attempt}/3) ${sanitizeUrlForLog(url)}: retry`);
        await this._sleep(400 * attempt, opts.signal);
      }
    }

    if (sameOrigin) {
      this._parseCookiesFromHeaders(res.headers);
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      try { await readFetchResponseText(res, 64 * 1024); } catch {}
      if (_redirectCount >= MAX_REDIRECTS) throw new Error('Zu viele Redirects');
      const location = res.headers.get('location');
      if (location) {
        if (hasControlChars(location)) throw new Error('Doodstream: Ungültige Weiterleitungs-URL');
        const nextUrl = new URL(location, url).href;
        const nextHeaders = { ...(opts.headers || {}) };
        delete nextHeaders['Content-Type'];
        delete nextHeaders['content-type'];
        return this._fetch(nextUrl, { ...opts, headers: nextHeaders, method: 'GET', body: undefined }, _redirectCount + 1);
      }
    }

    return res;
  }

  async login(username, password, otp, signal) {
    if (!otp || this.cookies.size === 0) {
      const homeRes = await this._fetch(BASE_URL, signal ? { signal } : {});
      const homeHtml = await readFetchResponseText(homeRes, 64 * 1024);
      if (isCloudflareChallenge(homeRes.status, homeRes.headers, homeHtml)) {
        const err = new Error(`Doodstream Login: Cloudflare-Schutzseite (HTTP ${homeRes.status})`);
        err.httpStatus = homeRes.status;
        err.transientNetwork = true;
        throw err;
      }
    }

    const loginData = new URLSearchParams({
      login: username,
      password: password,
      loginotp: otp || ''
    });

    const headers = {
      'Referer': BASE_URL + '/',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': USER_AGENT
    };
    if (this.cookies.size > 0) {
      headers['Cookie'] = this._cookieHeader();
    }

    const loginUrl = `${BASE_URL}/?op=login_ajax&${loginData.toString()}`;
    const maxAttempts = otp ? 1 : 3;
    let res;
    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        res = await fetch(loginUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: reqSignal
        });
        if (res.status >= 500 && res.status < 600 && attempt < maxAttempts) {
          try { await readFetchResponseText(res, 64 * 1024); } catch {}
          _debugLog(`login transient HTTP ${res.status} (${attempt}/${maxAttempts}): retry`);
          await this._sleep(400 * attempt, signal);
          continue;
        }
        break;
      } catch (err) {
        if (signal && signal.aborted) throw err;
        const isTransient = this._isTransientLoginError(err);
        if (!isTransient || attempt >= maxAttempts) {
          const safeMsg = scrubCredentialsFromText(err && err.message ? err.message : String(err));
          const safeErr = new Error(safeMsg);
          if (err && err.name) safeErr.name = err.name;
          if (err && err.code) safeErr.code = err.code;
          if (isTransient) safeErr.transientNetwork = true;
          throw safeErr;
        }
        _debugLog(`login transient (${attempt}/${maxAttempts}): retry`);
        await this._sleep(400 * attempt, signal);
      }
    }

    this._parseCookiesFromHeaders(res.headers);
    let loginRedirect = '';

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      try { await readFetchResponseText(res, 64 * 1024); } catch {}
      loginRedirect = res.headers.get('location') || '';
    } else {
      const body = await readFetchResponseText(res);
      let json;
      try { json = JSON.parse(body); } catch { json = null; }

      if (!json && isCloudflareChallenge(res.status, res.headers, body)) {
        const err = new Error(`Doodstream Login: Cloudflare-Schutzseite (HTTP ${res.status})`);
        err.httpStatus = res.status;
        err.transientNetwork = true;
        throw err;
      }

      if (json && ['success', 'redirect'].includes(json.status)) {
        if (json.status === 'redirect') loginRedirect = json.message || '';
      } else if (json && json.status === 'otp_sent') {
        const err = new Error(`Doodstream Login: ${json.message || 'OTP erforderlich'}`);
        err.otpRequired = true;
        throw err;
      } else if (json && json.status === 'fail') {
        if (!otp && json.message && /otp|verification code/i.test(json.message)) {
          const err = new Error(`Doodstream Login: ${json.message}`);
          err.otpRequired = true;
          throw err;
        }
        throw new Error(`Doodstream Login: ${json.message || 'Login fehlgeschlagen'}`);
      } else if (json && json.message && /otp|verification code/i.test(json.message)) {
        const err = new Error(`Doodstream Login: ${json.message}`);
        if (!otp) err.otpRequired = true;
        throw err;
      } else if (res.status === 200 && this._isAuthenticatedPage(body)) {
        this.sessId = this._findSessId(body);
        return;
      } else {
        const msg = (json && json.message) || (res.status >= 500 ? `HTTP ${res.status}` : 'Login fehlgeschlagen');
        const err = new Error(`Doodstream Login: ${msg}`);
        err.httpStatus = res.status;
        if (res.status === 507 || isStorageExhaustedMessage(msg)) {
          err.storageFull = true;
          err.accountError = true;
        } else if (res.status >= 500 || res.status === 408) {
          err.transientNetwork = true;
        } else if (res.status === 401 || res.status === 403 || res.status === 429) {
          err.accountError = true;
        }
        throw err;
      }
    }

    if (loginRedirect) {
      if (hasControlChars(loginRedirect)) {
        throw new Error('Doodstream Login: Unerwartetes Weiterleitungsziel');
      }
      const target = new URL(loginRedirect, BASE_URL);
      if (target.origin !== BASE_ORIGIN || target.username || target.password) {
        throw new Error('Doodstream Login: Unerwartetes Weiterleitungsziel');
      }
      const landing = await this._fetch(target.href, signal ? { allowedOrigin: BASE_ORIGIN, signal } : { allowedOrigin: BASE_ORIGIN });
      const landingHtml = await readFetchResponseText(landing);
      this._diagnoseSessionPage('landing', landing, landingHtml);
      if (isCloudflareChallenge(landing.status, landing.headers, landingHtml)) {
        const err = new Error(`Doodstream Login: Cloudflare-Schutzseite (HTTP ${landing.status})`);
        err.httpStatus = landing.status;
        err.transientNetwork = true;
        throw err;
      }
      const sessId = this._findSessId(landingHtml);
      if (landing.status === 200 && (sessId || this._isAuthenticatedPage(landingHtml))) {
        this.sessId = sessId;
        return;
      }
    }

    await this._extractSessId(signal);
  }

  async _extractSessId(signal) {
    const res = await this._fetch(BASE_URL + '/?op=upload', signal ? { signal } : {});
    const html = await readFetchResponseText(res);
    this._diagnoseSessionPage('upload', res, html);
    if (isCloudflareChallenge(res.status, res.headers, html)) {
      const error = new Error(`Doodstream: Cloudflare-Schutzseite (HTTP ${res.status})`);
      error.httpStatus = res.status;
      error.transientNetwork = true;
      throw error;
    }
    const sessId = this._findSessId(html);
    if (res.status === 200 && sessId) {
      this.sessId = sessId;
      return;
    }
    this.sessId = '';
    const guest = /utype\s*:\s*['"]anon['"]/.test(html);
    _debugLog(`session-missing HTTP=${res.status} guest=${guest} cookies=${this.cookies.size}`, true);
    if (res.status !== 200) {
      const error = new Error(`DoodStream: Upload-Seite antwortete mit HTTP ${res.status}`);
      error.httpStatus = res.status;
      if (res.status === 507 || isStorageExhaustedMessage(html)) {
        error.storageFull = true;
        error.accountError = true;
      } else if (res.status >= 500 || res.status === 408) {
        error.transientNetwork = true;
      } else {
        error.accountError = true;
      }
      throw error;
    }
    throw new Error('Doodstream: sess_id nicht gefunden nach Login');
  }

  _findSessId(html) {
    if (!html) return '';
    const fields = this._extractHiddenFields(html);
    if (fields.sess_id) return String(fields.sess_id).trim();
    const decoded = String(html)
      .replace(/&quot;|&#34;|&#x22;/gi, '"')
      .replace(/&#39;|&#x27;|&apos;/gi, "'")
      .replace(/&amp;/gi, '&');
    const match = decoded.match(/(?:["'])?\bsess_id\b(?:["'])?\s*[:=]\s*(["'])([^"']+)\1/i);
    return match ? match[2].trim() : '';
  }

  _diagnoseSessionPage(stage, response, html) {
    if (!_debugVerbose) return;
    const routes = new Set();
    for (const match of html.matchAll(/\bhref=["']([^"']+)["']/gi)) {
      try {
        const url = new URL(match[1].replace(/&amp;/g, '&'), BASE_URL);
        if (url.origin !== BASE_ORIGIN) continue;
        const op = url.searchParams.get('op') || '';
        if (/^[a-z_]+$/i.test(op)) routes.add(`op=${op}`);
        if (/^\/[a-z_/-]*$/i.test(url.pathname)) routes.add(url.pathname);
      } catch {}
    }
    const fields = [...html.matchAll(/<(?:input|textarea)\b[^>]*\bname=["']([a-z_]+)["']/gi)].map(match => match[1]);
    const components = [...html.matchAll(/<([a-z]+-[a-z-]+)\b/g)].map(match => match[1]);
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)]
      .map(match => match[1].split('?')[0].split('/').pop())
      .filter(name => /^[a-z_.-]+\.js$/i.test(name));
    _debugLog(`session-page ${JSON.stringify({
      stage, status: response.status, bytes: html.length,
      challenge: /cf-chl-|challenge-platform|Just a moment|Checking your browser/i.test(html),
      sessionField: /sess_id/.test(html),
      cookies: [...this.cookies.keys()],
      routes: [...routes].slice(0, 60), fields: [...new Set(fields)],
      components: [...new Set(components)], scripts: [...new Set(scripts)]
    })}`);
  }

  async _getUploadServer(signal) {
    const res = await this._fetch(BASE_URL + '/?op=upload_get_srv', {
      signal,
      headers: {
        'Referer': BASE_URL + '/?op=upload',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });
    const text = await readFetchResponseText(res);
    const ctype = (res.headers && res.headers.get) ? (res.headers.get('content-type') || '') : '';
    _debugLog(`upload_get_srv: status=${res.status} ctype=${ctype} body(800)=${(text || '').slice(0, 800)}`);
    let json;
    try { json = JSON.parse(text); } catch { json = null; }

    if (res.status === 507 || isStorageExhaustedMessage(text)) {
      const error = new Error(`Doodstream Upload: Upload-Server-Abfrage HTTP ${res.status}`);
      error.httpStatus = res.status;
      error.storageFull = true;
      error.accountError = true;
      throw error;
    }
    if (!json && isCloudflareChallenge(res.status, res.headers, text)) {
      const error = new Error(`Doodstream Upload: Cloudflare-Schutzseite (HTTP ${res.status})`);
      error.httpStatus = res.status;
      error.transientNetwork = true;
      throw error;
    }

    if (json && (json.status === 'fail' || json.success === false)) {
      const msg = json.message || json.msg || 'No servers available for uploads';
      const error = new Error(`Doodstream Upload: ${msg}`);
      error.httpStatus = res.status;
      if (res.status === 507 || isStorageExhaustedMessage(msg)) {
        error.storageFull = true;
        error.accountError = true;
      } else if (/no servers|unavailable|temporar/i.test(msg)) {
        error.hosterTransient = true;
      }
      throw error;
    }

    if (!json && /temporarily unavailable|no servers available/i.test(text || '')) {
      const snippet = stripHtmlSnippet(text, 240);
      const error = new Error(`Doodstream Upload: ${snippet || 'Upload server temporarily unavailable'}`);
      error.hosterTransient = true;
      throw error;
    }

    if (res.status >= 500 || res.status === 408) {
      const error = new Error(`Doodstream Upload: Upload-Server-Abfrage HTTP ${res.status}`);
      error.httpStatus = res.status;
      error.transientNetwork = true;
      throw error;
    }
    if (res.status === 401 || res.status === 429) {
      const error = new Error(`Doodstream Upload: Upload-Server-Abfrage HTTP ${res.status}`);
      error.httpStatus = res.status;
      error.accountError = true;
      throw error;
    }

    if (json && typeof json.result === 'string' && json.result) {
      if (hasControlChars(json.result)) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
      const validatedResult = validateUploadServerUrl(json.result);
      if (validatedResult) return validatedResult;
      if (/^https?:\/\//i.test(json.result.trim())) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
    }
    if (json && json.server && typeof json.server.srv_url === 'string' && json.server.disk_id !== undefined) {
      if (hasControlChars(json.server.srv_url)) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
      const validatedSrv = validateUploadServerUrl(json.server.srv_url);
      if (validatedSrv) {
        const server = validatedSrv.replace(/\/+$/, '');
        const diskId = encodeURIComponent(String(json.server.disk_id));
        const composed = validateUploadServerUrl(`${server}/upload/${diskId}?t=${Date.now()}`);
        if (composed) return composed;
      }
      if (/^https?:\/\//i.test(json.server.srv_url.trim())) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
    }

    const pageRes = await this._fetch(BASE_URL + '/?op=upload', signal ? { signal } : {});
    const html = await readFetchResponseText(pageRes);
    if (pageRes.status === 507 || isStorageExhaustedMessage(html)) {
      const error = new Error(`Doodstream Upload: Upload-Seite HTTP ${pageRes.status}`);
      error.httpStatus = pageRes.status;
      error.storageFull = true;
      error.accountError = true;
      throw error;
    }
    if (isCloudflareChallenge(pageRes.status, pageRes.headers, html)) {
      const error = new Error(`Doodstream Upload: Cloudflare-Schutzseite (HTTP ${pageRes.status})`);
      error.httpStatus = pageRes.status;
      error.transientNetwork = true;
      throw error;
    }
    if (pageRes.status >= 500 || pageRes.status === 408) {
      const error = new Error(`Doodstream Upload: Upload-Seite HTTP ${pageRes.status}`);
      error.httpStatus = pageRes.status;
      error.transientNetwork = true;
      throw error;
    }
    if (pageRes.status === 401 || pageRes.status === 403 || pageRes.status === 429) {
      const error = new Error(`Doodstream Upload: Upload-Seite HTTP ${pageRes.status}`);
      error.httpStatus = pageRes.status;
      error.accountError = true;
      throw error;
    }

    const actionMatch = html.match(/action=["'](https?:\/\/[^"']+\/upload\/[^"']*)["']/i);
    if (actionMatch) {
      const rawUrl = actionMatch[1].replace(/&amp;/g, '&');
      const validatedUrl = validateUploadServerUrl(rawUrl);
      if (!validatedUrl) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
      const freshSess = this._findSessId(html);
      if (freshSess) {
        this.sessId = freshSess;
      } else {
        _debugLog('upload_server: form action found but no sess_id on page; keeping existing sessId');
      }
      this._uploadFormFields = this._parseUploadFormFields(html);
      _debugLog(`upload_server: using form action node=${sanitizeUrlForLog(validatedUrl)} fields=${Object.keys(this._uploadFormFields).join(',')}`);
      return validatedUrl;
    }

    const srvMatch = html.match(/srv_url['":\s]+['"]?(https?:\/\/[^'">\s]+)['"]?/i);
    if (srvMatch) {
      const validatedSrv = validateUploadServerUrl(srvMatch[1]);
      if (!validatedSrv) {
        throw new Error('Doodstream: Ungültige Upload-Server-Adresse');
      }
      return validatedSrv;
    }

    const urlHints = (html.match(/https?:\/\/[^'">\s]+/g) || []).slice(0, 4).map(sanitizeUrlForLog).join(' , ');
    _debugLog(`upload_server: NO SERVER. upload-page html(2000)=${(html || '').slice(0, 2000)}`);
    throw new Error(
      `Doodstream: konnte Upload-Server nicht ermitteln (Endpoint geändert?). ` +
      `op=upload_get_srv HTTP ${res.status} ctype=${ctype} body=${stripHtmlSnippet(text, 300)} ` +
      `| upload-page URL-Treffer: ${urlHints || 'keine'}`
    );
  }

  _parseUploadFormFields(html) {
    const fields = {};
    if (!html) return fields;
    const formMatch = html.match(/<form[^>]*\baction=["'][^"']*\/upload\/[^"']*["'][\s\S]*?<\/form>/i);
    const scope = formMatch ? formMatch[0] : html;
    const re = /<(?:input|button)\b([^>]*)>/gi;
    let m;
    while ((m = re.exec(scope)) !== null) {
      const attrs = m[1];
      const typeM = attrs.match(/\btype=["']([^"']*)["']/i);
      if (typeM && typeM[1].toLowerCase() === 'file') continue;
      const nameM = attrs.match(/\bname=["']([^"']+)["']/i);
      if (!nameM) continue;
      const valM = attrs.match(/\bvalue=["']([^"']*)["']/i);
      fields[nameM[1]] = valM ? valM[1] : '';
    }
    return fields;
  }

  async upload(filePath, progressCb, signal, throttle) {
    const fileName = path.basename(filePath);
    const fileSize = (await statUploadFile(filePath, signal)).size;

    const uploadUrl = await this._getUploadServer(signal);
    if (!this.sessId) await this._extractSessId(signal);
    this._lastUploadUrl = sanitizeUrlForLog(uploadUrl);

    const boundary = `----WebKitFormBoundary${crypto.randomBytes(16).toString('hex')}`;

    const formFields = { utype: 'reg', ...(this._uploadFormFields || {}) };
    formFields.sess_id = this.sessId;
    let preamble = '';
    for (const [name, value] of Object.entries(formFields)) {
      const safeName = sanitizeFieldName(name);
      if (!safeName) continue;
      preamble += `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${String(value ?? '')}\r\n`;
    }
    preamble += `--${boundary}\r\nContent-Disposition: form-data; name="file"; ${formatMultipartFilenameParams(fileName)}\r\nContent-Type: application/octet-stream\r\n\r\n`;

    const epilogue = `\r\n--${boundary}--\r\n`;
    const preambleBuf = Buffer.from(preamble, 'utf-8');
    const epilogueBuf = Buffer.from(epilogue, 'utf-8');
    const totalSize = preambleBuf.length + fileSize + epilogueBuf.length;

    let bytesRead = 0;
    const reqAbort = new AbortController();
    const uploadSignal = signal ? AbortSignal.any([signal, reqAbort.signal]) : reqAbort.signal;
    let stallTimer = null;
    let stalled = false;
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stalled = true;
        const err = new Error('Doodstream Upload: Zeitüberschreitung (keine Übertragungsaktivität seit 120s)');
        err.transientNetwork = true;
        err.code = 'ETIMEDOUT';
        reqAbort.abort(err);
      }, UPLOAD_STALL_TIMEOUT_MS);
      stallTimer.unref?.();
    };

    async function* generate() {
      armStallTimer();
      yield preambleBuf;
      for await (const chunk of readUploadFile(filePath, uploadSignal, { expectedSize: fileSize })) {
        uploadSignal.throwIfAborted();
        if (throttle) {
          clearStallTimer();
          await throttle.consume(chunk.length, uploadSignal);
          uploadSignal.throwIfAborted();
        }
        armStallTimer();
        bytesRead += chunk.length;
        yield chunk;
        armStallTimer();
        if (progressCb) progressCb(bytesRead, fileSize);
      }
      armStallTimer();
      yield epilogueBuf;
      armStallTimer();
    }

    const bodyIter = generate();
    let responseBody = null;
    try {
      let uploadRes;
      try {
        uploadRes = await request(uploadUrl, {
          method: 'POST',
          dispatcher: doodstreamAgent,
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(totalSize),
            'User-Agent': USER_AGENT,
            'Cookie': this._cookieHeader()
          },
          body: bodyIter,
          signal: uploadSignal,
          bodyTimeout: UPLOAD_TIMEOUT,
          headersTimeout: UPLOAD_TIMEOUT
        });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (!stalled && err && (err.code === 'FILE_CHANGED_MID_UPLOAD' || err.code === 'ENOENT')) {
          throw err;
        }
        const causeErr = stalled && reqAbort.signal.reason ? reqAbort.signal.reason : err;
        const mb = Math.round(bytesRead / 1048576);
        const node = new URL(uploadUrl).hostname;
        const error = new Error(`Doodstream Upload-POST (${mb} MB an ${node}): ${causeErr && causeErr.message ? causeErr.message : causeErr}`, { cause: causeErr });
        if (causeErr?.code) error.code = causeErr.code;
        if (stalled || this._isTransientLoginError(causeErr)) error.transientNetwork = true;
        throw error;
      }

      const statusCode = uploadRes.statusCode;
      responseBody = uploadRes.body;
      _debugLog(`Upload response status: ${statusCode}`);

      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        const location = uploadRes.headers['location'];
        try { await readBodyText(responseBody, uploadRes.headers, statusCode, 64 * 1024); } catch {}
        responseBody = null;
        clearStallTimer();
        _debugLog(`Upload redirect to: ${sanitizeUrlForLog(location)}`);
        if (!location || hasControlChars(String(location))) {
          const err = new Error(`Doodstream Upload HTTP ${statusCode}: Weiterleitung ohne Ziel-URL`);
          err.httpStatus = statusCode;
          err.transientNetwork = true;
          throw err;
        }
        const resolvedLocation = new URL(location, uploadUrl).href;
        return await this._handleUploadResult(resolvedLocation, signal, fileName);
      }

      let resText;
      try {
        resText = await readBodyText(responseBody, uploadRes.headers, statusCode);
      } catch (bodyErr) {
        if (!(signal && signal.aborted) && this._isTransientLoginError(bodyErr) && bodyErr && typeof bodyErr === 'object') {
          bodyErr.transientNetwork = true;
        }
        throw bodyErr;
      }
      responseBody = null;
      clearStallTimer();
      _debugLog(`Upload response body (first 500): ${resText.slice(0, 500)}`);

      if (statusCode >= 400) {
        let payload;
        try { payload = JSON.parse(resText); } catch {}
        const cfChallenge = !payload && isCloudflareChallenge(statusCode, uploadRes.headers, resText);
        const msg = (payload && (payload.msg || payload.message || payload.error))
          || stripHtmlSnippet(resText, 200)
          || `HTTP ${statusCode}`;
        const err = new Error(
          cfChallenge
            ? `Doodstream Upload: Cloudflare-Schutzseite (HTTP ${statusCode})`
            : `Doodstream Upload HTTP ${statusCode}: ${msg}`
        );
        err.httpStatus = statusCode;
        if (statusCode === 507 || isStorageExhaustedMessage(msg) || isStorageExhaustedMessage(resText)) {
          err.storageFull = true;
          err.accountError = true;
        } else if (cfChallenge) {
          err.transientNetwork = true;
        } else if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
          err.accountError = true;
        } else if (statusCode === 413 || statusCode === 422) {
          err.fileRejected = true;
        } else if (statusCode >= 500 || statusCode === 408) {
          err.transientNetwork = true;
        }
        throw err;
      }

      let okJson = null;
      try { okJson = JSON.parse(resText); } catch {}
      if (!okJson && isCloudflareChallenge(statusCode, uploadRes.headers, resText)) {
        const err = new Error(`Doodstream Upload: Cloudflare-Schutzseite (HTTP ${statusCode})`);
        err.httpStatus = statusCode;
        err.transientNetwork = true;
        throw err;
      }

      return await this._parseUploadResponse(resText, signal, uploadUrl, fileName);
    } finally {
      clearStallTimer();
      reqAbort.abort();
      if (responseBody && typeof responseBody.destroy === 'function') {
        try { responseBody.destroy(); } catch {}
      }
      if (typeof bodyIter.return === 'function') {
        await bodyIter.return().catch(() => {});
      }
    }
  }

  async _handleUploadResult(url, signal, uploadedFileName = '') {
    _debugLog(`Following upload result URL: ${sanitizeUrlForLog(url)}`);
    const res = await this._fetch(url, signal ? { signal } : {});
    const html = await readFetchResponseText(res);
    _debugLog(`Result page (first 500): ${html.slice(0, 500)}`);
    if (res.status === 507 || isStorageExhaustedMessage(html)) {
      const err = new Error(`Doodstream Upload-Ergebnis HTTP ${res.status}: ${stripHtmlSnippet(html, 200)}`);
      err.httpStatus = res.status;
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    if (isCloudflareChallenge(res.status, res.headers, html)) {
      const err = new Error(`Doodstream Upload-Ergebnis: Cloudflare-Schutzseite (HTTP ${res.status})`);
      err.httpStatus = res.status;
      err.transientNetwork = true;
      throw err;
    }
    if (res.status >= 400) {
      const err = new Error(`Doodstream Upload-Ergebnis HTTP ${res.status}: ${stripHtmlSnippet(html, 200)}`);
      err.httpStatus = res.status;
      if (res.status === 401 || res.status === 403 || res.status === 429) err.accountError = true;
      else if (res.status >= 500 || res.status === 408) err.transientNetwork = true;
      throw err;
    }
    return this._parseUploadResponse(html, signal, url, uploadedFileName);
  }

  _extractHiddenFields(html) {
    const fields = {};
    if (!html) return fields;
    let scope = html;
    const forms = html.match(/<form\b[\s\S]*?<\/form>/gi);
    if (forms && forms.length > 0) {
      const targeted = forms.find(f => /upload_result|\bname=["'](?:fn|sess_id)["']/i.test(f));
      if (targeted) scope = targeted;
    }
    const ta = /<textarea[^>]*name=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/textarea>/gi;
    let m;
    while ((m = ta.exec(scope)) !== null) fields[m[1]] = m[2].trim();
    const inputRe = /<input\b([^>]*)>/gi;
    while ((m = inputRe.exec(scope)) !== null) {
      const attrs = m[1];
      const nameM = attrs.match(/\bname=['"]([^'"]+)['"]/i);
      if (!nameM) continue;
      const typeM = attrs.match(/\btype=['"]([^'"]*)['"]/i);
      const isHidden = typeM && typeM[1].toLowerCase() === 'hidden';
      const valM = attrs.match(/\bvalue=['"]([^'"]*)['"]/i);
      if (!valM) continue;
      const name = nameM[1];
      if (isHidden || !(name in fields)) {
        if (isHidden && !(name in fields)) fields[name] = valM[1];
        else if (!(name in fields)) fields[name] = valM[1];
      }
    }
    return fields;
  }

  _isLikelyFilenameEcho(rawCode, uploadedFileName = '') {
    const code = String(rawCode || '').trim();
    if (!code) return false;
    if (VIDEO_EXT_RE.test(code)) return true;
    if (!uploadedFileName) return false;
    const lowerCode = code.toLowerCase();
    const clamped = clampUtf8Filename(uploadedFileName, 180);
    const asciiFallback = toAsciiFallbackFilename(clamped);
    const stripExt = (name) => String(name || '').replace(VIDEO_EXT_RE, '').trim();
    const nameForms = [
      uploadedFileName,
      stripExt(uploadedFileName),
      clamped,
      stripExt(clamped),
      asciiFallback,
      stripExt(asciiFallback)
    ];
    return nameForms.some((form) => form && String(form).trim().toLowerCase() === lowerCode);
  }

  _isValidFileCode(rawCode, uploadedFileName = '') {
    const code = String(rawCode || '').trim();
    if (!code) return false;
    if (!VALID_FILE_CODE_RE.test(code)) return false;
    if (this._isLikelyFilenameEcho(code, uploadedFileName)) return false;
    return true;
  }

  _extractRedirectStatus(baseUrl) {
    if (!baseUrl) return '';
    try {
      const parsed = new URL(String(baseUrl), BASE_URL);
      return String(parsed.searchParams.get('st') || '').trim();
    } catch {
      return '';
    }
  }

  _classifyHiddenStatus(st) {
    const cleanSt = String(st || '').trim();
    const node = this._lastUploadUrl || '?';
    const err = new Error(`Doodstream lehnt Datei ab (Server-Status: ${cleanSt}). CDN=${node}`);
    if (isStorageExhaustedMessage(cleanSt)) {
      err.storageFull = true;
      err.accountError = true;
    } else if (FILE_REJECTED_STATUS_RE.test(cleanSt)) {
      err.fileRejected = true;
    } else if (
      /unauthori[sz]ed|not authorized|forbidden|wrong auth|invalid (?:session|credentials|token|login|key|api[- ]?key)|session (?:expired|invalid|abgelaufen)|not logged in|login required|rate[- ]?limit|too many requests|account (?:banned|suspended|disabled|gesperrt|deaktiviert)|upload.*disabled|banned|suspended|disabled|(?:\b(?:http|status|code|error)\s*[:/-]?\s*|\()(?:401|403|429)\b/i.test(cleanSt)
    ) {
      err.accountError = true;
    } else if (/temporar|timeout|busy|unavailable|overload/i.test(cleanSt)) {
      err.hosterTransient = true;
    } else {
      err.fileRejected = true;
    }
    return err;
  }

  async _parseUploadResponse(resText, signal, baseUrl = BASE_URL, uploadedFileName = '') {
    let payload;
    try { payload = JSON.parse(resText); } catch {}

    if (payload) {
      return this._extractFromJson(payload, uploadedFileName);
    }

    const hiddenFields = this._extractHiddenFields(resText);
    _debugLog(`Hidden fields: ${JSON.stringify(Object.keys(hiddenFields))}`);

    const rawSt = String(hiddenFields.st || this._extractRedirectStatus(baseUrl) || '').trim();
    if (rawSt && !/^(?:ok|success|done|completed|accepted)$/i.test(rawSt)) {
      const rawFn = String(hiddenFields.fn || hiddenFields.filecode || hiddenFields.file_code || '').trim();
      const fnInfo = rawFn ? `"${rawFn}"(len ${rawFn.length})` : 'fehlt/leer';
      const node = this._lastUploadUrl || '?';
      _debugLog(`Rejected by hidden status. st=${rawSt} fn=${fnInfo} node=${node} CDN-body=${(resText || '').slice(0, 400)}`);
      throw this._classifyHiddenStatus(rawSt);
    }

    const code = this._findFilecodeInHtml(resText, uploadedFileName);
    if (code) {
      _debugLog(`Found filecode in HTML: ${code}`);
      return this._buildResult(code);
    }

    const rawFnCode = String(hiddenFields.fn || hiddenFields.filecode || hiddenFields.file_code || '').trim();
    const validFnCode = this._isValidFileCode(rawFnCode, uploadedFileName) ? rawFnCode : '';
    const isFnFilenameEcho = Boolean(rawFnCode && !validFnCode && this._isLikelyFilenameEcho(rawFnCode, uploadedFileName));
    if (validFnCode) {
      _debugLog(`Filecode from hidden field 'fn': ${validFnCode}`);
    } else if (rawFnCode) {
      _debugLog(`Ignoring invalid hidden field 'fn': ${rawFnCode.slice(0, 120)}`);
    }

    if (hiddenFields.fn || hiddenFields.op === 'upload_result') {
      if (!hiddenFields.op) hiddenFields.op = 'upload_result';

      _debugLog(`Submitting upload_result to ${BASE_URL}/ with fields: ${JSON.stringify(Object.keys(hiddenFields))}`);
      const formData = new URLSearchParams(hiddenFields);
      let followText = '';
      try {
        const followRes = await this._fetch(BASE_URL + '/', {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Referer': BASE_URL + '/'
          },
          body: formData.toString()
        });
        followText = await readFetchResponseText(followRes);
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (validFnCode) {
          _debugLog(`upload_result submit failed (${err && err.message}); using fn ${validFnCode}`);
          return this._buildResult(validFnCode);
        }
        throw err;
      }
      _debugLog(`upload_result response (first 500): ${followText.slice(0, 500)}`);

      const followHidden = this._extractHiddenFields(followText);
      const followSt = String(followHidden.st || '').trim();
      if (followSt && !/^(?:ok|success|done|completed|accepted)$/i.test(followSt)) {
        throw this._classifyHiddenStatus(followSt);
      }

      const resultCode = this._findFilecodeInHtml(followText, uploadedFileName);
      if (resultCode) {
        return this._buildResult(resultCode);
      }

      const dlMatch = followText.match(/https?:\/\/[a-z0-9.-]+\/d\/([a-zA-Z0-9]{8,24})(?=["'/?#\s<]|$)/i);
      if (dlMatch && this._isValidFileCode(dlMatch[1], uploadedFileName)) {
        return this._buildResult(dlMatch[1]);
      }

      if (validFnCode) {
        return this._buildResult(validFnCode);
      }

      if (isStorageExhaustedMessage(followText)) {
        throw this._classifyHiddenStatus(stripHtmlSnippet(followText, 200) || 'Not enough disk space');
      }

      const followErrMatch = followText.match(/class=['"][^'"]*\berr(?:or)?\b[^'"]*['"][^>]*>([^<]+)/i);
      if (followErrMatch) {
        const followErrText = followErrMatch[1].trim();
        if (followErrText) {
          throw this._classifyHiddenStatus(followErrText);
        }
      }

      const fnInfo = rawFnCode ? `"${rawFnCode}"(len ${rawFnCode.length})` : 'fehlt/leer';
      const node = this._lastUploadUrl || '?';
      _debugLog(`No filecode. st=${rawSt} fn=${fnInfo} node=${node} CDN-body=${(resText || '').slice(0, 400)}`);
      if (isFnFilenameEcho) {
        const err = new Error(`Doodstream lehnt Datei ab: Server lieferte Dateinamen statt Filecode (fn=${fnInfo}, st=${rawSt || '?'}, CDN=${node})`);
        err.fileRejected = true;
        throw err;
      }
      const emptyLinkErr = new Error(`Doodstream Upload: kein Filecode - Server gab leeren Link zurück (st=${rawSt || '?'}, fn=${fnInfo}, CDN=${node}). CDN-Antwort: ${stripHtmlSnippet(resText, 200)}`);
      emptyLinkErr.hosterTransient = true;
      throw emptyLinkErr;
    }

    const formAction = resText.match(/<form[^>]*action=['"]([^'"]+)['"]/i);
    if (formAction) {
      let resolvedAction = '';
      try {
        const parsed = new URL(formAction[1], baseUrl || BASE_URL);
        if (parsed.origin === BASE_ORIGIN && !/op=(?:login|search)|\/login/i.test(parsed.href)) {
          resolvedAction = parsed.href;
        }
      } catch {}
      if (resolvedAction) {
        _debugLog(`Fallback: following form action ${sanitizeUrlForLog(resolvedAction)}`);
        const formData = new URLSearchParams(hiddenFields);
        const followRes = await this._fetch(resolvedAction, {
          method: 'POST',
          allowedOrigin: BASE_ORIGIN,
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Referer': BASE_URL + '/'
          },
          body: formData.toString()
        });
        const followText = await readFetchResponseText(followRes);
        _debugLog(`Fallback response (first 500): ${followText.slice(0, 500)}`);

        const followHidden = this._extractHiddenFields(followText);
        const followSt = String(followHidden.st || '').trim();
        if (followSt && !/^(?:ok|success|done|completed|accepted)$/i.test(followSt)) {
          throw this._classifyHiddenStatus(followSt);
        }

        const fallbackCode = this._findFilecodeInHtml(followText, uploadedFileName);
        if (fallbackCode) return this._buildResult(fallbackCode);

        if (validFnCode) return this._buildResult(validFnCode);

        if (isFnFilenameEcho) {
          const node = this._lastUploadUrl || '?';
          const err = new Error(`Doodstream lehnt Datei ab: Server lieferte Dateinamen statt Filecode (fn="${rawFnCode.slice(0, 80)}", CDN=${node})`);
          err.fileRejected = true;
          throw err;
        }

        throw new Error(`Doodstream Upload: Redirect-Antwort ungültig (${stripHtmlSnippet(followText, 150)})`);
      }
    }

    if (isFnFilenameEcho) {
      const node = this._lastUploadUrl || '?';
      const err = new Error(`Doodstream lehnt Datei ab: Server lieferte Dateinamen statt Filecode (fn="${rawFnCode.slice(0, 80)}", CDN=${node})`);
      err.fileRejected = true;
      throw err;
    }

    throw new Error(`Doodstream Upload: Keine gültige Antwort (Body: ${stripHtmlSnippet(resText, 150)})`);
  }

  _findFilecodeInHtml(html, uploadedFileName = '') {
    const m1 = html.match(/filecode['":\s]+['"]([a-zA-Z0-9]{8,24})['"]/i);
    if (m1 && this._isValidFileCode(m1[1], uploadedFileName)) return m1[1];
    const m2 = html.match(/file_code['":\s]+['"]([a-zA-Z0-9]{8,24})['"]/i);
    if (m2 && this._isValidFileCode(m2[1], uploadedFileName)) return m2[1];
    const m3 = html.match(/(?:https?:\/\/[a-z0-9.-]+|["'=])\/d\/([a-zA-Z0-9]{8,24})(?=["'/?#\s<]|$)/i);
    if (m3 && this._isValidFileCode(m3[1], uploadedFileName)) return m3[1];
    return null;
  }

  _extractFromJson(payload, uploadedFileName = '') {
    const rawStatus = payload.status;
    const st = Number(rawStatus);
    const detail = String(payload.msg || payload.message || payload.error || '').trim();
    const isExplicitFail = (Number.isFinite(st) && st >= 400)
      || payload.success === false
      || (typeof rawStatus === 'string' && /^(?:fail|error)$/i.test(rawStatus.trim()));
    if (isExplicitFail) {
      const msg = detail || (Number.isFinite(st) ? `HTTP ${st}` : String(rawStatus || 'Unbekannter Fehler'));
      const err = new Error(`Doodstream Upload: ${msg}`);
      if (Number.isFinite(st) && st >= 400) err.httpStatus = st;
      if (st === 507 || isStorageExhaustedMessage(msg)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (st === 413 || st === 422 || FILE_REJECTED_STATUS_RE.test(msg)) {
        err.fileRejected = true;
      } else if (
        st === 401 || st === 403 || st === 429
        || /unauthori[sz]ed|not authorized|forbidden|wrong auth|invalid (?:session|credentials|token|login|key|api[- ]?key)|session (?:expired|invalid|abgelaufen)|not logged in|rate[- ]?limit|too many requests|account (?:banned|suspended|disabled|gesperrt|deaktiviert)|upload.*disabled|otp/i.test(msg)
      ) {
        err.accountError = true;
      } else if ((Number.isFinite(st) && st >= 500) || st === 408) {
        err.transientNetwork = true;
      }
      throw err;
    }

    let item = null;
    const result = payload.result;
    if (Array.isArray(result) && result.length > 0) {
      item = result[0];
    } else if (typeof result === 'object' && result) {
      item = result;
    }

    if (!item) {
      throw new Error(`Doodstream Upload fehlgeschlagen: ${payload.msg || JSON.stringify(payload).slice(0, 150)}`);
    }

    const fileCode = String(item.filecode || item.file_code || '').trim();
    if (fileCode && !this._isValidFileCode(fileCode, uploadedFileName)) {
      const itemStatus = String(item.file_status || item.st || item.msg || item.message || item.error || '').trim();
      if (itemStatus && !/^(?:ok|success|done|completed|accepted|200)$/i.test(itemStatus)) {
        throw this._classifyHiddenStatus(itemStatus);
      }
      const err = new Error(`Doodstream Upload: ungültiger Filecode erhalten (${fileCode.slice(0, 80)})`);
      if (this._isLikelyFilenameEcho(fileCode, uploadedFileName)) {
        err.fileRejected = true;
      } else {
        err.hosterTransient = true;
      }
      throw err;
    }
    const downloadUrl = item.download_url || item.protected_dl || (fileCode ? `https://doodstream.com/d/${fileCode}` : null);
    const embedUrl = item.protected_embed || (fileCode ? `https://doodstream.com/e/${fileCode}` : null);
    if (!fileCode && !downloadUrl && !embedUrl) {
      const err = new Error('Doodstream Upload: kein Filecode - Server gab leeres JSON-Ergebnis zurück');
      err.hosterTransient = true;
      throw err;
    }
    return {
      download_url: downloadUrl,
      embed_url: embedUrl,
      file_code: fileCode
    };
  }

  _buildResult(fileCode) {
    return {
      download_url: `https://doodstream.com/d/${fileCode}`,
      embed_url: `https://doodstream.com/e/${fileCode}`,
      file_code: fileCode
    };
  }

  _extractApiKeyCandidates(html) {
    if (!html) return [];
    const cands = new Set();
    const patterns = [
      /value=["']([A-Za-z0-9]{20,})["']/gi,
      /<(?:textarea|code|span|pre|input)[^>]*>\s*([A-Za-z0-9]{20,})\s*</gi,
      /\b(?:api[_-]?key|apikey)\b["':\s=>]*["']?([A-Za-z0-9]{20,})/gi
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(html)) !== null) cands.add(m[1]);
    }
    return [...cands]
      .map(t => {
        const idx = html.indexOf(t);
        const ctx = html.slice(Math.max(0, idx - 160), idx).toLowerCase();
        return { t, near: /api/.test(ctx) ? 0 : 1 };
      })
      .sort((a, b) => a.near - b.near)
      .map(s => s.t);
  }

  async _validateApiKey(key, signal) {
    try {
      const timeoutSignal = AbortSignal.timeout(15000);
      const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const res = await fetch(`https://doodapi.co/api/account/info?key=${encodeURIComponent(key)}`, {
        method: 'GET', redirect: 'follow', signal: reqSignal
      });
      if (res.status === 429 || res.status >= 500 || res.status === 408) {
        try { await readFetchResponseText(res, 16 * 1024); } catch {}
        return { ok: false, transient: true, rateLimited: res.status === 429, status: res.status };
      }
      const json = await res.json().catch(() => null);
      return { ok: !!(json && Number(json.status) === 200), transient: false, rateLimited: false, status: res.status };
    } catch (err) {
      if (signal && signal.aborted) throw err;
      return { ok: false, transient: true, rateLimited: false, status: 0 };
    }
  }

  async deriveApiKey(signal) {
    if (this.apiKey) return this.apiKey;
    const candidateSet = new Set();
    let pagesLoaded = 0;
    let lastPageError = null;
    for (const page of ['/settings', '/?op=my_account', '/?op=profile']) {
      if (signal && signal.aborted) return null;
      try {
        const res = await this._fetch(BASE_URL + page, signal ? { signal } : {});
        const text = await readFetchResponseText(res);
        this._diagnoseSessionPage('settings', res, text);
        if (isCloudflareChallenge(res.status, res.headers, text) || res.status >= 500 || res.status === 429 || res.status === 408) {
          lastPageError = new Error(`Doodstream Settings HTTP ${res.status}`);
          lastPageError.transientNetwork = true;
          continue;
        }
        pagesLoaded += 1;
        const pageCandidates = this._extractApiKeyCandidates(text);
        for (const cand of pageCandidates) candidateSet.add(cand);
        if (pageCandidates.length > 0 && /api[\s_-]?key/i.test(text)) break;
      } catch (err) {
        if (signal && signal.aborted) return null;
        lastPageError = err;
      }
    }
    if (pagesLoaded === 0 && lastPageError) {
      if (lastPageError && typeof lastPageError === 'object') lastPageError.transientNetwork = true;
      throw lastPageError;
    }
    const candidates = [...candidateSet].slice(0, 15);
    let foundKey = null;
    let sawTransient = false;
    let rateLimited = false;
    let cursor = 0;
    const worker = async () => {
      while (!foundKey && !rateLimited) {
        if (signal && signal.aborted) return;
        const idx = cursor++;
        if (idx >= candidates.length) return;
        const key = candidates[idx];
        const result = await this._validateApiKey(key, signal);
        if (result.ok) {
          foundKey = key;
          return;
        }
        if (result.transient) sawTransient = true;
        if (result.rateLimited) rateLimited = true;
      }
    };
    const workers = Array.from({ length: Math.min(API_KEY_VALIDATION_CONCURRENCY, candidates.length) }, () => worker());
    await Promise.all(workers);
    if (foundKey) {
      this.apiKey = foundKey;
      _debugLog('api-key derive: account API verification succeeded');
      return foundKey;
    }
    if (sawTransient && !(signal && signal.aborted)) {
      const err = new Error(rateLimited ? 'Doodstream API-Key-Prüfung: HTTP 429 Rate-Limit' : 'Doodstream API-Key-Prüfung vorübergehend fehlgeschlagen');
      err.transientNetwork = true;
      throw err;
    }
    _debugLog(`api-key derive: ${candidates.length} candidate(s), none validated`);
    return null;
  }
}

DoodstreamUploader.AGENT_OPTIONS = DOODSTREAM_AGENT_OPTIONS;

module.exports = DoodstreamUploader;
module.exports.setDebugVerbose = setDebugVerbose;
module.exports.getDoodstreamLogPath = _doodstreamLogPath;
