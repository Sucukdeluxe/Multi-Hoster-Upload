const fs = require('fs');
const { statUploadFile, readUploadFile } = require('./upload-file-io');
const path = require('path');
const crypto = require('crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { request, Agent } = require('undici');
const { uploadViaLease } = require('./clouddrop-lease');
const { version: APP_VERSION } = require('../package.json');

const BASE_URL = 'https://clouddrop.cc';
const API_BASE = `${BASE_URL}/api/cloud`;
const CHUNK_UPLOAD_BASE = 'https://upload.clouddrop.cc/api/cloud';
const USER_AGENT = 'multi-hoster-uploader/1.0';

const SIMPLE_UPLOAD_LIMIT = 16 * 1024 * 1024;
const CHUNK_SIZE = 16 * 1024 * 1024;
const MIN_CHUNK_SIZE = 64 * 1024;
const MAX_CHUNK_SIZE = 128 * 1024 * 1024;
const HASH_SLICE_BYTES = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const MAX_LEASE_CACHE_ENTRIES = 128;
const INIT_TIMEOUT = 60_000;
const CHUNK_TIMEOUT = 30 * 60_000;
const COMPLETE_TIMEOUT = 5 * 60_000;
const SIMPLE_UPLOAD_TIMEOUT = 30 * 60_000;
const STATUS_TIMEOUT = 60_000;
const JOB_POLL_TIMEOUT = 60_000;

const RETRY_WINDOW_MS = 10 * 60_000;
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 60_000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504, 507]);
const RETRYABLE_CHUNK_CODES = new Set(['CHUNK_IN_PROGRESS', 'CHUNK_HASH_MISMATCH', 'CHUNK_INCOMPLETE']);
const TICKET_CODES = new Set(['TICKET_EXPIRED', 'TICKET_INVALID']);
const RESTART_CODES = new Set(['UPLOAD_SESSION_GONE', 'TICKET_SESSION_MISMATCH', 'EXPRESS_RELAY_REVOKED']);
const MAX_FILE_RESTARTS = 2;
const MAX_TICKET_REFRESHES = 3;
const MAX_MISSING_CHUNK_RESENDS = 3;
const JOB_POLL_INTERVAL_MS = 5_000;
const JOB_POLL_MAX_INTERVAL_MS = 30_000;
const JOB_POLL_ERROR_MAX_DELAY_MS = 60_000;
const JOB_POLL_MAX_MS = 24 * 60 * 60_000;
const EXPRESS_REUPLOAD_ERROR = /^dead:(?:express_[a-z_]+|relay_chunks_missing)$/;
const LEASE_ENABLED_CACHE_MS = 5 * 60_000;
const LEASE_DISABLED_CACHE_MS = 60_000;
const LEASE_FALLBACK_CODES = new Set(['MEGA_LEASE_DISABLED']);
const leaseAvailability = new Map();
const leaseAvailabilityInFlight = new Map();

const clouddropAgent = new Agent({
  connections: 50,
  pipelining: 1,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000
});

function abortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function redactClouddropSecrets(value) {
  return String(value || '')
    .replace(/\bcd_[A-Za-z0-9_-]{6,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(\/ul\/)[A-Za-z0-9_-]{8,}/gi, '$1[redacted]')
    .replace(/([?&](?:token|key|ticket|sess_id|auth|sid)=)[^&\s]+/gi, '$1[redacted]');
}

function resolveChunkSize(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < MIN_CHUNK_SIZE || n > MAX_CHUNK_SIZE) {
    return CHUNK_SIZE;
  }
  return n;
}

async function readFully(fh, buf, length, offset) {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, offset + done);
    if (bytesRead <= 0) {
      throw new Error(`Clouddrop: Datei endet unerwartet bei Byte ${offset + done}`);
    }
    done += bytesRead;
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

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n\0]+/g, ' ').trim();
}

