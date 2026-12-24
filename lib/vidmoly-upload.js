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

const BASE_URL = 'https://vidmoly.me';
const BASE_ORIGIN = new URL(BASE_URL).origin;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UPLOAD_TIMEOUT = 1800000;
const UPLOAD_STALL_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const RESULT_POLL_ATTEMPTS = 10;
const RESULT_POLL_DELAY_MS = 2000;
const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mpg|mpeg|3gp|ogv)$/i;
const VALID_FILE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

const VIDMOLY_AGENT_OPTIONS = {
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
const vidmolyAgent = new Agent(VIDMOLY_AGENT_OPTIONS);

function abortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('Aborted');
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

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"')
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

function stripHtmlSnippet(text, maxLen = 200) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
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
      const timeoutErr = new Error('Vidmoly Antwort Zeitüberschreitung', { cause: err });
      timeoutErr.name = 'TimeoutError';
      timeoutErr.transientNetwork = true;
      throw timeoutErr;
    }
    throw err;
  }
}

function stripVideoExtension(value) {
  return String(value || '').trim().replace(VIDEO_EXT_RE, '');
}

function isLoginPageHtml(html, responseUrl = '') {
  if (/\/login(?:[/?#]|$)/i.test(String(responseUrl || ''))) return true;
  const text = String(html || '');
  if (!text) return false;
  return /<form\b[^>]*action=["'][^"']*\/(?:api\/auth\/)?login\b/i.test(text)
    || (/<input\b[^>]*name=["']password["']/i.test(text) && /<input\b[^>]*name=["'](?:login|username|email)["']/i.test(text));
}

function isOriginSameAsBase(url) {
  try {
    return new URL(url).origin === BASE_ORIGIN;
  } catch {
    return false;
  }
}

class VidmolyUploader {
  constructor(session) {
    this.cookies = new Map();
    this.csrfToken = '';
    this.userId = '';
    this._lastStorageQuota = null;
    this._hasInjectedSession = false;
    this._credentials = null;
    this._reloggedOnce = false;
    this._vmRelogged = false;
    if (session && typeof session === 'object') {
      if (session.cookies instanceof Map || Array.isArray(session.cookies)) {
        this.cookies = new Map(session.cookies);
      } else if (session.cookies && typeof session.cookies === 'object') {
        for (const [k, v] of Object.entries(session.cookies)) {
          if (k && v !== undefined && v !== null) this.cookies.set(k, String(v));
        }
      }
      if (typeof session.csrfToken === 'string') this.csrfToken = session.csrfToken;
      if (typeof session.userId === 'string' || typeof session.userId === 'number') {
        this.userId = String(session.userId);
      }
      if (session._lastStorageQuota && typeof session._lastStorageQuota === 'object') {
        this._lastStorageQuota = { ...session._lastStorageQuota };
      }
      if (session._credentials && typeof session._credentials === 'object') {
        this._credentials = { ...session._credentials };
      }
      if (this.hasValidSession()) {
        this._hasInjectedSession = true;
      }
    }
  }

  hasValidSession() {
    const token = this.cookies.get('vidmoly_session');
    return typeof token === 'string' && token.trim().length > 0 && token.trim().toLowerCase() !== 'deleted';
  }

  cloneSession() {
    return new VidmolyUploader({
      cookies: new Map(this.cookies),
      csrfToken: this.csrfToken,
      userId: this.userId,
      _lastStorageQuota: this._lastStorageQuota ? { ...this._lastStorageQuota } : null,
      _credentials: this._credentials ? { ...this._credentials } : null
    });
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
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

  _checkPolicyError(payload, rawText = '') {
    const combined = [
      payload && payload.message,
      payload && payload.statusMessage,
      payload && payload.error,
      payload && payload.code,
      payload && payload.msg,
      rawText
    ].filter(Boolean).join(' ');
    if (/\bDISK_FULL\b/i.test(combined)) {
      const err = new Error('Vidmoly: Speicherplatz des Accounts voll (disk full)');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    if (/\bUPLOAD_IP_BLACKLIST\b/i.test(combined)) {
      const err = new Error('Vidmoly: Upload für diese IP-Adresse gesperrt');
      err.ipBlacklisted = true;
      err.noRetry = true;
      throw err;
    }
    if (/\bUPLOAD_DISABLED\b/i.test(combined)) {
      const err = new Error('Vidmoly: Upload für diesen Account deaktiviert');
      err.accountError = true;
      throw err;
    }
  }

  async _fetch(url, opts = {}, _redirectCount = 0) {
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

    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const reqSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

    let res;
    try {
      res = await fetch(url, {
        ...opts,
        headers,
        signal: reqSignal,
        redirect: 'manual'
      });
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      if (timeoutSignal.aborted || (err && err.name === 'TimeoutError')) {
        const timeoutErr = new Error('Vidmoly Anfrage Zeitüberschreitung', { cause: err });
        timeoutErr.name = 'TimeoutError';
        timeoutErr.transientNetwork = true;
        throw timeoutErr;
      }
      throw err;
    }

    if (sameOrigin) {
      this._parseCookiesFromHeaders(res.headers);
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      try { await readFetchResponseText(res, 64 * 1024); } catch {}
      if (_redirectCount >= MAX_REDIRECTS) {
        throw new Error('Zu viele Redirects');
      }
      const location = res.headers.get('location');
      if (location) {
        if (hasControlChars(location)) throw new Error('Vidmoly: Ungültige Weiterleitungs-URL');
        const nextUrl = new URL(location, url).href;
        const nextHeaders = { ...(opts.headers || {}) };
        delete nextHeaders['Content-Type'];
        delete nextHeaders['content-type'];
        return this._fetch(nextUrl, { ...opts, headers: nextHeaders, method: 'GET', body: undefined }, _redirectCount + 1);
      }
    }

    return res;
  }

  async login(username, password, opts = {}) {
    const isRawSignal = opts && typeof opts === 'object'
      && typeof opts.aborted === 'boolean' && typeof opts.addEventListener === 'function';
    const normOpts = isRawSignal ? { signal: opts } : (opts && typeof opts === 'object' ? opts : {});
    const signal = normOpts.signal || undefined;
    if (signal && signal.aborted) throw abortError(signal);
    const sameUser = !this._credentials || !this._credentials.username || this._credentials.username === username;
    this._credentials = { username, password };
    if (this._hasInjectedSession && this.hasValidSession() && sameUser && !normOpts.force) {
      return;
    }
    if (normOpts.force || !sameUser) {
      this.cookies.clear();
      this.csrfToken = '';
      this.userId = '';
    }
    try {
      const initRes = await this._fetch(BASE_URL, signal ? { signal } : {});
      await readFetchResponseText(initRes, 64 * 1024);
    } catch (err) {
      if (signal && signal.aborted) throw err;
    }

    const res = await this._fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      signal,
      body: JSON.stringify({ login: username, password }),
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': BASE_URL,
        'Referer': `${BASE_URL}/login`
      }
    });

    const body = await readFetchResponseText(res);
    let loginPayload = null;
    try { loginPayload = JSON.parse(body); } catch {}
    if (!loginPayload && isCloudflareChallenge(res.status, res.headers, body)) {
      const err = new Error(`Vidmoly Login: Cloudflare-Schutzseite (HTTP ${res.status})`);
      err.httpStatus = res.status;
      err.transientNetwork = true;
      throw err;
    }
    if (res.status === 401) {
      const err = new Error('Vidmoly Login fehlgeschlagen: Falscher Username oder Passwort');
      err.accountError = true;
      err.httpStatus = 401;
      throw err;
    }
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`Vidmoly Login fehlgeschlagen: HTTP ${res.status}`);
      err.httpStatus = res.status;
      if (res.status === 507 || isStorageExhaustedMessage(body)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (res.status >= 500 || res.status === 408) {
        err.transientNetwork = true;
      } else if (res.status === 403 || res.status === 429) {
        err.accountError = true;
      }
      throw err;
    }
    if (Number(loginPayload?.otp_required) === 1) {
      const err = new Error('Vidmoly Login fehlgeschlagen: OTP erforderlich');
      err.otpRequired = true;
      throw err;
    }
    if (!this.hasValidSession()) {
      throw new Error('Vidmoly Login fehlgeschlagen: Keine Session erhalten (vidmoly_session fehlt)');
    }

    const probe = await this._fetch(`${BASE_URL}/api/auth/me`, signal ? { signal } : {});
    const probeBody = await readFetchResponseText(probe);
    let probeJson = null;
    try { probeJson = JSON.parse(probeBody); } catch {}
    if (!probeJson && isCloudflareChallenge(probe.status, probe.headers, probeBody)) {
      const err = new Error(`Vidmoly Sitzungsprüfung: Cloudflare-Schutzseite (HTTP ${probe.status})`);
      err.httpStatus = probe.status;
      err.transientNetwork = true;
      throw err;
    }
    if (probe.status < 200 || probe.status >= 300) {
      const err = new Error(`Vidmoly Login fehlgeschlagen: Sitzungsprüfung HTTP ${probe.status}`);
      err.httpStatus = probe.status;
      if (probe.status === 507 || isStorageExhaustedMessage(probeBody)) {
        err.storageFull = true;
        err.accountError = true;
      } else if (probe.status >= 500 || probe.status === 408) {
        err.transientNetwork = true;
      } else if (probe.status === 401 || probe.status === 403 || probe.status === 429) {
        err.accountError = true;
      }
      throw err;
    }
    if (!probeJson?.user || typeof probeJson.user !== 'object' || Array.isArray(probeJson.user) || !Object.keys(probeJson.user).length) {
      throw new Error('Vidmoly Login fehlgeschlagen: Sitzungsprüfung enthält keinen Benutzer');
    }
    const rawCsrf = probeJson.csrfToken || probeJson.csrf_token || loginPayload?.csrfToken || loginPayload?.csrf_token
      || this.cookies.get('csrf_token') || this.cookies.get('XSRF-TOKEN') || '';
    this.csrfToken = typeof rawCsrf === 'string' ? rawCsrf : '';
    const rawUserId = probeJson.user.id ?? probeJson.user.usr_id ?? probeJson.user.user_id ?? probeJson.user.login
      ?? loginPayload?.user?.id ?? '';
    this.userId = rawUserId !== null && rawUserId !== undefined ? String(rawUserId) : '';
    this._lastStorageQuota = this._extractStorageQuota(probeJson.user);
    this._hasInjectedSession = false;
  }

  _extractStorageQuota(userObj) {
    if (!userObj || typeof userObj !== 'object') return null;
    const spaceGb = Number(userObj.usr_disk_space);
    const usedKb = Number(userObj.usr_disk_used);
    if (!Number.isFinite(spaceGb) || spaceGb <= 0 || !Number.isFinite(usedKb) || usedKb < 0) {
      return null;
    }
    const totalBytes = Math.round(spaceGb * 1024 * 1024 * 1024);
    const usedBytes = Math.round(usedKb * 1024);
    const freeBytes = Math.max(0, totalBytes - usedBytes);
    return { usedBytes, totalBytes, freeBytes, spaceGb, usedKb };
  }

  async _fetchAccountStorageQuota(signal) {
    try {
      const res = await this._fetch(`${BASE_URL}/api/auth/me`, signal ? { signal } : {});
      if (!res || res.status < 200 || res.status >= 300) return null;
      const body = await readFetchResponseText(res);
      let payload = null;
      try { payload = JSON.parse(body); } catch {}
      const quota = this._extractStorageQuota(payload && payload.user);
      if (quota) this._lastStorageQuota = quota;
      return quota;
    } catch (err) {
      if (signal && signal.aborted) throw err;
      return null;
    }
  }

  _createStorageQuotaError(quota, fileSize) {
    if (!quota || !Number.isFinite(quota.totalBytes) || quota.totalBytes <= 0) return null;
    const needed = Number.isFinite(fileSize) && fileSize > 0 ? fileSize : 1;
    if (quota.freeBytes >= needed) return null;
    const usedGb = (quota.usedBytes / (1024 * 1024 * 1024)).toFixed(1).replace('.', ',');
    const totalGb = Number.isInteger(quota.spaceGb) ? String(quota.spaceGb) : quota.spaceGb.toFixed(1).replace('.', ',');
    const freeMb = Math.max(0, Math.round(quota.freeBytes / (1024 * 1024)));
    const err = new Error(`Vidmoly: Speicherplatz des Accounts voll (${usedGb} / ${totalGb} GB belegt, ~${freeMb} MB frei)`);
    err.storageFull = true;
    err.accountError = true;
    return err;
  }

  async getUploadParams(signal) {
    const res = await this._fetch(`${BASE_URL}/api/upload/config`, signal ? { signal } : {});
    const body = await readFetchResponseText(res);
    let payload = null;
    try { payload = JSON.parse(body); } catch {}
    this._checkPolicyError(payload, body);
    if (!payload && isCloudflareChallenge(res.status, res.headers, body)) {
      const err = new Error(`Vidmoly: Upload-Konfiguration Cloudflare-Schutzseite (HTTP ${res.status})`);
      err.httpStatus = res.status;
      err.transientNetwork = true;
      throw err;
    }
    const missingConfig = !payload
      || typeof payload.sess_id !== 'string'
      || !payload.sess_id.trim()
      || typeof payload.upload_url !== 'string'
      || !payload.upload_url.trim();
    if ((res.status === 401 || res.status === 403 || isLoginPageHtml(body, res.url) || (res.status >= 200 && res.status < 300 && missingConfig))
      && this._hasInjectedSession && this._credentials && !this._reloggedOnce) {
      this._reloggedOnce = true;
      this._hasInjectedSession = false;
      await this.login(this._credentials.username, this._credentials.password, { force: true, signal });
      return this.getUploadParams(signal);
    }
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`Vidmoly: Upload-Konfiguration HTTP ${res.status}`);
      err.httpStatus = res.status;
      if (res.status === 507 || isStorageExhaustedMessage(body)) {
        err.storageFull = true;
        err.accountError = true;
      } else if ([401, 403, 429].includes(res.status)) {
        err.accountError = true;
      } else if (res.status >= 500 || res.status === 408) {
        err.transientNetwork = true;
      }
      throw err;
    }
    if (!payload) {
      const err = new Error('Vidmoly: /api/upload/config lieferte kein JSON - evtl. nicht eingeloggt?');
      if (isLoginPageHtml(body, res.url)) {
        err.accountError = true;
        err.vidmolyAuthExpired = true;
      }
      throw err;
    }
    if (missingConfig) {
      const detail = String(payload.error || payload.message || payload.msg || '').trim();
      if (detail && isStorageExhaustedMessage(detail)) {
        const err = new Error(`Vidmoly: Upload-Konfiguration abgelehnt: ${detail}`);
        err.storageFull = true;
        err.accountError = true;
        throw err;
      }
      const err = new Error(
        detail
          ? `Vidmoly: /api/upload/config unvollständig (${detail})`
          : 'Vidmoly: /api/upload/config unvollständig (sess_id/upload_url fehlt)'
      );
      if (/unauthori[sz]ed|not logged in|login required|session|forbidden|invalid/i.test(detail)) {
        err.accountError = true;
        err.vidmolyAuthExpired = true;
      }
      throw err;
    }
    if (hasControlChars(payload.upload_url) || /\s/.test(payload.upload_url.trim())) {
      throw new Error('Vidmoly: Ungültige Upload-Server-Adresse');
    }
    let uploadUrl;
    try { uploadUrl = new URL(payload.upload_url.trim()); } catch {}
    if (!uploadUrl || !['http:', 'https:'].includes(uploadUrl.protocol) || uploadUrl.username || uploadUrl.password
      || !uploadUrl.hostname || (!uploadUrl.hostname.includes('.') && !uploadUrl.hostname.startsWith('['))
      || uploadUrl.hostname.startsWith('.') || uploadUrl.hostname.endsWith('.') || uploadUrl.hostname.includes('..')) {
      throw new Error('Vidmoly: Ungültige Upload-Server-Adresse');
    }
    return {
      uploadUrl: uploadUrl.href,
      params: { sess_id: payload.sess_id, tos: '1', to_json: '1', fld_id: '0' },
      fileFieldName: 'file'
    };
  }

  _classifyHttpError(statusCode, payload, rawText, headers = null) {
    this._checkPolicyError(payload, rawText);
    const cfChallenge = !payload && isCloudflareChallenge(statusCode, headers, rawText);
    const detail = (payload && (payload.msg || payload.message || payload.error || payload.statusMessage))
      || stripHtmlSnippet(rawText)
      || `HTTP ${statusCode}`;
    const err = new Error(
      cfChallenge
        ? `Vidmoly Upload: Cloudflare-Schutzseite (HTTP ${statusCode})`
        : `Vidmoly Upload HTTP ${statusCode}: ${detail}`
    );
    err.httpStatus = statusCode;
    if (statusCode === 507 || isStorageExhaustedMessage(detail) || isStorageExhaustedMessage(rawText)) {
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
    return err;
  }

  async upload(filePath, onProgress, signal, throttle, opts = {}) {
    const uploadOpts = opts && typeof opts === 'object' ? opts : {};
    const fileName = path.basename(filePath);
    const fileSize = (await statUploadFile(filePath, signal)).size;
    const claimedCodes = uploadOpts.claimedCodes instanceof Set ? uploadOpts.claimedCodes : null;

    const { uploadUrl, params, fileFieldName } = await this.getUploadParams(signal);
    if (this._lastStorageQuota && this._lastStorageQuota.totalBytes > 0 && this._lastStorageQuota.freeBytes < fileSize) {
      const freshQuota = await this._fetchAccountStorageQuota(signal);
      if (signal && signal.aborted) throw abortError(signal);
      const quotaErr = this._createStorageQuotaError(freshQuota || this._lastStorageQuota, fileSize);
      if (quotaErr) throw quotaErr;
    }
    let baselineCodes = uploadOpts.baselineCodes instanceof Set ? uploadOpts.baselineCodes : null;
    if (baselineCodes && uploadOpts.checkExistingBeforeUpload) {
      const preExisting = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, {
        maxAttempts: 1,
        claimedCodes,
        fileSize
      });
      if (signal && signal.aborted) throw abortError(signal);
      if (preExisting) return preExisting;
    }
    if (!baselineCodes) {
      baselineCodes = await this._captureVmFileCodes(signal);
      if (baselineCodes instanceof Set && typeof uploadOpts.onBaselineCaptured === 'function') {
        try { uploadOpts.onBaselineCaptured(baselineCodes); } catch {}
      }
    }

    const boundary = '----FormBoundary' + crypto.randomBytes(16).toString('hex');

    const formFields = {};
    for (const [k, v] of Object.entries(params)) {
      const lower = k.toLowerCase();
      if (lower !== 'file' && !/^file_\d+$/.test(lower)) {
        formFields[k] = v;
      }
    }

    let preamble = '';
    for (const [key, value] of Object.entries(formFields)) {
      const safeKey = sanitizeFieldName(key);
      if (!safeKey) continue;
      preamble += `--${boundary}\r\n`;
      preamble += `Content-Disposition: form-data; name="${safeKey}"\r\n\r\n`;
      preamble += `${String(value ?? '')}\r\n`;
    }
    preamble += `--${boundary}\r\n`;
    const safeFieldName = sanitizeFieldName(fileFieldName || 'file') || 'file';
    preamble += `Content-Disposition: form-data; name="${safeFieldName}"; ${formatMultipartFilenameParams(fileName)}\r\n`;
    preamble += `Content-Type: application/octet-stream\r\n\r\n`;

    const epilogue = `\r\n--${boundary}--\r\n`;

    const preambleBuf = Buffer.from(preamble, 'utf-8');
    const epilogueBuf = Buffer.from(epilogue, 'utf-8');
    const totalSize = preambleBuf.length + fileSize + epilogueBuf.length;

    let bytesRead = 0;
    let bodyTransmitted = false;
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
        const err = new Error('Vidmoly Upload: Zeitüberschreitung (keine Übertragungsaktivität seit 120s)');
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
        if (onProgress) onProgress(bytesRead, fileSize);
      }
      armStallTimer();
      yield epilogueBuf;
      bodyTransmitted = true;
      armStallTimer();
    }

    const progressId = Date.now().toString() + Math.floor(Math.random() * 1e6).toString().padStart(6, '0');
    const targetUrl = uploadUrl + (uploadUrl.includes('?') ? '&' : '?') + 'X-Progress-ID=' + progressId;
    const bodyIter = generate();

    let statusCode = 0;
    let headers = {};
    let resultHtml = '';
    let responseBody = null;
    let redirectHint = null;
    let finalResponseUrl = targetUrl;
    try {
      const res = await request(targetUrl, {
        method: 'POST',
        dispatcher: vidmolyAgent,
        body: bodyIter,
        signal: uploadSignal,
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': '*/*',
          'Origin': BASE_URL,
          'Referer': `${BASE_URL}/`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalSize)
        },
        headersTimeout: UPLOAD_TIMEOUT,
        bodyTimeout: UPLOAD_TIMEOUT
      });
      statusCode = res.statusCode;
      headers = res.headers || {};
      responseBody = res.body;

      if (isOriginSameAsBase(targetUrl)) {
        this._parseCookiesFromHeaders(headers);
      }

      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        const rawLocation = Array.isArray(headers.location) ? headers.location[0] : headers.location;
        try { await readBodyText(responseBody, headers, statusCode, 64 * 1024); } catch {}
        responseBody = null;
        clearStallTimer();
        if (!rawLocation || hasControlChars(String(rawLocation))) {
          const err = new Error(`Vidmoly Upload HTTP ${statusCode}: Weiterleitung ohne Ziel-URL`);
          err.httpStatus = statusCode;
          err.transientNetwork = true;
          throw err;
        }
        const resolvedUrl = new URL(String(rawLocation), targetUrl).href;
        redirectHint = this._parseRedirectHint(resolvedUrl, fileName);
        finalResponseUrl = resolvedUrl;
        const resultRes = await this._fetch(resolvedUrl, signal ? { signal } : {});
        statusCode = resultRes.status;
        headers = resultRes.headers || {};
        finalResponseUrl = resultRes.url || resolvedUrl;
        resultHtml = await readFetchResponseText(resultRes);
      } else {
        resultHtml = await readBodyText(responseBody, headers, statusCode);
        responseBody = null;
        clearStallTimer();
      }
    } catch (err) {
      if (!(signal && signal.aborted) && (bodyTransmitted || bytesRead >= fileSize)) {
        if (redirectHint && redirectHint.urls) {
          return redirectHint.urls;
        }
        const isRecoverableDrop = stalled
          || isHttpParserError(err)
          || isContentLengthMismatchError(err)
          || isPrematureCloseError(err)
          || isSocketClosedError(err)
          || Boolean(err && (err.name === 'TimeoutError' || err.transientNetwork === true || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(err.code)));
        if (isRecoverableDrop) {
          const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, { claimedCodes, fileSize });
          if (signal && signal.aborted) throw abortError(signal);
          if (recovered) return recovered;
        }
      }
      if (stalled && !(signal && signal.aborted) && reqAbort.signal.reason) {
        throw reqAbort.signal.reason;
      }
      if (
        !(signal && signal.aborted)
        && (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err) || isSocketClosedError(err))
      ) {
        if (err && typeof err === 'object') {
          err.transientNetwork = true;
        }
      }
      throw err;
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

    let parsedJson = null;
    try { parsedJson = JSON.parse(resultHtml); } catch {}

    if (statusCode === 524) {
      if (redirectHint && redirectHint.urls) return redirectHint.urls;
      if (baselineCodes instanceof Set) {
        const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, { claimedCodes, fileSize });
        if (signal && signal.aborted) throw abortError(signal);
        if (recovered) return recovered;
      }
    }

    if (statusCode >= 400) {
      if (redirectHint && redirectHint.urls) return redirectHint.urls;
      throw this._classifyHttpError(statusCode, parsedJson, resultHtml, headers);
    }

    if (!parsedJson && isCloudflareChallenge(statusCode, headers, resultHtml)) {
      if (redirectHint && redirectHint.urls) return redirectHint.urls;
      const err = new Error(`Vidmoly Upload: Cloudflare-Schutzseite (HTTP ${statusCode})`);
      err.httpStatus = statusCode;
      err.transientNetwork = true;
      throw err;
    }

    this._checkPolicyError(parsedJson, resultHtml);

    if (parsedJson !== null && typeof parsedJson === 'object') {
      const candidates = [];
      if (Array.isArray(parsedJson)) {
        for (const entry of parsedJson) {
          if (entry && typeof entry === 'object') candidates.push(entry);
        }
      } else {
        if (Array.isArray(parsedJson.files)) {
          for (const entry of parsedJson.files) {
            if (entry && typeof entry === 'object') candidates.push(entry);
          }
        }
        if (parsedJson.result) {
          if (Array.isArray(parsedJson.result)) {
            for (const entry of parsedJson.result) {
              if (entry && typeof entry === 'object') candidates.push(entry);
            }
          } else if (typeof parsedJson.result === 'object') {
            candidates.push(parsedJson.result);
          }
        }
        candidates.push(parsedJson);
      }

      const isOkStatus = (val) => {
        if (val === undefined || val === null || val === '' || val === true) return true;
        if (val === false) return false;
        const n = Number(val);
        if (Number.isFinite(n)) return n >= 200 && n < 300;
        return /^(?:ok|success|done|completed|accepted)$/i.test(String(val).trim());
      };

      let rejectedItem = null;
      let filenameEcho = false;
      for (const item of candidates) {
        const rawStatus = item.file_status !== undefined ? item.file_status : item.status;
        const itemOk = isOkStatus(rawStatus) && item.success !== false && !item.error;
        if (itemOk) {
          const codeFields = [item.filecode, item.file_code, item.code, item.fn, item.slug];
          if (typeof item.result === 'string') codeFields.push(item.result);
          for (const rawCode of codeFields) {
            if (rawCode === undefined || rawCode === null || rawCode === '') continue;
            const candidateText = String(rawCode).trim();
            const extractedFromUrl = this._extractCodeFromVidmolyUrl(candidateText);
            const urls = this._buildUrlsFromCode(extractedFromUrl || candidateText, fileName);
            if (urls) return urls;
            if (!extractedFromUrl && (this._isLikelyFilenameEcho(candidateText, fileName) || VIDEO_EXT_RE.test(candidateText))) {
              filenameEcho = true;
            }
          }
          const urlFields = [item.download_url, item.embed_url, item.url, item.link];
          for (const rawUrl of urlFields) {
            if (typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
            const extracted = this._extractCodeFromVidmolyUrl(rawUrl);
            const urls = this._buildUrlsFromCode(extracted, fileName);
            if (urls) return urls;
          }
        } else if (!rejectedItem) {
          rejectedItem = { item, rawStatus };
        }
      }

      if (rejectedItem) {
        const { item, rawStatus } = rejectedItem;
        const numStatus = Number(rawStatus);
        const rejectMsg = String(
          item.msg || item.message || item.error || item.file_status
          || (!Array.isArray(parsedJson) ? (parsedJson.msg || parsedJson.message || parsedJson.error) : '')
          || rawStatus
          || 'Unbekannter Fehler'
        ).trim();
        const err = this._classifyRejectedStatus(rejectMsg, numStatus);
        if (!err.storageFull && !err.accountError && !err.fileRejected) {
          const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, { claimedCodes, fileSize });
          if (signal && signal.aborted) throw abortError(signal);
          if (recovered) return recovered;
        }
        throw err;
      }

      if (redirectHint && redirectHint.urls) return redirectHint.urls;
      if (redirectHint && !redirectHint.isOk && redirectHint.st) {
        throw this._classifyRejectedStatus(redirectHint.st);
      }

      const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, { claimedCodes, fileSize });
      if (signal && signal.aborted) throw abortError(signal);
      if (recovered) return recovered;

      const rawSnippet = stripHtmlSnippet(resultHtml, 200);
      if (filenameEcho) {
        const freshQuota = await this._fetchAccountStorageQuota(signal);
        if (signal && signal.aborted) throw abortError(signal);
        const quotaErr = this._createStorageQuotaError(freshQuota, fileSize);
        if (quotaErr) throw quotaErr;
        const err = new Error(
          rawSnippet
            ? `Vidmoly Upload nicht bestätigt: Server lieferte Dateinamen statt file_code (${rawSnippet})`
            : 'Vidmoly Upload nicht bestätigt: Server lieferte Dateinamen statt file_code'
        );
        err.vidmolyUnconfirmedCode = true;
        throw err;
      }
      const err = new Error(
        rawSnippet
          ? `Vidmoly Upload-Ergebnis: Kein Download-Link gefunden (${rawSnippet})`
          : 'Vidmoly Upload-Ergebnis: Kein Download-Link gefunden'
      );
      err.transientNetwork = true;
      throw err;
    }

    try {
      return this._parseUploadResult(resultHtml, fileName, finalResponseUrl);
    } catch (primaryErr) {
      if (redirectHint && redirectHint.urls) return redirectHint.urls;
      if (redirectHint && !redirectHint.isOk && redirectHint.st) {
        throw this._classifyRejectedStatus(redirectHint.st);
      }
      if (primaryErr && (primaryErr.storageFull || primaryErr.accountError || primaryErr.ipBlacklisted)) {
        throw primaryErr;
      }
      const fallback = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, { claimedCodes, fileSize });
      if (signal && signal.aborted) throw abortError(signal);
      if (fallback) return fallback;
      const isFilenameEchoErr = Boolean((primaryErr && primaryErr.vidmolyUnconfirmedCode) || (redirectHint && redirectHint.filenameEcho));
      if (isFilenameEchoErr && primaryErr && typeof primaryErr === 'object') {
        const freshQuota = await this._fetchAccountStorageQuota(signal);
        if (signal && signal.aborted) throw abortError(signal);
        const quotaErr = this._createStorageQuotaError(freshQuota, fileSize);
        if (quotaErr) throw quotaErr;
        const rawSnippet = stripHtmlSnippet(resultHtml, 200);
        if (rawSnippet && !String(primaryErr.message || '').includes(rawSnippet)) {
          primaryErr.message = `${primaryErr.message} (${rawSnippet})`;
        }
        primaryErr.vidmolyUnconfirmedCode = true;
        throw primaryErr;
      }
      if (primaryErr && typeof primaryErr === 'object' && !primaryErr.fileRejected) {
        const rawSnippet = stripHtmlSnippet(resultHtml, 160);
        if (rawSnippet && !String(primaryErr.message || '').includes(rawSnippet)) {
          primaryErr.message = `${primaryErr.message} (${rawSnippet})`;
        }
        primaryErr.transientNetwork = true;
      }
      throw primaryErr;
    }
  }

  _classifyRejectedStatus(rejectMsg, numStatus = NaN) {
    const cleanMsg = String(rejectMsg || 'Unbekannter Fehler').trim();
    const err = new Error(`Vidmoly Upload abgelehnt: ${cleanMsg}`);
    if (Number.isFinite(numStatus) && numStatus >= 400) {
      err.httpStatus = numStatus;
    }
    if (numStatus === 507 || isStorageExhaustedMessage(cleanMsg)) {
      err.storageFull = true;
      err.accountError = true;
    } else if ((Number.isFinite(numStatus) && numStatus >= 500) || numStatus === 408) {
      err.transientNetwork = true;
    } else if (
      [401, 403, 429].includes(numStatus)
      || /unauthori[sz]ed|not authorized|forbidden|wrong auth|invalid (?:session|sess_id|credentials|token|login|key|api[- ]?key)|wrong sess_id|bad session|session (?:expired|invalid|abgelaufen)|not logged in|login required|rate[- ]?limit|too many (?:requests|uploads)|upload limit|daily limit|account (?:banned|suspended|disabled|gesperrt|deaktiviert)|upload.*disabled|otp/i.test(cleanMsg)
    ) {
      err.accountError = true;
      if (numStatus === 401 || numStatus === 403 || /session|sess_id|not logged in|login required|unauthori[sz]ed|forbidden/i.test(cleanMsg)) {
        err.vidmolyAuthExpired = true;
      }
    } else if (
      numStatus === 413
      || numStatus === 422
      || /invalid (?:file|format|video|codec|container|extension|media)|unsupported|corrupt|too (?:large|small)|empty file|zero (?:file )?size|file size|size limit|not (?:a )?video|format|duplicate/i.test(cleanMsg)
    ) {
      err.fileRejected = true;
    } else {
      err.transientNetwork = true;
    }
    return err;
  }

  _isLikelyFilenameEcho(rawCode, uploadedFileName = '') {
    const code = String(rawCode || '').trim();
    if (!code) return false;
    if (VIDEO_EXT_RE.test(code)) return true;
    if (!uploadedFileName) return false;
    const lowerCode = code.toLowerCase();
    const clamped = clampUtf8Filename(uploadedFileName, 180);
    const asciiFallback = toAsciiFallbackFilename(clamped);
    const nameForms = [
      uploadedFileName,
      stripVideoExtension(uploadedFileName),
      clamped,
      stripVideoExtension(clamped),
      asciiFallback,
      stripVideoExtension(asciiFallback)
    ];
    return nameForms.some((form) => form && String(form).trim().toLowerCase() === lowerCode);
  }

  _extractCodeFromVidmolyUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      const host = parsed.hostname.toLowerCase();
      if (!/(?:^|\.)vidmoly\.[a-z]{2,10}$/.test(host)) return '';
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      const wMatch = cleanPath.match(/^\/w\/([a-z0-9]{8,24})$/i);
      if (wMatch) return wMatch[1];
      const noHtml = cleanPath.endsWith('.html') ? cleanPath.slice(0, -5) : cleanPath;
      const embedMatch = noHtml.match(/^\/embed-([a-z0-9]{8,24})$/i)
        || noHtml.match(/^\/embed-([a-z0-9]{8,24})-\d{1,5}x\d{1,5}$/i);
      if (embedMatch) return embedMatch[1];
      const htmlMatch = cleanPath.match(/^\/([a-z0-9]{8,24})\.html$/i);
      return htmlMatch ? htmlMatch[1] : '';
    } catch {
      return '';
    }
  }

  _parseRedirectHint(resolvedUrl, uploadedFileName = '') {
    try {
      const parsed = new URL(resolvedUrl);
      const st = String(parsed.searchParams.get('st') || parsed.searchParams.get('status') || '').trim();
      const fn = String(parsed.searchParams.get('fn') || parsed.searchParams.get('file_code') || parsed.searchParams.get('filecode') || '').trim();
      const codeFromPath = this._extractCodeFromVidmolyUrl(resolvedUrl);
      const isOk = !st || /^(?:ok|success|done|completed|accepted)$/i.test(st);
      const urls = isOk ? this._buildUrlsFromCode(fn || codeFromPath, uploadedFileName) : null;
      const filenameEcho = Boolean(fn && !urls && (this._isLikelyFilenameEcho(fn, uploadedFileName) || VIDEO_EXT_RE.test(fn)));
      return {
        url: resolvedUrl,
        st,
        fn,
        isOk,
        urls,
        filenameEcho,
        isLogin: /\/login(?:[/?#]|$)/i.test(parsed.pathname)
      };
    } catch {
      return null;
    }
  }

  _normalizeTitle(value) {
    return decodeHtmlEntities(value)
      .trim()
      .replace(VIDEO_EXT_RE, '')
      .toLowerCase()
      .replace(/ß/g, 'ss')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '');
  }

  _normalizeTitleTranslit(value) {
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

  _scoreVmCandidate(file, expectedTitle, expectedTranslit = '') {
    const fileCode = file ? String(file.file_code || file.filecode || '').trim() : '';
    if (!file || !fileCode) return -1;
    const expectedSet = new Set();
    for (const src of [expectedTitle, expectedTranslit]) {
      if (!src) continue;
      const base = this._normalizeTitle(src);
      const alt = this._normalizeTitleTranslit(src);
      if (base) expectedSet.add(base);
      if (alt) expectedSet.add(alt);
    }
    const expectedForms = Array.from(expectedSet);
    if (!expectedForms.length) return 0;

    const titleSet = new Set();
    for (const rawCandidate of [file.full_title, file.title_txt, file.file_title, file.title, file.file_name, file.name]) {
      if (typeof rawCandidate !== 'string' || !rawCandidate.trim()) continue;
      const base = this._normalizeTitle(rawCandidate);
      const alt = this._normalizeTitleTranslit(rawCandidate);
      if (base) titleSet.add(base);
      if (alt) titleSet.add(alt);
    }
    const titleForms = Array.from(titleSet);
    if (!titleForms.length) return -1;

    let best = 0;
    for (const expected of expectedForms) {
      for (const title of titleForms) {
        if (title === expected) return 120;
        if (title.startsWith(expected) && title.length <= expected.length + 4 && /^\d{1,4}$/.test(title.slice(expected.length))) {
          if (112 > best) best = 112;
          continue;
        }
        if (expected.startsWith(title)) {
          const ratio = title.length / expected.length;
          if (title.length >= 40) {
            if (115 > best) best = 115;
          } else if ((title.length >= 24 && ratio >= 0.65) || (title.length >= 16 && ratio >= 0.75)) {
            if (110 > best) best = 110;
          } else if (90 > best) {
            best = 90;
          }
        } else if (title.startsWith(expected)) {
          if (90 > best) best = 90;
        } else if (title.includes(expected) || expected.includes(title)) {
          if (70 > best) best = 70;
        }
      }
    }
    return best;
  }

  _buildUrlsFromCode(fileCode, uploadedFileName = '') {
    const code = String(fileCode || '').trim();
    if (!code || !VALID_FILE_CODE_RE.test(code) || VIDEO_EXT_RE.test(code) || this._isLikelyFilenameEcho(code, uploadedFileName)) {
      return null;
    }

    return {
      download_url: `${BASE_URL}/w/${code}`,
      embed_url: `${BASE_URL}/embed-${code}.html`,
      file_code: code
    };
  }

  async _captureVmFileCodes(signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const files = await this._fetchVmListPages(signal, 3);
        return new Set(
          files
            .map((f) => String((f && (f.file_code || f.filecode)) || '').trim())
            .filter(Boolean)
        );
      } catch (err) {
        if (signal && signal.aborted) throw err;
        if (attempt === 0) {
          try { await this._sleep(1000, signal); } catch (sleepErr) {
            if (signal && signal.aborted) throw sleepErr;
          }
        }
      }
    }
    return null;
  }

  async _fetchVmList(signal, page = 1) {
    const pageNum = Number.isFinite(Number(page)) && Number(page) >= 1 ? Math.floor(Number(page)) : 1;
    const params = new URLSearchParams({
      page: String(pageNum),
      per: '100',
      sort: 'date',
      order: 'desc',
      fld_id: '0'
    });

    const res = await this._fetch(`${BASE_URL}/api/files?${params.toString()}`, signal ? { signal } : {});
    const body = await readFetchResponseText(res);

    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {}

    if (!payload && isCloudflareChallenge(res.status, res.headers, body)) {
      const err = new Error(`Vidmoly VM API: Cloudflare-Schutzseite (HTTP ${res.status})`);
      err.httpStatus = res.status;
      err.transientNetwork = true;
      throw err;
    }

    const payloadAuthMsg = payload && typeof payload === 'object'
      ? String(payload.error || payload.message || payload.msg || '')
      : '';
    const isAuthFailure = res.status === 401
      || res.status === 403
      || isLoginPageHtml(body, res.url)
      || (!payload && res.status >= 200 && res.status < 300)
      || /unauthori[sz]ed|not logged in|login required|session.*(?:expired|invalid)/i.test(payloadAuthMsg);

    if (isAuthFailure && this._credentials && !this._vmRelogged) {
      this._vmRelogged = true;
      await this.login(this._credentials.username, this._credentials.password, { force: true, signal });
      return this._fetchVmList(signal, pageNum);
    }

    if (!payload || typeof payload !== 'object') {
      throw new Error('Vidmoly VM API lieferte kein JSON');
    }

    const rawList = Array.isArray(payload.files)
      ? payload.files
      : (payload.result && Array.isArray(payload.result.files)
        ? payload.result.files
        : (payload.data && Array.isArray(payload.data.files)
          ? payload.data.files
          : (Array.isArray(payload.result)
            ? payload.result
            : (Array.isArray(payload.data) ? payload.data : []))));

    const totalPages = Number(payload.total_pages ?? payload.pages ?? payload.last_page ?? 0);
    const totalItems = Number(payload.total ?? payload.total_files ?? payload.recordsTotal ?? 0);
    const hasMore = Boolean(
      payload.has_more === true
      || payload.hasMore === true
      || (Number.isFinite(totalPages) && totalPages > pageNum)
      || (Number.isFinite(totalItems) && rawList.length > 0 && totalItems > pageNum * rawList.length)
      || rawList.length >= 100
    );
    try {
      Object.defineProperty(rawList, '_hasMore', { value: hasMore, enumerable: false, configurable: true });
    } catch {}
    return rawList;
  }

  async _fetchVmListPages(signal, maxPages = 3) {
    const combined = [];
    const seen = new Set();
    const limit = Math.max(1, Math.min(5, Number(maxPages) || 1));
    for (let page = 1; page <= limit; page++) {
      if (signal && signal.aborted) throw abortError(signal);
      const pageFiles = await this._fetchVmList(signal, page);
      if (!Array.isArray(pageFiles) || pageFiles.length === 0) break;
      let added = 0;
      for (const file of pageFiles) {
        if (!file || typeof file !== 'object') continue;
        const code = String(file.file_code || file.filecode || '').trim();
        if (code) {
          if (seen.has(code)) continue;
          seen.add(code);
        }
        combined.push(file);
        added += 1;
      }
      if (added === 0) break;
      if (pageFiles._hasMore !== true && pageFiles.length < 100) break;
    }
    return combined;
  }

  async _resolveUploadedFileFromVmApi(fileName, baselineCodes, signal, opts = {}) {
    if (!(baselineCodes instanceof Set)) return null;
    const rawExpected = stripVideoExtension(fileName);
    const asciiExpected = stripVideoExtension(toAsciiFallbackFilename(clampUtf8Filename(fileName, 180)));
    const expectedTitle = this._normalizeTitle(rawExpected);
    const expectedTranslit = this._normalizeTitleTranslit(rawExpected);
    if (!expectedTitle && !expectedTranslit && !this._normalizeTitle(asciiExpected)) return null;

    const maxAttempts = Number.isFinite(opts.maxAttempts) && opts.maxAttempts >= 1
      ? Math.floor(opts.maxAttempts)
      : RESULT_POLL_ATTEMPTS;
    const claimedCodes = opts.claimedCodes instanceof Set ? opts.claimedCodes : null;
    const expectedFileSize = Number.isFinite(opts.fileSize) && opts.fileSize > 0 ? opts.fileSize : 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);

      let files = [];
      try {
        files = await this._fetchVmListPages(signal, 3);
      } catch (err) {
        if (signal && signal.aborted) throw err;
        files = [];
      }

      const newFiles = files.filter((f) => {
        if (!f || typeof f !== 'object') return false;
        const code = String(f.file_code || f.filecode || '').trim();
        if (!code || !VALID_FILE_CODE_RE.test(code) || this._isLikelyFilenameEcho(code, fileName)) return false;
        if (baselineCodes.has(code)) return false;
        if (claimedCodes && claimedCodes.has(code)) return false;
        return true;
      });

      if (newFiles.length > 0) {
        let bestScore = -1;
        let topCandidates = [];

        for (const file of newFiles) {
          const score = this._scoreVmCandidate(file, rawExpected, asciiExpected);
          if (score > bestScore) {
            bestScore = score;
            topCandidates = [file];
          } else if (score === bestScore) {
            topCandidates.push(file);
          }
        }

        if (bestScore >= 110 && topCandidates.length > 0) {
          let chosen = null;
          if (topCandidates.length === 1 || bestScore >= 120) {
            chosen = topCandidates[0];
          } else if (expectedFileSize > 0) {
            const sizeMatches = topCandidates.filter((c) => {
              let sz = Number(c.file_size ?? c.size ?? c.file_size_bytes ?? 0);
              if ((!Number.isFinite(sz) || sz <= 0) && typeof c.file_size_txt === 'string') {
                const m = c.file_size_txt.trim().match(/^([\d.,]+)\s*(b|kb|mb|gb|tb)$/i);
                if (m) {
                  const val = Number(m[1].replace(',', '.'));
                  const unit = m[2].toLowerCase();
                  const mult = unit === 'tb' ? 1024 ** 4 : unit === 'gb' ? 1024 ** 3 : unit === 'mb' ? 1024 ** 2 : unit === 'kb' ? 1024 : 1;
                  if (Number.isFinite(val) && val > 0) sz = val * mult;
                }
              }
              return Number.isFinite(sz) && sz > 0 && Math.abs(sz - expectedFileSize) <= Math.max(4096, expectedFileSize * 0.02);
            });
            if (sizeMatches.length === 1) {
              chosen = sizeMatches[0];
            }
          }
          if (chosen) {
            const urls = this._buildUrlsFromCode(chosen.file_code || chosen.filecode, fileName);
            if (urls) return urls;
          }
        }
      }

      if (attempt < maxAttempts - 1) {
        await this._sleep(RESULT_POLL_DELAY_MS, signal);
      }
    }

    return null;
  }

  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      function onAbort() {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(abortError(signal));
      }

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  _parseUploadResult(html, uploadedFileName = '', responseUrl = '') {
    this._checkPolicyError(null, html);
    const text = String(html || '');
    let file_code = null;
    let formStatus = '';
    let filenameEcho = false;

    const fieldRe = /<(input|textarea)\b([^>]*)>([^<]*)/gi;
    let fieldMatch;
    while ((fieldMatch = fieldRe.exec(text)) !== null) {
      const attrs = fieldMatch[2] || '';
      const valMatch = attrs.match(/\bvalue=["']([^"']*)["']/i);
      const rawVal = (valMatch ? valMatch[1] : fieldMatch[3] || '').trim();
      if (/\bname=["']st["']/i.test(attrs) && rawVal && !formStatus) {
        formStatus = decodeHtmlEntities(rawVal).trim();
      }
      if (!file_code && /\bname=["']fn["']/i.test(attrs) && rawVal) {
        if (/^[a-z0-9]{8,24}$/i.test(rawVal) && !this._isLikelyFilenameEcho(rawVal, uploadedFileName)) {
          file_code = rawVal;
        } else if (this._isLikelyFilenameEcho(rawVal, uploadedFileName) || VIDEO_EXT_RE.test(rawVal)) {
          filenameEcho = true;
        }
      }
    }

    if (formStatus && !/^(?:ok|success|done|completed|accepted)$/i.test(formStatus)) {
      throw this._classifyRejectedStatus(formStatus);
    }

    if (!file_code) {
      const fnAltMatch = text.match(/(?:^|[?&])fn=([a-z0-9]{8,24})(?=[&#"'\s<]|$)/i);
      if (fnAltMatch && !this._isLikelyFilenameEcho(fnAltMatch[1], uploadedFileName)) {
        file_code = fnAltMatch[1];
      }
    }

    if (!file_code) {
      const urlMatches = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
      for (const rawCandidateUrl of urlMatches) {
        const candidateUrl = rawCandidateUrl.replace(/[),;.\]]+$/, '');
        const extracted = this._extractCodeFromVidmolyUrl(candidateUrl);
        if (extracted && !this._isLikelyFilenameEcho(extracted, uploadedFileName)) {
          file_code = extracted;
          break;
        }
      }
    }

    if (!file_code) {
      const codeInPage = text.match(/["']?filecode["']?\s*[:=]\s*["']([a-z0-9]{8,24})["']/i)
        || text.match(/["']?file_code["']?\s*[:=]\s*["']([a-z0-9]{8,24})["']/i);
      if (codeInPage && !this._isLikelyFilenameEcho(codeInPage[1], uploadedFileName)) {
        file_code = codeInPage[1];
      }
    }

    const built = this._buildUrlsFromCode(file_code, uploadedFileName);
    if (built) {
      return built;
    }

    if (isLoginPageHtml(text, responseUrl)) {
      const err = new Error('Vidmoly Upload-Ergebnis: Sitzung abgelaufen (Login-Seite erhalten)');
      err.accountError = true;
      err.vidmolyAuthExpired = true;
      throw err;
    }

    if (isStorageExhaustedMessage(text)) {
      const err = new Error('Vidmoly: Speicherplatz des Accounts voll (disk full)');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }

    if (filenameEcho) {
      const err = new Error('Vidmoly Upload nicht bestätigt: Server lieferte Dateinamen statt file_code');
      err.vidmolyUnconfirmedCode = true;
      throw err;
    }

    const errMatch = text.match(/class=["']err["'][^>]*>([^<]+)/i);
    const errMsg = errMatch ? decodeHtmlEntities(errMatch[1]).trim() : 'Kein Download-Link gefunden';
    const err = new Error(`Vidmoly Upload-Ergebnis: ${errMsg}`);
    if (isStorageExhaustedMessage(errMsg)) {
      err.storageFull = true;
      err.accountError = true;
    }
    throw err;
  }
}

VidmolyUploader.AGENT_OPTIONS = VIDMOLY_AGENT_OPTIONS;

module.exports = VidmolyUploader;
