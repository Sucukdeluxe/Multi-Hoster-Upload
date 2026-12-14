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

const vidmolyAgent = new Agent({
  connectTimeout: 15_000,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000
});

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
    this._hasInjectedSession = false;
    this._credentials = null;
    this._reloggedOnce = false;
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
    this._hasInjectedSession = false;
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
    if ((res.status === 401 || res.status === 403 || (res.status >= 200 && res.status < 300 && !payload))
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
      throw new Error('Vidmoly: /api/upload/config lieferte kein JSON - evtl. nicht eingeloggt?');
    }
    if (typeof payload.sess_id !== 'string' || !payload.sess_id.trim() || typeof payload.upload_url !== 'string' || !payload.upload_url.trim()) {
      throw new Error('Vidmoly: /api/upload/config unvollständig (sess_id/upload_url fehlt)');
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

  async upload(filePath, onProgress, signal, throttle) {
    const fileName = path.basename(filePath);
    const fileSize = (await statUploadFile(filePath, signal)).size;

    const { uploadUrl, params, fileFieldName } = await this.getUploadParams(signal);
    const baselineCodes = await this._captureVmFileCodes(signal);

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
        const location = headers.location;
        try { await readBodyText(responseBody, headers, statusCode, 64 * 1024); } catch {}
        responseBody = null;
        clearStallTimer();
        if (!location || hasControlChars(String(location))) {
          const err = new Error(`Vidmoly Upload HTTP ${statusCode}: Weiterleitung ohne Ziel-URL`);
          err.httpStatus = statusCode;
          err.transientNetwork = true;
          throw err;
        }
        const resolvedUrl = new URL(location, uploadUrl).href;
        const resultRes = await this._fetch(resolvedUrl, signal ? { signal } : {});
        statusCode = resultRes.status;
        headers = resultRes.headers || {};
        resultHtml = await readFetchResponseText(resultRes);
      } else {
        resultHtml = await readBodyText(responseBody, headers, statusCode);
        responseBody = null;
        clearStallTimer();
      }
    } catch (err) {
      if (stalled && !(signal && signal.aborted) && reqAbort.signal.reason) {
        throw reqAbort.signal.reason;
      }
      if (
        !(signal && signal.aborted)
        && (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err) || isSocketClosedError(err))
      ) {
        if (bodyTransmitted || bytesRead >= fileSize) {
          const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal);
          if (signal && signal.aborted) throw abortError(signal);
          if (recovered) return recovered;
        }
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

    if (statusCode === 524 && baselineCodes instanceof Set) {
      const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal);
      if (signal && signal.aborted) throw abortError(signal);
      if (recovered) return recovered;
    }

    if (statusCode >= 400) {
      throw this._classifyHttpError(statusCode, parsedJson, resultHtml, headers);
    }

    if (!parsedJson && isCloudflareChallenge(statusCode, headers, resultHtml)) {
      const err = new Error(`Vidmoly Upload: Cloudflare-Schutzseite (HTTP ${statusCode})`);
      err.httpStatus = statusCode;
      err.transientNetwork = true;
      throw err;
    }

    this._checkPolicyError(parsedJson, resultHtml);

    if (parsedJson && typeof parsedJson === 'object') {
      const candidates = [];
      if (Array.isArray(parsedJson)) {
        if (parsedJson.length > 0 && parsedJson[0] && typeof parsedJson[0] === 'object') {
          candidates.push(parsedJson[0]);
        }
      } else {
        if (Array.isArray(parsedJson.files) && parsedJson.files.length > 0 && parsedJson.files[0] && typeof parsedJson.files[0] === 'object') {
          candidates.push(parsedJson.files[0]);
        }
        if (parsedJson.result) {
          const r = Array.isArray(parsedJson.result) ? parsedJson.result[0] : parsedJson.result;
          if (r && typeof r === 'object') candidates.push(r);
        }
        candidates.push(parsedJson);
      }

      const isOkStatus = (val) => {
        if (val === undefined || val === null || val === '') return true;
        const n = Number(val);
        if (Number.isFinite(n)) return n >= 200 && n < 300;
        return /^(?:ok|success|done)$/i.test(String(val).trim());
      };

      let rejectedItem = null;
      for (const item of candidates) {
        const rawStatus = item.file_status !== undefined ? item.file_status : item.status;
        const itemOk = isOkStatus(rawStatus) && item.success !== false && !item.error;
        if (itemOk) {
          const urls = this._buildUrlsFromCode(item.filecode || item.file_code);
          if (urls) return urls;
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
        const err = new Error(`Vidmoly Upload abgelehnt: ${rejectMsg}`);
        if (Number.isFinite(numStatus) && numStatus >= 400) {
          err.httpStatus = numStatus;
        }
        if (numStatus === 507 || isStorageExhaustedMessage(rejectMsg)) {
          err.storageFull = true;
          err.accountError = true;
        } else if ((Number.isFinite(numStatus) && numStatus >= 500) || numStatus === 408) {
          err.transientNetwork = true;
        } else if (
          [401, 403, 429].includes(numStatus)
          || /unauthori[sz]ed|not authorized|forbidden|wrong auth|invalid (?:session|credentials|token|login|key|api[- ]?key)|session (?:expired|invalid|abgelaufen)|not logged in|rate[- ]?limit|too many requests|account (?:banned|suspended|disabled|gesperrt|deaktiviert)|upload.*disabled|otp/i.test(rejectMsg)
        ) {
          err.accountError = true;
        } else if (
          numStatus === 413
          || numStatus === 422
          || /invalid (?:file|format|video|codec|container|extension|media)|unsupported|corrupt|too large|file size|size limit|format|duplicate/i.test(rejectMsg)
        ) {
          err.fileRejected = true;
        } else {
          err.transientNetwork = true;
        }
        if (!err.storageFull && !err.accountError && !err.fileRejected) {
          const recovered = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal);
          if (signal && signal.aborted) throw abortError(signal);
          if (recovered) return recovered;
        }
        throw err;
      }
    }

    try {
      return this._parseUploadResult(resultHtml);
    } catch (primaryErr) {
      if (primaryErr && (primaryErr.storageFull || primaryErr.accountError || primaryErr.ipBlacklisted)) {
        throw primaryErr;
      }
      const fallback = await this._resolveUploadedFileFromVmApi(fileName, baselineCodes, signal);
      if (signal && signal.aborted) throw abortError(signal);
      if (fallback) return fallback;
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
    if (!file || !file.file_code) return -1;
    const expectedBase = this._normalizeTitle(expectedTitle);
    const expectedAlt = expectedTranslit
      ? this._normalizeTitleTranslit(expectedTranslit)
      : this._normalizeTitleTranslit(expectedTitle);
    const expectedForms = expectedBase && expectedAlt && expectedBase !== expectedAlt
      ? [expectedBase, expectedAlt]
      : (expectedBase ? [expectedBase] : (expectedAlt ? [expectedAlt] : []));
    if (!expectedForms.length) return 0;

    const rawCandidate = file.full_title || file.title_txt || '';
    const titleBase = this._normalizeTitle(rawCandidate);
    const titleAlt = this._normalizeTitleTranslit(rawCandidate);
    const titleForms = titleBase && titleAlt && titleBase !== titleAlt
      ? [titleBase, titleAlt]
      : (titleBase ? [titleBase] : (titleAlt ? [titleAlt] : []));
    if (!titleForms.length) return -1;

    let best = 0;
    for (const expected of expectedForms) {
      for (const title of titleForms) {
        if (title === expected) return 120;
        if (expected.length >= 60 && expected.startsWith(title) && title.length >= 40) {
          if (110 > best) best = 110;
        } else if (title.startsWith(expected) || expected.startsWith(title)) {
          if (90 > best) best = 90;
        } else if (title.includes(expected) || expected.includes(title)) {
          if (70 > best) best = 70;
        }
      }
    }
    return best;
  }

  _buildUrlsFromCode(fileCode) {
    const code = String(fileCode || '').trim();
    if (!code || !VALID_FILE_CODE_RE.test(code)) return null;

    return {
      download_url: `${BASE_URL}/w/${code}`,
      embed_url: `${BASE_URL}/embed-${code}.html`,
      file_code: code
    };
  }

  async _captureVmFileCodes(signal) {
    try {
      const files = await this._fetchVmList(signal);
      return new Set(
        files
          .map((f) => String(f.file_code || '').trim())
          .filter(Boolean)
      );
    } catch (err) {
      if (signal && signal.aborted) throw err;
      return null;
    }
  }

  async _fetchVmList(signal) {
    const params = new URLSearchParams({
      op: 'vm',
      api: 'list',
      page: '1',
      per: '100',
      sort: 'date',
      order: 'desc',
      fld_id: '0'
    });

    const res = await this._fetch(`${BASE_URL}/?${params.toString()}`, signal ? { signal } : {});
    const body = await readFetchResponseText(res);

    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error('Vidmoly VM API lieferte kein JSON');
    }

    if (!payload || !Array.isArray(payload.files)) return [];
    return payload.files;
  }

  async _resolveUploadedFileFromVmApi(fileName, baselineCodes, signal) {
    if (!(baselineCodes instanceof Set)) return null;
    const rawExpected = path.parse(fileName).name;
    const expectedTitle = this._normalizeTitle(rawExpected);
    const expectedTranslit = this._normalizeTitleTranslit(rawExpected);
    if (!expectedTitle && !expectedTranslit) return null;

    for (let attempt = 0; attempt < RESULT_POLL_ATTEMPTS; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);

      let files = [];
      try {
        files = await this._fetchVmList(signal);
      } catch (err) {
        if (signal && signal.aborted) throw err;
        files = [];
      }

      const newFiles = files.filter((f) => {
        if (!f || typeof f.file_code !== 'string') return false;
        const code = f.file_code.trim();
        return Boolean(code) && !baselineCodes.has(code);
      });

      if (newFiles.length > 0) {
        let best = null;
        let bestScore = -1;

        for (const file of newFiles) {
          const score = this._scoreVmCandidate(file, expectedTitle, expectedTranslit);
          if (score > bestScore) {
            bestScore = score;
            best = file;
          }
        }

        if (best && bestScore >= 110) {
          return this._buildUrlsFromCode(best.file_code);
        }
      }

      if (attempt < RESULT_POLL_ATTEMPTS - 1) {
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

  _parseUploadResult(html) {
    this._checkPolicyError(null, html);
    let download_url = null;
    let embed_url = null;
    let file_code = null;

    const fieldRe = /<(input|textarea)\b([^>]*)>([^<]*)/gi;
    let fieldMatch;
    while ((fieldMatch = fieldRe.exec(html)) !== null) {
      const attrs = fieldMatch[2] || '';
      if (!/\bname=["']fn["']/i.test(attrs)) continue;
      const valMatch = attrs.match(/\bvalue=["']([^"']+)["']/i);
      const codeFromFn = (valMatch ? valMatch[1] : fieldMatch[3] || '').trim();
      if (/^[a-z0-9]{8,16}$/i.test(codeFromFn)) {
        file_code = codeFromFn;
        break;
      }
    }

    if (!file_code) {
      const fnAltMatch = html.match(/(?:^|[?&])fn=([a-z0-9]{8,16})(?:&|$)/i);
      if (fnAltMatch) file_code = fnAltMatch[1];
    }

    const linkPatterns = [
      /https?:\/\/vidmoly\.[a-z]+\/w\/[a-z0-9]{12}/gi,
      /https?:\/\/vidmoly\.[a-z]+\/embed-[a-z0-9]{12}[^\s"'<>]*/gi,
      /https?:\/\/vidmoly\.[a-z]+\/[a-z0-9]{12}\.html/gi
    ];

    for (const pattern of linkPatterns) {
      const matches = html.match(pattern);
      if (matches) {
        for (const url of matches) {
          if (url.includes('/embed-') || url.includes('/embed/')) {
            if (!embed_url) embed_url = url;
          } else if (!download_url) {
            download_url = url;
          }
        }
      }
    }

    const codeSource = download_url || embed_url || '';
    const codeMatch = codeSource.match(/\/w\/([a-z0-9]{12})/i)
      || codeSource.match(/embed-([a-z0-9]{12})/i)
      || codeSource.match(/\/([a-z0-9]{12})\.html/i);
    if (codeMatch) {
      file_code = codeMatch[1];
    }

    if (!download_url) {
      const inputMatch = html.match(/<(?:input|textarea)\b[^>]*\bvalue=["'](https?:\/\/vidmoly\.[a-z]+\/(?:w\/[a-z0-9]{12}|embed-[a-z0-9]{12}[^"']*|[a-z0-9]{12}\.html))["']/i);
      if (inputMatch) {
        download_url = inputMatch[1];
        const code = download_url.match(/\/w\/([a-z0-9]{12})/i)
          || download_url.match(/embed-([a-z0-9]{12})/i)
          || download_url.match(/\/([a-z0-9]{12})\.html/i);
        if (code) file_code = code[1];
      }
    }

    if (!file_code) {
      const codeInPage = html.match(/filecode['":\s]+['"]?([a-z0-9]{12})['"]?/i)
        || html.match(/file_code['":\s]+['"]?([a-z0-9]{12})['"]?/i);
      if (codeInPage) file_code = codeInPage[1];
    }

    if (file_code && !download_url) {
      download_url = `${BASE_URL}/w/${file_code}`;
    }
    if (file_code && !embed_url) {
      embed_url = `${BASE_URL}/embed-${file_code}.html`;
    }

    if (!download_url && !file_code) {
      const errMatch = html.match(/class=["']err["'][^>]*>([^<]+)/i);
      const errMsg = errMatch ? errMatch[1].trim() : 'Kein Download-Link gefunden';
      const err = new Error(`Vidmoly Upload-Ergebnis: ${errMsg}`);
      if (isStorageExhaustedMessage(errMsg)) {
        err.storageFull = true;
        err.accountError = true;
      }
      throw err;
    }

    return { download_url, embed_url, file_code };
  }
}

module.exports = VidmolyUploader;