function formatMultipartFilename(fileName) {
  const clean = sanitizeHeaderValue(fileName) || 'upload.bin';
  const quoted = clean.replace(/"/g, '%22');
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `filename="${quoted}"; filename*=UTF-8''${encoded}`;
}

function tagClouddropError(error, status) {
  if (!error || typeof error !== 'object') return error;
  error.status = status;
  if (status === 401 || status === 403 || status === 429) {
    error.accountError = true;
  } else if (status === 413 || status === 422) {
    error.fileRejected = true;
  } else if (status >= 500 || status === 408) {
    error.transientNetwork = true;
  }
  return error;
}

function setLeaseCache(key, entry) {
  if (leaseAvailability.has(key)) leaseAvailability.delete(key);
  leaseAvailability.set(key, entry);
  while (leaseAvailability.size > MAX_LEASE_CACHE_ENTRIES) {
    const oldest = leaseAvailability.keys().next().value;
    leaseAvailability.delete(oldest);
  }
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function isExpressSession(initPayload) {
  return initPayload.completed === true
    || (typeof initPayload.uploadBaseUrl === 'string' && initPayload.uploadBaseUrl !== '');
}

function expressBaseUrl(value) {
  let url = null;
  try { url = new URL(String(value)); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !/(^|\.)clouddrop\.cc$/i.test(url.hostname)) {
    throw new Error('Clouddrop: Ungültige Express-Upload-Adresse');
  }
  return url.href.replace(/\/+$/, '');
}

function retryAfterMs(headers) {
  const raw = headers ? headers['retry-after'] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || String(value).trim() === '') return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(0, ms), RETRY_WINDOW_MS) : 0;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function yieldImmediate() {
  return new Promise(resolve => setImmediate(resolve));
}

async function sha256HexAsync(buffer, signal, fileHash = null) {
  const chunkHash = crypto.createHash('sha256');
  for (let offset = 0; offset < buffer.length; offset += HASH_SLICE_BYTES) {
    if (signal && signal.aborted) throw abortError(signal);
    const slice = buffer.subarray(offset, Math.min(offset + HASH_SLICE_BYTES, buffer.length));
    chunkHash.update(slice);
    if (fileHash) fileHash.update(slice);
    if (offset + HASH_SLICE_BYTES < buffer.length) {
      await yieldImmediate();
    }
  }
  return chunkHash.digest('hex');
}

function shareResult(fileId) {
  return {
    download_url: `${BASE_URL}/share/${fileId}`,
    embed_url: null,
    file_code: fileId
  };
}

function markRestart(error) {
  error.restartFile = true;
  return error;
}

class ClouddropUploader {
  constructor(apiKey, options = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.dispatcher = options.dispatcher || clouddropAgent;
    this.sleep = options.sleep || ((ms, signal) => delay(ms, undefined, { signal }));
    this.now = options.now || Date.now;
    this.leaseOptions = options.leaseOptions || {};
    this.leaseDisabled = options.lease === false || process.env.MHU_CLOUDDROP_LEASE === '0';
  }

  _leaseCacheKey() {
    return sha256Hex(Buffer.from(this.apiKey)).slice(0, 24);
  }

  async _leaseEnabled(signal) {
    if (this.leaseDisabled) return false;
    if (signal && signal.aborted) throw abortError(signal);
    const key = this._leaseCacheKey();
    const cached = leaseAvailability.get(key);
    if (cached && cached.until > this.now()) return cached.enabled;
    let inFlight = leaseAvailabilityInFlight.get(key);
    if (!inFlight) {
      inFlight = (async () => {
        let enabled = false;
        try {
          const res = await request(`${API_BASE}/mega-lease/config`, {
            method: 'GET',
            dispatcher: this.dispatcher,
            headers: this._headers(),
            headersTimeout: 15_000,
            bodyTimeout: 15_000
          });
          const reply = await this._readReply(res);
          enabled = reply.ok && Boolean(reply.payload) && reply.payload.enabled === true;
        } catch {}
        setLeaseCache(key, { enabled, until: this.now() + (enabled ? LEASE_ENABLED_CACHE_MS : LEASE_DISABLED_CACHE_MS) });
        return enabled;
      })();
      leaseAvailabilityInFlight.set(key, inFlight);
      inFlight.finally(() => {
        if (leaseAvailabilityInFlight.get(key) === inFlight) {
          leaseAvailabilityInFlight.delete(key);
        }
      }).catch(() => {});
    }
    return awaitWithSignal(inFlight, signal);
  }

  async _uploadLease(filePath, fileName, fileSize, progressCb, signal, throttle) {
    try {
      return await uploadViaLease({
        apiKey: this.apiKey,
        baseUrl: BASE_URL,
        dispatcher: this.dispatcher,
        userAgent: USER_AGENT,
        filePath,
        fileName,
        fileSize,
        progressCb,
        signal,
        throttle,
        sleep: this.sleep,
        now: this.now,
        options: { appVersion: APP_VERSION, ...this.leaseOptions }
      });
    } catch (error) {
      if (error && (LEASE_FALLBACK_CODES.has(error.code) || error.status === 404) && !error.leaseStarted) {
        setLeaseCache(this._leaseCacheKey(), { enabled: false, until: this.now() + LEASE_DISABLED_CACHE_MS });
        return null;
      }
      if (error && error.leaseFallback) return null;
      throw error;
    }
  }

  _headers(extra) {
    return {
      'Authorization': `Bearer ${this.apiKey}`,
      'User-Agent': USER_AGENT,
      'Accept': 'application/json',
      ...(extra || {})
    };
  }

  async _parseJsonResponse(res) {
    const text = await readBodyText(res.body, res.headers, res.statusCode);
    let payload = null;
    try { payload = text ? JSON.parse(text) : {}; } catch {
      const err = new Error(`Clouddrop: API-Antwort war kein JSON (HTTP ${res.statusCode}): ${redactClouddropSecrets(text).slice(0, 200)}`);
      throw tagClouddropError(err, res.statusCode);
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const rawMsg = redactClouddropSecrets((payload && (payload.error || payload.message)) || `HTTP ${res.statusCode}`);
      const msg = /\b\d{3}\b/.test(rawMsg) ? rawMsg : `${rawMsg} (HTTP ${res.statusCode})`;
      const err = new Error(`Clouddrop: ${msg}`);
      if (payload && typeof payload.code === 'string') err.code = payload.code;
      throw tagClouddropError(err, res.statusCode);
    }
    return payload;
  }

  async _readReply(res) {
    const text = await readBodyText(res.body, res.headers, res.statusCode);
    let payload = null;
    try { payload = text ? JSON.parse(text) : {}; } catch {}
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      headers: res.headers,
      payload: payload && typeof payload === 'object' ? payload : null,
      text
    };
  }

  _replyError(reply) {
    const payload = reply.payload;
    let message;
    if (payload) {
      const raw = redactClouddropSecrets(payload.error || payload.message || `HTTP ${reply.status}`);
      const suffix = reply.status >= 400 && !/\b\d{3}\b/.test(raw) ? ` (HTTP ${reply.status})` : '';
      message = `Clouddrop: ${raw}${suffix}`;
    } else {
      message = `Clouddrop: API-Antwort war kein JSON (HTTP ${reply.status}): ${redactClouddropSecrets(reply.text).slice(0, 200)}`;
    }
    const error = new Error(message);
    if (payload && typeof payload.code === 'string') error.code = payload.code;
    return tagClouddropError(error, reply.status);
  }

  _retryBudget(signal) {
    let firstFailureAt = 0;
    let failures = 0;
    return async (error, minimumDelayMs = 0) => {
      if (signal && signal.aborted) throw error;
      const now = this.now();
      if (!firstFailureAt) firstFailureAt = now;
      if (now - firstFailureAt >= RETRY_WINDOW_MS) {
        if (!error.accountError && !error.fileRejected) error.transientNetwork = true;
        throw error;
      }
      const backoff = Math.min(RETRY_BASE_DELAY_MS * 2 ** failures, RETRY_MAX_DELAY_MS);
      failures += 1;
      await this.sleep(Math.max(backoff, minimumDelayMs), signal);
    };
  }

  async upload(filePath, progressCb, signal, throttle) {
    if (!this.apiKey) throw new Error('Clouddrop: API-Key fehlt');
    const fileName = path.basename(filePath);
    let fileSize = 0;
    try { fileSize = (await statUploadFile(filePath)).size; }
    catch { throw new Error(`Clouddrop: Datei nicht lesbar: ${fileName}`); }
    if (fileSize <= 0) throw new Error('Clouddrop: Datei ist leer');

    if (fileSize <= SIMPLE_UPLOAD_LIMIT) {
      return shareResult(await this._uploadSimple(filePath, fileName, fileSize, progressCb, signal, throttle));
    }
    if (await this._leaseEnabled(signal)) {
      const fileId = await this._uploadLease(filePath, fileName, fileSize, progressCb, signal, throttle);
      if (fileId) return shareResult(fileId);
    }
    const outcome = await this._uploadChunked(filePath, fileName, fileSize, progressCb, signal, throttle);
    return typeof outcome === 'string' ? shareResult(outcome) : outcome;
  }

  async _uploadSimple(filePath, fileName, fileSize, progressCb, signal, throttle) {
    const retry = this._retryBudget(signal);
    const filenameDisposition = formatMultipartFilename(fileName);
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      const boundary = '----FormBoundary' + crypto.randomBytes(16).toString('hex');
      const preamble =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; ${filenameDisposition}\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`;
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

      const bodyIter = generate();
      let reply;
      try {
        const res = await request(`${API_BASE}/upload?mode=rename`, {
          method: 'POST',
          dispatcher: this.dispatcher,
          body: bodyIter,
          signal: uploadSignal,
          headers: this._headers({
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(totalSize)
          }),
          headersTimeout: SIMPLE_UPLOAD_TIMEOUT,
          bodyTimeout: SIMPLE_UPLOAD_TIMEOUT
        });
        reply = await this._readReply(res);
      } catch (error) {
        if (signal && signal.aborted) throw error;
        await retry(error);
        continue;
      } finally {
        attempt.abort();
        await bodyIter.return().catch(() => {});
      }

      if (reply.ok && reply.payload) {
        if (!reply.payload.fileId) throw new Error('Clouddrop: Keine fileId in Upload-Antwort');
        return reply.payload.fileId;
      }
      const error = this._replyError(reply);
      if (RETRYABLE_STATUSES.has(reply.status)) {
        await retry(error, retryAfterMs(reply.headers));
        continue;
      }
      throw error;
    }
  }

  async _uploadChunked(filePath, fileName, fileSize, progressCb, signal, throttle) {
    for (let restarts = 0; ; restarts++) {
      const initPayload = await this._initSession(fileName, fileSize, restarts > 0, signal);
      if (!isExpressSession(initPayload)) {
        return this._uploadChunksToOvh(initPayload, filePath, fileSize, progressCb, signal, throttle);
      }
      try {
        return await this._uploadExpress(initPayload, filePath, fileSize, progressCb, signal, throttle);
      } catch (error) {
        if (!error || error.restartFile !== true || (signal && signal.aborted)) throw error;
        if (restarts >= MAX_FILE_RESTARTS) {
          error.transientNetwork = true;
          throw error;
        }
      }
    }
  }

  async _initSession(fileName, fileSize, forceNew, signal) {
    const body = { filename: fileName, size: fileSize, parentId: null, relayCapable: true };
    if (forceNew) body.forceNew = true;
    const retry = this._retryBudget(signal);
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      let reply;
      try {
        const initRes = await request(`${API_BASE}/upload/init`, {
          method: 'POST',
          dispatcher: this.dispatcher,
          signal,
          headers: this._headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
          headersTimeout: INIT_TIMEOUT,
          bodyTimeout: INIT_TIMEOUT
        });
        reply = await this._readReply(initRes);
      } catch (error) {
        if (signal && signal.aborted) throw error;
        await retry(error);
        continue;
      }
      if (reply.ok && reply.payload) return reply.payload;
      const error = this._replyError(reply);
      if (RETRYABLE_STATUSES.has(reply.status)) {
        await retry(error, retryAfterMs(reply.headers));
        continue;
      }
      throw error;
    }
  }

  async _uploadChunksToOvh(initPayload, filePath, fileSize, progressCb, signal, throttle) {
    const sessionId = initPayload.sessionId;
    const chunkSize = resolveChunkSize(initPayload.chunkSize);
    const totalChunks = Math.ceil(fileSize / chunkSize);
    if (!sessionId) throw new Error('Clouddrop: Keine sessionId von /upload/init');

    const fh = await fs.promises.open(filePath, 'r');
    let bytesSent = 0;
    const reusableBuf = Buffer.allocUnsafe(chunkSize);
    try {
      for (let i = 0; i < totalChunks; i++) {
        if (signal && signal.aborted) throw abortError(signal);

        const offset = i * chunkSize;
        const remaining = fileSize - offset;
        const thisChunkSize = Math.min(chunkSize, remaining);
        await readFully(fh, reusableBuf, thisChunkSize, offset);
        const body = thisChunkSize === chunkSize
          ? reusableBuf
          : reusableBuf.subarray(0, thisChunkSize);

        const retry = this._retryBudget(signal);
        for (;;) {
          if (signal && signal.aborted) throw abortError(signal);
          if (throttle) await throttle.consume(thisChunkSize, signal);
          if (signal && signal.aborted) throw abortError(signal);
          let reply;
          try {
            const chunkRes = await request(`${CHUNK_UPLOAD_BASE}/upload/${sessionId}/chunk/${i}`, {
              method: 'PUT',
              dispatcher: this.dispatcher,
              signal,
              body,
              headers: this._headers({
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(thisChunkSize)
              }),
              headersTimeout: CHUNK_TIMEOUT,
              bodyTimeout: CHUNK_TIMEOUT
            });
            reply = await this._readReply(chunkRes);
          } catch (error) {
            if (signal && signal.aborted) throw error;
            await retry(error);
            continue;
          }
          if (reply.ok && reply.payload) break;
          const error = this._replyError(reply);
          if (RETRYABLE_STATUSES.has(reply.status) || RETRYABLE_CHUNK_CODES.has(error.code)) {
            await retry(error, retryAfterMs(reply.headers));
            continue;
          }
          throw error;
        }

        bytesSent += thisChunkSize;
        if (progressCb) progressCb(bytesSent, fileSize);
      }
    } finally {
      try { await fh.close(); } catch {}
    }

    const completeRetry = this._retryBudget(signal);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);
      let reply;
      try {
        const completeRes = await request(`${API_BASE}/upload/${sessionId}/complete`, {
          method: 'POST',
          dispatcher: this.dispatcher,
          signal,
          headers: this._headers({ 'Content-Type': 'application/json' }),
          body: '{}',
          headersTimeout: COMPLETE_TIMEOUT,
          bodyTimeout: COMPLETE_TIMEOUT
        });
        reply = await this._readReply(completeRes);
      } catch (error) {
        if (signal && signal.aborted) throw error;
        if (attempt >= 2) return sessionId;
        await completeRetry(error);
        continue;
      }
      if (reply.ok && reply.payload) {
        return reply.payload.fileId || reply.payload.id || sessionId;
      }
      if (RETRYABLE_STATUSES.has(reply.status) && attempt < 2) {
        await completeRetry(this._replyError(reply), retryAfterMs(reply.headers));
        continue;
      }
      return sessionId;
    }
    return sessionId;
  }

  async _uploadExpress(initPayload, filePath, fileSize, progressCb, signal, throttle) {
    const sessionId = initPayload.sessionId;
    if (!sessionId) throw new Error('Clouddrop: Keine sessionId von /upload/init');
    const pending = this._pendingJob(initPayload.jobId || sessionId);
    if (initPayload.completed === true) {
      if (progressCb) progressCb(fileSize, fileSize);
      return pending;
    }

    const route = {
      sessionId,
      baseUrl: expressBaseUrl(initPayload.uploadBaseUrl),
      ticket: typeof initPayload.uploadTicket === 'string' ? initPayload.uploadTicket : ''
    };
    if (!route.ticket) await this._refreshTicket(route, signal);
    const chunkSize = resolveChunkSize(initPayload.chunkSize);
    const totalChunks = Math.ceil(fileSize / chunkSize);

    const fh = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(chunkSize);
    const readChunk = async (index) => {
      const offset = index * chunkSize;
      const length = Math.min(chunkSize, fileSize - offset);
      await readFully(fh, buffer, length, offset);
      return buffer.subarray(0, length);
    };
    try {
      const fileHash = crypto.createHash('sha256');
      let bytesSent = 0;
      for (let index = 0; index < totalChunks; index++) {
        if (signal && signal.aborted) throw abortError(signal);
        const body = await readChunk(index);
        const chunkSha256 = await sha256HexAsync(body, signal, fileHash);
        if (await this._putExpressChunk(route, index, body, signal, throttle, chunkSha256) === 'sealed') {
          if (progressCb) progressCb(fileSize, fileSize);
          return pending;
        }
        bytesSent += body.length;
        if (progressCb) progressCb(bytesSent, fileSize);
      }
      const clientSha256 = fileHash.digest('hex');
      for (let resends = 0; ; resends++) {
        if (signal && signal.aborted) throw abortError(signal);
        const reply = await this._postComplete(sessionId, clientSha256, signal);
        if (reply.ok) return pending;
        const error = this._replyError(reply);
        const missing = reply.payload && Array.isArray(reply.payload.missing) ? reply.payload.missing : [];
        const resendable = error.code === 'EXPRESS_CHUNK_ACKS_INCOMPLETE'
          && missing.length > 0
          && missing.every(index => Number.isInteger(index) && index >= 0 && index < totalChunks);
        if (resendable && resends < MAX_MISSING_CHUNK_RESENDS) {
          for (const index of missing) {
            if (signal && signal.aborted) throw abortError(signal);
            const resendBody = await readChunk(index);
            if (await this._putExpressChunk(route, index, resendBody, signal, throttle) === 'sealed') {
              if (progressCb) progressCb(fileSize, fileSize);
              return pending;
            }
          }
          continue;
        }
        if (reply.status === 410 || RESTART_CODES.has(error.code)) throw markRestart(error);
        throw error;
      }
    } finally {
      try { await fh.close(); } catch {}
    }
  }

  async _putExpressChunk(route, index, body, signal, throttle, precomputedSha256 = null) {
    const chunkSha256 = precomputedSha256 || await sha256HexAsync(body, signal);
    const retry = this._retryBudget(signal);
    let ticketRefreshes = 0;
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      if (throttle) await throttle.consume(body.length, signal);
      if (signal && signal.aborted) throw abortError(signal);
      let reply;
      try {
        const res = await request(`${route.baseUrl}/upload/${route.sessionId}/chunk/${index}`, {
          method: 'PUT',
          dispatcher: this.dispatcher,
          signal,
          body,
          headers: {
            'Authorization': `Bearer ${route.ticket}`,
            'User-Agent': USER_AGENT,
            'Accept': 'application/json',
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(body.length),
            'X-Chunk-SHA256': chunkSha256
          },
          headersTimeout: CHUNK_TIMEOUT,
          bodyTimeout: CHUNK_TIMEOUT
        });
        reply = await this._readReply(res);
      } catch (error) {
        await retry(error);
        continue;
      }
      if (reply.ok) return 'stored';
      const error = this._replyError(reply);
      if (error.code === 'UPLOAD_SESSION_SEALED') return 'sealed';
      if (reply.status === 401 && TICKET_CODES.has(error.code)) {
        if (ticketRefreshes >= MAX_TICKET_REFRESHES) throw markRestart(error);
        ticketRefreshes += 1;
        await this._refreshTicket(route, signal);
        continue;
      }
      if (error.code === 'CHUNK_ALREADY_COMMITTED') {
        error.fileRejected = true;
        throw error;
      }
      if (reply.status === 410 || RESTART_CODES.has(error.code)) throw markRestart(error);
      if (RETRYABLE_STATUSES.has(reply.status) || RETRYABLE_CHUNK_CODES.has(error.code)) {
        await retry(error, retryAfterMs(reply.headers));
        continue;
      }
      throw error;
    }
  }

  async _refreshTicket(route, signal) {
    const retry = this._retryBudget(signal);
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      let reply;
      try {
        const res = await request(`${API_BASE}/upload/${route.sessionId}/status`, {
          method: 'GET',
          dispatcher: this.dispatcher,
          signal,
          headers: this._headers(),
          headersTimeout: STATUS_TIMEOUT,
          bodyTimeout: STATUS_TIMEOUT
        });
        reply = await this._readReply(res);
      } catch (error) {
        await retry(error);
        continue;
      }
      if (reply.ok && reply.payload) {
        const { uploadTicket, uploadBaseUrl } = reply.payload;
        if (typeof uploadTicket !== 'string' || uploadTicket === '') {
          throw markRestart(new Error('Clouddrop: Kein Express-Upload-Ticket erhalten'));
        }
        if (uploadBaseUrl) route.baseUrl = expressBaseUrl(uploadBaseUrl);
        route.ticket = uploadTicket;
        return;
      }
      const error = this._replyError(reply);
      if (reply.status === 404 || reply.status === 410 || RESTART_CODES.has(error.code)) throw markRestart(error);
      if (RETRYABLE_STATUSES.has(reply.status)) {
        await retry(error, retryAfterMs(reply.headers));
        continue;
      }
      throw error;
    }
  }

  async _postComplete(sessionId, clientSha256, signal) {
    const retry = this._retryBudget(signal);
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      let reply;
      try {
        const res = await request(`${API_BASE}/upload/${sessionId}/complete`, {
          method: 'POST',
          dispatcher: this.dispatcher,
          signal,
          headers: this._headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ clientSha256 }),
          headersTimeout: COMPLETE_TIMEOUT,
          bodyTimeout: COMPLETE_TIMEOUT
        });
        reply = await this._readReply(res);
      } catch (error) {
        await retry(error);
        continue;
      }
      if (!RETRYABLE_STATUSES.has(reply.status)) return reply;
      await retry(this._replyError(reply), retryAfterMs(reply.headers));
    }
  }

  _pendingJob(jobId) {
    return { clouddropJob: { jobId, wait: (signal, onState) => this.waitForJob(jobId, signal, onState) } };
  }

  async waitForJob(jobId, signal, onState) {
    const startedAt = this.now();
    let interval = JOB_POLL_INTERVAL_MS;
    let failures = 0;
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      let reply = null;
      try {
        const res = await request(`${API_BASE}/upload/jobs/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          dispatcher: this.dispatcher,
          signal,
          headers: this._headers(),
          headersTimeout: JOB_POLL_TIMEOUT,
          bodyTimeout: JOB_POLL_TIMEOUT
        });
        reply = await this._readReply(res);
      } catch (error) {
        if (signal && signal.aborted) throw error;
      }
      let payload = null;
      let retryAfterDelay = 0;
      if (reply) {
        if (reply.ok) {
          payload = reply.payload;
        } else if (reply.status === 401 || reply.status === 403) {
          throw this._replyError(reply);
        } else if (reply.status === 404 || reply.status === 410) {
          const err = this._replyError(reply);
          if (!err.code) err.code = 'CLOUDDROP_JOB_GONE';
          err.expressReupload = true;
          throw err;
        } else if (reply.status >= 400 && reply.status < 500 && reply.status !== 408 && reply.status !== 429) {
          throw this._replyError(reply);
        } else {
          retryAfterDelay = retryAfterMs(reply.headers);
        }
      }
      let waitMs;
      if (payload) {
        const result = this._jobOutcome(payload);
        if (result) return result;
        if (onState) onState({ retrying: payload.retrying === true, phase: payload.relayPhase || payload.phase || null });
        failures = 0;
        waitMs = interval;
        interval = Math.min(Math.round(interval * 1.5), JOB_POLL_MAX_INTERVAL_MS);
      } else {
        failures += 1;
        waitMs = Math.max(Math.min(JOB_POLL_INTERVAL_MS * 2 ** failures, JOB_POLL_ERROR_MAX_DELAY_MS), retryAfterDelay);
      }
      const remaining = JOB_POLL_MAX_MS - (this.now() - startedAt);
      if (remaining <= 0) {
        const error = new Error('Status unklar: Upload nach 24 Stunden nicht abgeschlossen, Quelldatei bleibt erhalten');
        error.code = 'CLOUDDROP_JOB_UNCLEAR';
        throw error;
      }
      await this.sleep(Math.min(waitMs, remaining), signal);
    }
  }

  _jobOutcome(payload) {
    const status = payload.status;
    const terminal = typeof payload.terminal === 'boolean'
      ? payload.terminal
      : status === 'done' || status === 'failed';
    if (!terminal) return null;
    if (status === 'done') {
      const fileId = payload.result && typeof payload.result.fileId === 'string' ? payload.result.fileId : '';
      if (!fileId) throw new Error('Clouddrop: Keine fileId im Job-Ergebnis');
      return shareResult(fileId);
    }
    const reason = typeof payload.error === 'string' && payload.error ? payload.error : String(status || 'unknown');
    const error = new Error(`Clouddrop: Verarbeitung fehlgeschlagen (${reason})`);
    error.code = 'CLOUDDROP_JOB_FAILED';
    error.jobError = reason;
    error.expressReupload = EXPRESS_REUPLOAD_ERROR.test(reason);
    throw error;
  }

  async checkAuth(signal) {
    if (!this.apiKey) throw new Error('Clouddrop: API-Key fehlt');
    const res = await request(`${API_BASE}/files/?limit=1`, {
      method: 'GET',
      dispatcher: this.dispatcher,
      signal,
      headers: this._headers(),
      headersTimeout: 15_000,
      bodyTimeout: 15_000
    });
    await this._parseJsonResponse(res);
    return true;
  }
}

module.exports = ClouddropUploader;
