const fs = require('fs');
const { statUploadFile, readUploadFile } = require('./upload-file-io');
const path = require('path');
const crypto = require('crypto');
const { request } = require('undici');

const BASE_URL = 'https://doodstream.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UPLOAD_TIMEOUT = 1800000; // 30 min

// Cap doodstream's per-hoster debug log alongside the main log files so
// dev-mode sessions don't accumulate gigabytes of upload trace.
const { maybeRotateLogFileAsync } = require('./log-rotation');
const _DOODSTREAM_LOG_MAX_BYTES = 10 * 1024 * 1024;
const _DOODSTREAM_LOG_MAX_BACKUPS = 1;

// Resolve the log path at write-time. In a packaged build __dirname lives
// inside app.asar (read-only) — writing there fails silently and we lose every
// production trace. Prefer Electron's writable userData dir, fall back to the
// repo root only when running outside Electron (tests / plain node).
function _doodstreamLogPath() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'doodstream-debug.log');
    }
  } catch { /* not running under Electron */ }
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
      cookies: this.cookies,
      sessId: this.sessId,
      apiKey: this.apiKey
    });
  }

  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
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
    const seen = new Set();
    for (let cur = err; cur && !seen.has(cur) && seen.size < 6; cur = cur.cause) {
      seen.add(cur);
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
      ) {
        return true;
      }
      const msg = String(cur.message || '');
      if (/fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket hang up|other side closed|network|timeout/i.test(msg)) {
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
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        this.cookies.set(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
      }
    }
  }

  async _fetch(url, opts = {}, _redirectCount = 0) {
    if (opts.allowedOrigin && new URL(url).origin !== opts.allowedOrigin) {
      throw new Error('Doodstream Login: Unerwartetes Weiterleitungsziel');
    }
    const MAX_REDIRECTS = 10;
    const headers = {
      'User-Agent': USER_AGENT,
      ...(opts.headers || {})
    };
    if (this.cookies.size > 0) {
      headers['Cookie'] = this._cookieHeader();
    }

    // The small discovery/result requests that bookend a multi-minute upload
    // occasionally hit a transient blip ("fetch failed", ECONNRESET, a hung TLS
    // handshake). A blip here shouldn't throw away the whole upload, so retry a
    // few times with short backoff. Each attempt gets its own 20s timeout —
    // Node's fetch has none by default, and a hung socket would otherwise stall
    // the attempt for minutes. The big file upload (undici) is retried at the
    // upload-manager level, not here.
    let res;
    for (let attempt = 1; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(20000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
      try {
        res = await fetch(url, { ...opts, headers, redirect: 'manual', signal });
        break;
      } catch (err) {
        if (opts.signal && opts.signal.aborted) throw err; // caller abort: don't retry
        if (attempt >= 3) throw err;
        _debugLog(`_fetch transient (${attempt}/3) ${new URL(url).origin}: retry`);
        await this._sleep(400 * attempt, opts.signal);
      }
    }

    this._parseCookiesFromHeaders(res.headers);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      try { await res.text(); } catch {}
      if (_redirectCount >= MAX_REDIRECTS) throw new Error('Zu viele Redirects');
      const location = res.headers.get('location');
      if (location) {
        const nextUrl = new URL(location, url).href;
        return this._fetch(nextUrl, { ...opts, method: 'GET', body: undefined }, _redirectCount + 1);
      }
    }

    return res;
  }

  async login(username, password, otp, signal) {
    if (!otp || this.cookies.size === 0) {
      const homeRes = await this._fetch(BASE_URL, signal ? { signal } : {});
      await homeRes.text();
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
    let res;
    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const timeoutSignal = AbortSignal.timeout(20000);
      const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        res = await fetch(loginUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: reqSignal
        });
        if (res.status >= 500 && res.status < 600 && attempt < 3) {
          try { await res.text(); } catch {}
          _debugLog(`login transient HTTP ${res.status} (${attempt}/3): retry`);
          await this._sleep(400 * attempt, signal);
          continue;
        }
        break;
      } catch (err) {
        if (signal && signal.aborted) throw err;
        const isTransient = this._isTransientLoginError(err);
        if (!isTransient || attempt >= 3) {
          if (isTransient && err && typeof err === 'object') err.transientNetwork = true;
          throw err;
        }
        _debugLog(`login transient (${attempt}/3): retry`);
        await this._sleep(400 * attempt, signal);
      }
    }

    this._parseCookiesFromHeaders(res.headers);
    let loginRedirect = '';

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      try { await res.text(); } catch {}
      loginRedirect = res.headers.get('location') || '';
    } else {
      const body = await res.text();
      let json;
      try { json = JSON.parse(body); } catch { json = null; }

      if (json && ['success', 'redirect'].includes(json.status)) {
        if (json.status === 'redirect') loginRedirect = json.message || '';
      } else if (json && (json.status === 'otp_sent' || (json.message && /otp|verification code/i.test(json.message)))) {
        const err = new Error(`Doodstream Login: ${json.message || 'OTP erforderlich'}`);
        err.otpRequired = true;
        throw err;
      } else if (json && json.status === 'fail') {
        throw new Error(`Doodstream Login: ${json.message || 'Login fehlgeschlagen'}`);
      } else if (res.status === 200 && this._isAuthenticatedPage(body)) {
        this.sessId = this._findSessId(body);
        return;
      } else {
        const msg = (json && json.message) || (res.status >= 500 ? `HTTP ${res.status}` : 'Login fehlgeschlagen');
        const err = new Error(`Doodstream Login: ${msg}`);
        if (res.status >= 500) err.transientNetwork = true;
        throw err;
      }
    }

    if (loginRedirect) {
      const target = new URL(loginRedirect, BASE_URL);
      if (target.origin !== BASE_URL || target.username || target.password) {
        throw new Error('Doodstream Login: Unerwartetes Weiterleitungsziel');
      }
      const landing = await this._fetch(target.href, signal ? { allowedOrigin: BASE_URL, signal } : { allowedOrigin: BASE_URL });
      const landingHtml = await landing.text();
      this._diagnoseSessionPage('landing', landing, landingHtml);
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
    const html = await res.text();
    this._diagnoseSessionPage('upload', res, html);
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
      if (res.status >= 500 || res.status === 408) error.transientNetwork = true;
      else error.accountError = true;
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
    const routes = new Set();
    for (const match of html.matchAll(/\bhref=["']([^"']+)["']/gi)) {
      try {
        const url = new URL(match[1].replace(/&amp;/g, '&'), BASE_URL);
        if (url.origin !== BASE_URL) continue;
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
    })}`, true);
  }

  /**
   * Get upload server URL from web interface
   */
  async _getUploadServer() {
    // Use the standard upload server endpoint
    const res = await this._fetch(BASE_URL + '/?op=upload_get_srv', {
      headers: {
        'Referer': BASE_URL + '/?op=upload',
        'X-Requested-With': 'XMLHttpRequest'
      }
    });
    const text = await res.text();
    const ctype = (res.headers && res.headers.get) ? (res.headers.get('content-type') || '') : '';
    _debugLog(`upload_get_srv: status=${res.status} ctype=${ctype} body(800)=${(text || '').slice(0, 800)}`);
    let json;
    try { json = JSON.parse(text); } catch { json = null; }

    if (json && (json.status === 'fail' || json.success === false)) {
      const error = new Error(`Doodstream Upload: ${json.message || json.msg || 'No servers available for uploads'}`);
      error.hosterTransient = /no servers|unavailable|temporar/i.test(error.message);
      throw error;
    }

    if (!json && /temporarily unavailable|no servers available/i.test(text || '')) {
      const snippet = String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
      const error = new Error(`Doodstream Upload: ${snippet || 'Upload server temporarily unavailable'}`);
      error.hosterTransient = true;
      throw error;
    }

    if (json && json.result && /^https?:\/\//i.test(json.result)) {
      return json.result;
    }
    if (json && json.server && /^https?:\/\//i.test(json.server.srv_url || '') && json.server.disk_id !== undefined) {
      const server = String(json.server.srv_url).replace(/\/$/, '');
      const diskId = encodeURIComponent(String(json.server.disk_id));
      return `${server}/upload/${diskId}?t=${Date.now()}`;
    }

    // Fallback: try fetching from upload page HTML
    const pageRes = await this._fetch(BASE_URL + '/?op=upload');
    const html = await pageRes.text();

    // Current doodstream format: the upload server is the action of the
    // multipart upload form, e.g.
    //   <form name="file" enctype="multipart/form-data"
    //         action="https://xxx.cloudatacdn.com/upload/01?SESSID" ...>
    //   <input type="hidden" name="sess_id" value="SESSID">
    // The node is assigned per page-load and the action carries a session token
    // in its query string that matches the page's hidden sess_id. We refresh
    // this.sessId from THIS page so the multipart sess_id field matches the node
    // URL — login-time and node tokens otherwise diverge and the upload comes
    // back with an empty filecode.
    const actionMatch = html.match(/action=["'](https?:\/\/[^"']+\/upload\/[^"']*)["']/i);
    if (actionMatch) {
      const url = actionMatch[1].replace(/&amp;/g, '&'); // un-escape HTML entities in query
      const freshSess = this._findSessId(html);
      if (freshSess) {
        this.sessId = freshSess;
      } else {
        _debugLog('upload_server: form action found but no sess_id on page; keeping existing sessId');
      }
      // Capture the form's real fields so upload() submits exactly what the
      // browser would (file_title, submit_btn, …) instead of stale hardcoded ones.
      this._uploadFormFields = this._parseUploadFormFields(html);
      _debugLog(`upload_server: using form action node=${url} sess=${this.sessId} fields=${Object.keys(this._uploadFormFields).join(',')}`);
      return url;
    }

    // Legacy fallback: srv_url JS variable (older doodstream theme).
    const srvMatch = html.match(/srv_url['":\s]+['"]?(https?:\/\/[^'">\s]+)['"]?/i);
    if (srvMatch) return srvMatch[1];

    // No upload server could be extracted. We MUST NOT silently fall back to a
    // hardcoded node: that node is stale and accepts the bytes but returns an
    // empty form (no filecode) — so the user wastes ~90s uploading 95 MB into a
    // dead end and gets a cryptic "kein Filecode" 90s later. Fail fast and put
    // the raw responses in the error so the real format change is diagnosable.
    const urlHints = (html.match(/https?:\/\/[^'">\s]+/g) || []).slice(0, 4).join(' , ');
    _debugLog(`upload_server: NO SERVER. upload-page html(2000)=${(html || '').slice(0, 2000)}`);
    throw new Error(
      `Doodstream: konnte Upload-Server nicht ermitteln (Endpoint geändert?). ` +
      `op=upload_get_srv status=${res.status} ctype=${ctype} body=${(text || '').slice(0, 300)} ` +
      `| upload-page URL-Treffer: ${urlHints || 'keine'}`
    );
  }

  /**
   * Replicate the non-file fields of doodstream's CURRENT upload form so our
   * POST matches what the browser actually submits. Doodstream dropped the old
   * `utype` field and added file_title / fakefilepc / submit_btn; submitting a
   * stale/incomplete field set can make the node accept the bytes but skip
   * registration (→ empty result form). We parse the live form rather than
   * hardcode, so we track whatever fields doodstream uses now. The file input
   * (type=file) is excluded — the file is streamed separately.
   */
  _parseUploadFormFields(html) {
    const fields = {};
    if (!html) return fields;
    // Narrow to the upload form (its action points at a /upload/ node).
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

  /**
   * Upload file using web session
   */
  async upload(filePath, progressCb, signal, throttle) {
    const fileName = path.basename(filePath);
    const fileSize = (await statUploadFile(filePath)).size;

    // Get upload server
    const uploadUrl = await this._getUploadServer();
    if (!this.sessId) await this._extractSessId();
    // Remember which CDN node handled this upload so a later parse failure can
    // report it — failures sometimes correlate with a specific node.
    this._lastUploadUrl = uploadUrl;

    // Build multipart form
    const boundary = `----WebKitFormBoundary${crypto.randomBytes(16).toString('hex')}`;

    // Build form parts. Submit the live form's fields (parsed in
    // _getUploadServer) so our POST matches the browser; merge in sess_id (the
    // fresh node token) and keep utype=reg as a harmless compatibility extra.
    // Falls back to the minimal known-good set if the form wasn't parsed.
    const formFields = { utype: 'reg', ...(this._uploadFormFields || {}) };
    formFields.sess_id = this.sessId;
    let preamble = '';
    for (const [name, value] of Object.entries(formFields)) {
      preamble += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    }
    const safeFileName = fileName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    preamble += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`;

    const epilogue = `\r\n--${boundary}--\r\n`;
    const preambleBuf = Buffer.from(preamble, 'utf-8');
    const epilogueBuf = Buffer.from(epilogue, 'utf-8');
    const totalSize = preambleBuf.length + fileSize + epilogueBuf.length;

    let bytesRead = 0;
    const attempt = new AbortController();
    const uploadSignal = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;

    async function* generate() {
      yield preambleBuf;
      for await (const chunk of readUploadFile(filePath, uploadSignal)) {
        uploadSignal.throwIfAborted();
        if (throttle) await throttle.consume(chunk.length, uploadSignal);
        uploadSignal.throwIfAborted();
        bytesRead += chunk.length;
        yield chunk;
        if (progressCb) progressCb(bytesRead, fileSize);
      }
      yield epilogueBuf;
    }

    try {
      let uploadRes;
      try {
        uploadRes = await request(uploadUrl, {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(totalSize),
            'User-Agent': USER_AGENT,
            'Cookie': this._cookieHeader()
          },
          body: generate(),
          signal: uploadSignal,
          bodyTimeout: UPLOAD_TIMEOUT,
          headersTimeout: UPLOAD_TIMEOUT
        });
      } catch (err) {
        const mb = Math.round(bytesRead / 1048576);
        const node = new URL(uploadUrl).hostname;
        const error = new Error(`Doodstream Upload-POST (${mb} MB an ${node}): ${err && err.message ? err.message : err}`, { cause: err });
        if (err?.code) error.code = err.code;
        throw error;
      }

      const statusCode = uploadRes.statusCode;
      _debugLog(`Upload response status: ${statusCode}`);

      // Handle redirects from upload server (undici doesn't follow them)
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        const location = uploadRes.headers['location'];
        try { await uploadRes.body.text(); } catch {}
        _debugLog(`Upload redirect to: ${location}`);
        if (location) {
          return this._handleUploadResult(location);
        }
      }

      const resText = await uploadRes.body.text();
      _debugLog(`Upload response body (first 500): ${resText.slice(0, 500)}`);

      if (statusCode >= 400) {
        let payload;
        try { payload = JSON.parse(resText); } catch {}
        const msg = payload && payload.msg ? payload.msg : resText.slice(0, 200);
        throw new Error(`Doodstream Upload HTTP ${statusCode}: ${msg}`);
      }

      return await this._parseUploadResponse(resText);
    } finally {
      attempt.abort();
    }
  }

  /**
   * Follow a redirect URL from upload server and extract filecode
   */
  async _handleUploadResult(url) {
    _debugLog(`Following upload result URL: ${url}`);
    const res = await this._fetch(url);
    const html = await res.text();
    _debugLog(`Result page (first 500): ${html.slice(0, 500)}`);
    return this._parseUploadResponse(html);
  }

  /**
   * Extract hidden form fields from HTML (handles various attribute orders)
   */
  _extractHiddenFields(html) {
    const fields = {};
    // Textarea fields: <textarea name="op">upload_result</textarea>
    const ta = /<textarea[^>]*name=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/textarea>/gi;
    let m;
    while ((m = ta.exec(html)) !== null) fields[m[1]] = m[2].trim();
    // Input hidden fields
    const p1 = /<input[^>]*type=['"]hidden['"][^>]*name=['"]([^'"]+)['"][^>]*value=['"]([^'"]*)['"]/gi;
    while ((m = p1.exec(html)) !== null) { if (!fields[m[1]]) fields[m[1]] = m[2]; }
    const p2 = /<input[^>]*name=['"]([^'"]+)['"][^>]*value=['"]([^'"]*)['"]/gi;
    while ((m = p2.exec(html)) !== null) { if (!fields[m[1]]) fields[m[1]] = m[2]; }
    const p3 = /<input[^>]*value=['"]([^'"]*)['"]\s[^>]*name=['"]([^'"]+)['"]/gi;
    while ((m = p3.exec(html)) !== null) { if (!fields[m[2]]) fields[m[2]] = m[1]; }
    return fields;
  }

  /**
   * Parse filecode from upload server response (JSON or HTML)
   */
  async _parseUploadResponse(resText) {
    // 1. Try JSON
    let payload;
    try { payload = JSON.parse(resText); } catch {}

    if (payload) {
      return this._extractFromJson(payload);
    }

    // 2. Try filecode directly in HTML
    const code = this._findFilecodeInHtml(resText);
    if (code) {
      _debugLog(`Found filecode in HTML: ${code}`);
      return this._buildResult(code);
    }

    // 3. Parse HTML form (XFileSharing two-step upload)
    const hiddenFields = this._extractHiddenFields(resText);
    _debugLog(`Hidden fields: ${JSON.stringify(hiddenFields)}`);

    // Check if filecode is already in hidden fields
    const fnCode = hiddenFields.fn || hiddenFields.filecode || hiddenFields.file_code;
    if (fnCode && fnCode.length >= 8) {
      _debugLog(`Filecode from hidden field 'fn': ${fnCode}`);
      // We still need to submit the form so doodstream registers the file
      // But the filecode is the 'fn' value
    }

    // XFileSharing standard: form with op=upload_result, fn, st
    // Always submit to doodstream.com, not to CDN
    if (hiddenFields.fn || hiddenFields.op === 'upload_result') {
      // Ensure op=upload_result is set
      if (!hiddenFields.op) hiddenFields.op = 'upload_result';

      _debugLog(`Submitting upload_result to ${BASE_URL}/ with fields: ${JSON.stringify(hiddenFields)}`);
      const formData = new URLSearchParams(hiddenFields);
      let followText = '';
      try {
        const followRes = await this._fetch(BASE_URL + '/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Referer': BASE_URL + '/'
          },
          body: formData.toString()
        });
        followText = await followRes.text();
      } catch (err) {
        // The file already uploaded to the CDN; this POST only registers it on
        // doodstream's side. If it fails transiently (even after _fetch's own
        // retries) but we already hold the filecode, the upload succeeded from
        // the user's view — return it rather than discarding a done upload.
        if (fnCode && fnCode.length >= 8) {
          _debugLog(`upload_result submit failed (${err && err.message}); using fn ${fnCode}`);
          return this._buildResult(fnCode);
        }
        throw err;
      }
      _debugLog(`upload_result response (first 500): ${followText.slice(0, 500)}`);

      // Try to find filecode in result page
      const resultCode = this._findFilecodeInHtml(followText);
      if (resultCode) {
        return this._buildResult(resultCode);
      }

      // If we had fn from hidden fields, use that as filecode
      if (fnCode && fnCode.length >= 8) {
        return this._buildResult(fnCode);
      }

      // Try download URL pattern in result page
      const dlMatch = followText.match(/https?:\/\/[a-z0-9.]+\/d\/([a-zA-Z0-9]+)/i);
      if (dlMatch) {
        return this._buildResult(dlMatch[1]);
      }

      // No filecode anywhere. Surface WHY: XFileSharing puts the real reason
      // in the `st` field (anything other than "OK" means the backend refused
      // the file — copyright/hash match, duplicate, size, quota, …). The
      // download link being empty while the page structure is unchanged points
      // at doodstream's backend, not at a parsing bug on our side.
      const st = hiddenFields.st || '';
      const fnInfo = fnCode ? `"${fnCode}"(len ${fnCode.length})` : 'fehlt/leer';
      const node = this._lastUploadUrl || '?';
      _debugLog(`No filecode. st=${st} fn=${fnInfo} node=${node} CDN-body=${(resText || '').slice(0, 400)}`);
      if (st && st !== 'OK') {
        throw new Error(`Doodstream lehnt Datei ab (Server-Status: ${st}). CDN=${node}`);
      }
      // Empty form (no fn, no st) is a doodstream-side processing flake — same
      // account + same file works on a later attempt. Tag it explicitly so the
      // upload-manager classifies this as a hoster-transient error and does NOT
      // blacklist the account (otherwise one of these flakes poisons the whole
      // session and later batches hit `pre-job-swap-blocked` for no fault of
      // the account). The flag is the primary signal; the message text is a
      // belt-and-suspenders regex fallback in the classifier.
      const emptyLinkErr = new Error(`Doodstream Upload: kein Filecode — Server gab leeren Link zurück (st=${st || '?'}, fn=${fnInfo}, CDN=${node}). CDN-Antwort: ${(resText || '').slice(0, 200)}`);
      emptyLinkErr.hosterTransient = true;
      throw emptyLinkErr;
    }

    // 4. Fallback: follow form action as-is (for non-XFS forms)
    const formAction = resText.match(/<form[^>]*action=['"]([^'"]+)['"]/i);
    if (formAction) {
      _debugLog(`Fallback: following form action ${formAction[1]}`);
      const formData = new URLSearchParams(hiddenFields);
      const followRes = await this._fetch(formAction[1], {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': BASE_URL + '/'
        },
        body: formData.toString()
      });
      const followText = await followRes.text();
      _debugLog(`Fallback response (first 500): ${followText.slice(0, 500)}`);

      const fallbackCode = this._findFilecodeInHtml(followText);
      if (fallbackCode) return this._buildResult(fallbackCode);

      // Check if fn was in original hidden fields
      if (fnCode && fnCode.length >= 8) return this._buildResult(fnCode);

      throw new Error(`Doodstream Upload: Redirect-Antwort ungültig (${followText.slice(0, 150)})`);
    }

    throw new Error(`Doodstream Upload: Keine gültige Antwort (Body: ${resText.slice(0, 150)})`);
  }

  /**
   * Search for filecode patterns in HTML
   */
  _findFilecodeInHtml(html) {
    // filecode: "xxx" or filecode = "xxx"
    const m1 = html.match(/filecode['":\s]+['"]([a-zA-Z0-9]{8,})['"]/i);
    if (m1) return m1[1];
    // file_code: "xxx"
    const m2 = html.match(/file_code['":\s]+['"]([a-zA-Z0-9]{8,})['"]/i);
    if (m2) return m2[1];
    // Download URL pattern: /d/FILECODE
    const m3 = html.match(/\/d\/([a-zA-Z0-9]{8,})/);
    if (m3) return m3[1];
    return null;
  }

  /**
   * Extract result from JSON payload
   */
  _extractFromJson(payload) {
    if (payload.status && Number(payload.status) !== 200 && payload.msg) {
      throw new Error(`Doodstream Upload: ${payload.msg}`);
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

    const fileCode = item.filecode || item.file_code || '';
    return {
      download_url: item.download_url || item.protected_dl || (fileCode ? `https://doodstream.com/d/${fileCode}` : null),
      embed_url: item.protected_embed || (fileCode ? `https://doodstream.com/e/${fileCode}` : null),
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

  /**
   * Pull candidate API-key tokens out of a logged-in settings page. We do NOT
   * rely on knowing doodstream's exact (cookie-gated, unseen) settings DOM —
   * instead we gather every plausible long token from form-field values and
   * element contents, ranked so tokens near an "api" mention are tried first.
   * The caller validates each against the official API, so a wrong guess is
   * harmless (it just fails validation). Returned newest-/most-likely-first.
   */
  _extractApiKeyCandidates(html) {
    if (!html) return [];
    const cands = new Set();
    const patterns = [
      /value=["']([A-Za-z0-9]{20,})["']/gi,                                  // <input value="KEY">
      /<(?:textarea|code|span|pre|input)[^>]*>\s*([A-Za-z0-9]{20,})\s*</gi,   // <textarea>KEY</textarea>
      /\b(?:api[_-]?key|apikey)\b["':\s=>]*["']?([A-Za-z0-9]{20,})/gi         // api_key: "KEY"
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(html)) !== null) cands.add(m[1]);
    }
    // Rank tokens whose preceding context mentions "api" ahead of the rest.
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
      const json = await res.json().catch(() => null);
      return !!(json && Number(json.status) === 200);
    } catch {
      return false;
    }
  }

  async deriveApiKey(signal) {
    if (this.apiKey) return this.apiKey;
    let html = '';
    for (const page of ['/settings', '/?op=my_account', '/?op=profile']) {
      if (signal && signal.aborted) return null;
      try {
        const res = await this._fetch(BASE_URL + page, signal ? { signal } : {});
        const text = await res.text();
        this._diagnoseSessionPage('settings', res, text);
        if (text && /api[\s_-]?key/i.test(text)) { html = text; break; }
        if (text && !html) html = text;
      } catch {}
    }
    const candidates = this._extractApiKeyCandidates(html);
    for (const key of candidates.slice(0, 15)) {
      if (signal && signal.aborted) return null;
      if (await this._validateApiKey(key, signal)) {
        this.apiKey = key;
        _debugLog('api-key derive: account API verification succeeded', true);
        return key;
      }
    }
    _debugLog(`api-key derive: ${candidates.length} candidate(s), none validated`, true);
    return null;
  }
}

module.exports = DoodstreamUploader;
module.exports.setDebugVerbose = setDebugVerbose;
