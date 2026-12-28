const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('node:stream');
const { Worker } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { request, Agent } = require('undici');
const { planChunks, condenseMacs, e64, d64 } = require('./clouddrop-lease-crypto');
const { admitUploadRead } = require('./upload-file-io');

const MIB = 1024 * 1024;
const LEASE_READ_SLICE_BYTES = 2 * MIB;
const GIB = 1024 * 1024 * 1024;
const LOW_RAM_BYTES = 16 * GIB;
const LOW_RAM_CONNECTIONS = 8;
const HIGH_RAM_CONNECTIONS = 12;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const WORKER_IDLE_REAP_MS = 60_000;
const SHORT_CALL_TIMEOUT_MS = 12_000;
const LEASE_PATH = '/api/cloud/mega-lease';
const RETRYABLE_MEGA_CODES = new Set([-3, -4, -6]);

function resolveDefaultConnections(totalMemBytes = os.totalmem()) {
  return Number.isFinite(totalMemBytes) && totalMemBytes <= LOW_RAM_BYTES
    ? LOW_RAM_CONNECTIONS
    : HIGH_RAM_CONNECTIONS;
}

const DEFAULTS = Object.freeze({
  connections: resolveDefaultConnections(),
  chunkSize: 8 * MIB,
  minStartRate: 0,
  relativeStartRatio: 0.25,
  maxSlowRestarts: 4,
  maxPartAttempts: 4,
  maxChunkRetries: 6,
  warmupMs: 5000,
  windowMs: 4000,
  requestTimeoutMs: 120000,
  heartbeatMs: 5000,
  apiTimeoutMs: 180000,
  maxInflightChunks: 64,
});

const MEGA_AGENT_OPTIONS = {
  connections: 64,
  pipelining: 1,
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
const megaAgent = new Agent(MEGA_AGENT_OPTIONS);

function abortReason(signal) {
  if (signal && signal.reason && typeof signal.reason === 'object' && typeof signal.reason.name === 'string' && typeof signal.reason.message === 'string') {
    return signal.reason;
  }
  const err = new Error(signal && typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Aborted');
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

function redactClouddropSecrets(value) {
  return String(value || '')
    .replace(/\bcd_[A-Za-z0-9_-]{6,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(\/ul\/)[A-Za-z0-9_-]{8,}/gi, '$1[redacted]')
    .replace(/([?&](?:token|key|ticket|sess_id|auth|sid)=)[^&\s]+/gi, '$1[redacted]');
}

function retryAfterMs(headers) {
  const raw = headers ? (typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after']) : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || String(value).trim() === '') return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(0, ms), 60_000) : 0;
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

async function readBodyBufferCapped(body, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (!body) return Buffer.alloc(0);
  if (typeof body[Symbol.asyncIterator] !== 'function') {
    const ab = typeof body.arrayBuffer === 'function' ? await body.arrayBuffer() : new ArrayBuffer(0);
    const buf = Buffer.from(ab);
    return buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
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
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

class Semaphore {
  constructor(count) {
    this.count = count;
    this.waiters = [];
  }

  async acquire(signal) {
    if (signal && signal.aborted) throw abortReason(signal);
    if (this.count > 0) {
      this.count--;
      return;
    }
    await new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
      };
      const entry = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      this.waiters.push(entry);
      if (signal) {
        onAbort = () => {
          const index = this.waiters.indexOf(entry);
          if (index >= 0) this.waiters.splice(index, 1);
          entry.reject(abortReason(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) next.resolve();
    else this.count++;
  }
}

class CryptoPool {
  constructor(size) {
    this.size = size;
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
    this.consecutiveCrashes = 0;
    this.maxConsecutiveCrashes = Math.max(4, size * 2);
    this.idleTimer = null;
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _scheduleIdleReap() {
    if (this.queue.length > 0 || this.pending.size > 0 || this.workers.length === 0) return;
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.queue.length > 0 || this.pending.size > 0) return;
      const toStop = this.workers.splice(0, this.workers.length);
      this.idle.length = 0;
      for (const worker of toStop) {
        worker._intentionallyTerminated = true;
        worker.terminate().catch(() => {});
      }
    }, WORKER_IDLE_REAP_MS);
    this.idleTimer.unref?.();
  }

  _spawn() {
    const worker = new Worker(path.join(__dirname, 'clouddrop-lease-worker.js'));
    worker.currentJob = null;
    worker._failed = false;
    worker._intentionallyTerminated = false;
    worker.on('message', (message) => this._onMessage(worker, message));
    worker.on('error', (error) => this._onWorkerFailure(worker, error));
    worker.on('exit', (code) => this._onWorkerExit(worker, code));
    worker.unref();
    this.workers.push(worker);
    this.idle.push(worker);
    return worker;
  }

  _rejectJob(id, error) {
    if (!id) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.cleanup();
    entry.reject(error);
  }

  _rejectAllQueued(error) {
    while (this.queue.length) {
      const queued = this.queue.shift();
      this._rejectJob(queued.id, error);
    }
  }

  encrypt(job, signal) {
    if (signal && signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
      this._clearIdleTimer();
      const id = this.nextId++;
      const queuedJob = { id, ...job };
      let onAbort = null;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
      };
      this.pending.set(id, { resolve, reject, cleanup });
      this.queue.push(queuedJob);
      if (signal) {
        onAbort = () => {
          const idx = this.queue.indexOf(queuedJob);
          if (idx >= 0) this.queue.splice(idx, 1);
          this._rejectJob(id, abortReason(signal));
          this._scheduleIdleReap();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (!this.idle.length && this.workers.length < this.size) {
        try {
          this._spawn();
        } catch (spawnError) {
          this._rejectAllQueued(spawnError);
          return;
        }
      }
      this._drain();
    });
  }

  _drain() {
    while (this.idle.length && this.queue.length) {
      const worker = this.idle.pop();
      const job = this.queue.shift();
      if (!this.pending.has(job.id)) {
        this.idle.push(worker);
        continue;
      }
      worker.currentJob = job.id;
      try {
        const transfer = job.data instanceof ArrayBuffer ? [job.data] : [];
        worker.postMessage(job, transfer);
      } catch (error) {
        worker.currentJob = null;
        this.idle.push(worker);
        this._rejectJob(job.id, error);
      }
    }
    this._scheduleIdleReap();
  }

  _onMessage(worker, message) {
    this.consecutiveCrashes = 0;
    worker.currentJob = null;
    if (this.workers.includes(worker) && !this.idle.includes(worker)) {
      this.idle.push(worker);
    }
    const entry = this.pending.get(message.id);
    if (entry) {
      this.pending.delete(message.id);
      entry.cleanup();
      if (message.error) {
        const error = new Error(message.error);
        if (message.plain) error.plain = message.plain;
        entry.reject(error);
      } else {
        entry.resolve({ cipher: Buffer.from(message.cipher), macs: Buffer.from(message.macs), plain: message.plain });
      }
    }
    this._drain();
  }

  _removeWorker(worker) {
    this.workers = this.workers.filter(item => item !== worker);
    this.idle = this.idle.filter(item => item !== worker);
  }

  _handleCrashRespawn(worker, reasonError) {
    this._removeWorker(worker);
    const id = worker.currentJob;
    worker.currentJob = null;
    if (id) this._rejectJob(id, reasonError);
    if (worker._intentionallyTerminated) {
      this._scheduleIdleReap();
      return;
    }
    if (!worker._failed) {
      worker._failed = true;
      this.consecutiveCrashes += 1;
    }
    if (this.queue.length > 0) {
      if (this.consecutiveCrashes >= this.maxConsecutiveCrashes) {
        this.consecutiveCrashes = 0;
        const breakerError = new Error('Clouddrop: Crypto-Worker wiederholt abgestürzt');
        breakerError.transientNetwork = true;
        this._rejectAllQueued(breakerError);
        this._scheduleIdleReap();
        return;
      }
      if (this.workers.length < this.size) {
        try {
          this._spawn();
        } catch (spawnError) {
          this._rejectAllQueued(spawnError);
          return;
        }
      }
      this._drain();
    } else {
      this._scheduleIdleReap();
    }
  }

  _onWorkerFailure(worker, error) {
    const err = error instanceof Error ? error : new Error(String(error));
    this._handleCrashRespawn(worker, err);
  }

  _onWorkerExit(worker, code) {
    const err = new Error(`Clouddrop: Crypto-Worker unerwartet beendet (Code ${code})`);
    err.transientNetwork = true;
    this._handleCrashRespawn(worker, err);
  }

  async terminate() {
    this._clearIdleTimer();
    const cancelError = new Error('Clouddrop: Crypto-Pool beendet');
    this._rejectAllQueued(cancelError);
    for (const id of [...this.pending.keys()]) {
      this._rejectJob(id, cancelError);
    }
    const toStop = this.workers.splice(0, this.workers.length);
    this.idle.length = 0;
    await Promise.all(toStop.map((worker) => {
      worker._intentionallyTerminated = true;
      return worker.terminate().catch(() => {});
    }));
  }
}

let sharedPool = null;
let sharedSlots = null;
const lineStats = { bestRate: 0, peakAggregate: 0, active: new Map() };

function cryptoPool() {
  if (!sharedPool) sharedPool = new CryptoPool(Math.max(1, Math.min(6, os.cpus().length - 1)));
  return sharedPool;
}

async function shutdownLeasePool() {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.terminate();
}

function chunkSlots() {
  if (!sharedSlots) sharedSlots = new Semaphore(DEFAULTS.maxInflightChunks);
  return sharedSlots;
}

class PartFailure extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

function megaCode(body) {
  const text = body.toString('utf8').trim();
  return /^-\d{1,3}$/.test(text) ? Number(text) : null;
}

function isPlausibleCompletionHandle(body) {
  if (!body || !body.length || body.length > 512) return false;
  const head = body.subarray(0, Math.min(32, body.length)).toString('utf8').trimStart();
  if (head.startsWith('<') || /^<!doctype/i.test(head)) return false;
  return true;
}

function bodyStream(buffer, onSent) {
  return Readable.from((function* slices() {
    for (let offset = 0; offset < buffer.length; offset += MIB) {
      const slice = buffer.subarray(offset, Math.min(offset + MIB, buffer.length));
      yield slice;
      onSent(slice.length);
    }
  })(), { objectMode: false });
}

async function readFully(handle, target, length, position, signal, { admitRead = null, onReadSample = null } = {}) {
  let done = 0;
  while (done < length) {
    if (signal && signal.aborted) throw abortReason(signal);
    const step = Math.min(LEASE_READ_SLICE_BYTES, length - done);
    const readSlice = async () => {
      const readStarted = onReadSample ? performance.now() : 0;
      const { bytesRead } = await handle.read(target, done, step, position + done);
      if (onReadSample && bytesRead > 0) onReadSample(performance.now() - readStarted);
      return bytesRead;
    };
    const bytesRead = admitRead ? await admitRead(signal, readSlice) : await readSlice();
    if (bytesRead <= 0) throw new Error(`Clouddrop: Datei endet unerwartet bei Byte ${position + done}`);
    done += bytesRead;
  }
}

function leaseError(prefix, reply) {
  const payload = reply.payload;
  const rawDetail = payload && (payload.error || payload.message) ? redactClouddropSecrets(payload.error || payload.message) : '';
  const suffix = rawDetail
    ? `: ${rawDetail}${/\b\d{3}\b/.test(rawDetail) ? '' : ` (HTTP ${reply.status})`}`
    : ` (HTTP ${reply.status})`;
  const error = new Error(`Clouddrop: ${prefix}${suffix}`);
  error.status = reply.status;
  if (payload && typeof payload.code === 'string') error.code = payload.code;
  if (payload && typeof payload.reason === 'string') error.reason = payload.reason;
  if (!payload && isCloudflareChallenge(reply.status, reply.headers, reply.text)) {
    error.transientNetwork = true;
  } else if (reply.status === 401 || reply.status === 403 || reply.status === 429) {
    error.accountError = true;
  } else if (reply.status === 413 || reply.status === 422) {
    error.fileRejected = true;
  } else if (reply.status >= 500 || reply.status === 408) {
    error.transientNetwork = true;
  }
  return error;
}

class LeaseClient {
  constructor({ apiKey, baseUrl, dispatcher, userAgent, sleep, now }) {
    this.apiKey = apiKey;
    this.base = `${baseUrl}${LEASE_PATH}`;
    this.dispatcher = dispatcher;
    this.userAgent = userAgent;
    this.sleep = sleep || ((ms, signal) => delay(ms, undefined, { signal }));
    this.now = now || Date.now;
  }

  async call(method, route, body, { signal, retries = 4, timeoutMs = DEFAULTS.apiTimeoutMs } = {}) {
    for (let attempt = 0; ; attempt++) {
      let reply;
      try {
        const res = await request(`${this.base}${route}`, {
          method,
          dispatcher: this.dispatcher,
          signal,
          headers: {
            'Authorization': `Bearer ${this.apiKey}`,
            'User-Agent': this.userAgent,
            'Accept': 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        });
        const text = await readBodyText(res.body, res.headers, res.statusCode);
        let payload = null;
        let parsedOk = false;
        if (text && text.trim()) {
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              payload = parsed;
              parsedOk = true;
            }
          } catch {}
        } else if (res.statusCode === 204) {
          payload = {};
          parsedOk = true;
        }
        reply = { status: res.statusCode, headers: res.headers, payload, text, parsedOk };
      } catch (error) {
        if (signal && signal.aborted) throw error;
        if (attempt >= retries) {
          if (error && typeof error === 'object') error.transientNetwork = true;
          throw error;
        }
        await this.sleep(Math.min(30_000, 1000 * 2 ** attempt), signal);
        continue;
      }
      if (reply.status >= 200 && reply.status < 300) {
        if (reply.parsedOk) return reply.payload;
        const err = new Error(`Clouddrop: Ungültige API-Antwort (HTTP ${reply.status})`);
        err.status = reply.status;
        err.transientNetwork = true;
        if (attempt < retries) {
          await this.sleep(Math.min(30_000, 1000 * 2 ** attempt), signal);
          continue;
        }
        throw err;
      }
      const transient = (reply.status >= 500 && reply.status !== 507 && !(reply.payload && reply.payload.code === 'MEGA_NODE_FAILED'))
        || (!reply.payload && isCloudflareChallenge(reply.status, reply.headers, reply.text));
      if (transient && attempt < retries) {
        const waitMs = Math.max(Math.min(30_000, 1000 * 2 ** attempt), retryAfterMs(reply.headers));
        await this.sleep(waitMs, signal);
        continue;
      }
      const error = leaseError('Direkt-Upload abgelehnt', reply);
      if (transient || reply.status === 507) error.transientNetwork = true;
      throw error;
    }
  }
}

async function postChunk({ url, cipher, signal, timeoutMs, onSent }) {
  const res = await request(url, {
    method: 'POST',
    dispatcher: megaAgent,
    signal,
    body: bodyStream(cipher, onSent),
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(cipher.length) },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
  const body = await readBodyBufferCapped(res.body, MAX_ERROR_BODY_BYTES);
  return { status: res.statusCode, body };
}

async function uploadViaLease({ apiKey, baseUrl, dispatcher, userAgent, filePath, fileName, fileSize, progressCb, signal, throttle, options = {}, sleep, now, admitRead = admitUploadRead, onReadSample = null }) {
  const defaultConnections = resolveDefaultConnections(
    Number.isFinite(options.totalMemBytes) ? options.totalMemBytes : os.totalmem()
  );
  const settings = { ...DEFAULTS, connections: defaultConnections, ...options };
  const isThrottled = () => Boolean(throttle) && !(typeof throttle.maxBps === 'number' && throttle.maxBps <= 0);
  const api = new LeaseClient({ apiKey, baseUrl, dispatcher, userAgent, sleep, now });
  const started = performance.now();
  let lease;
  try {
    lease = await api.call('POST', '/upload/init', {
      filename: fileName,
      size: fileSize,
      mode: 'rename',
      client: { tool: 'multi-hoster-uploader', version: options.appVersion || null, host: os.hostname(), settings: { connections: settings.connections, chunkSize: settings.chunkSize } },
    }, { signal, retries: 2 });
  } catch (error) {
    if ((!signal || !signal.aborted) && error && (error.status === 503 || error.status === 507)) {
      error.leaseFallback = true;
    }
    throw error;
  }
  if (!lease || typeof lease.leaseId !== 'string' || !lease.leaseId || !Array.isArray(lease.parts)) {
    const err = new Error('Clouddrop: Ungültige Lease-Antwort von /upload/init');
    err.transientNetwork = true;
    throw err;
  }
  const leaseId = lease.leaseId;
  const control = new AbortController();
  const heartbeatAbort = new AbortController();
  signal = signal ? AbortSignal.any([signal, control.signal]) : control.signal;
  const heartbeatSignal = AbortSignal.any([signal, heartbeatAbort.signal]);
  const events = [];
  const event = (type, data) => events.push({ kind: 'event', type, t: Date.now(), ms: Math.round(performance.now() - started), ...data });
  const pool = cryptoPool();
  const slots = chunkSlots();
  const fullHash = crypto.createHash('sha256');
  const avoidHosts = new Set();
  let hashedUpTo = 0;
  let doneBytes = 0;
  let slowRestarts = 0;
  let retries = 0;
  let reportedBytes = 0;
  const report = (partAcked) => {
    const nextBytes = Math.min(fileSize, doneBytes + partAcked);
    if (nextBytes > reportedBytes) reportedBytes = nextBytes;
    if (progressCb) progressCb(reportedBytes, fileSize);
  };
  let handle = null;
  let heartbeat = null;
  let heartbeatBusy = false;
  let heartbeatPrevious = { at: performance.now(), bytes: 0 };

  async function sendPart(part, target) {
    const key = d64(target.fileKey);
    if (key.length < 24) throw new PartFailure('Clouddrop: Ungültiger MEGA-Dateischlüssel', { kind: 'key' });
    const aesKey = key.subarray(0, 16);
    const nonce = key.subarray(16, 24);
    const plan = planChunks(part.size, settings.chunkSize);
    const macs = new Array(plan.chunks.length);
    const partHash = crypto.createHash('sha256');
    const partAbort = new AbortController();
    const partSignal = signal ? AbortSignal.any([signal, partAbort.signal]) : partAbort.signal;
    const local = new Semaphore(settings.connections);
    const uploadStarted = performance.now();
    const history = [];
    let sent = 0;
    let acked = 0;
    let cumulativeDiskWaitMs = 0;
    let activeDiskWaitStart = 0;
    let completionHandle = null;
    let partError = null;
    const currentDiskWaitMs = (nowMs) => cumulativeDiskWaitMs + (activeDiskWaitStart > 0 ? Math.max(0, nowMs - activeDiskWaitStart) : 0);
    const fail = (error) => { if (!partError) { partError = error; partAbort.abort(error); } };
    const monitor = setInterval(() => {
      const at = performance.now();
      const netTime = at - currentDiskWaitMs(at);
      history.push({ at, netTime, sent });
      while (history.length && at - history[0].at > settings.windowMs * 2) history.shift();
      const from = history.find(item => at - item.at <= settings.windowMs * 1.25 + 250) || history[0];
      const netSeconds = (netTime - from.netTime) / 1000;
      if (netSeconds < settings.windowMs / 2000) return;
      const rate = Math.max(0, (sent - from.sent) / netSeconds);
      lineStats.active.set(leaseId, rate);
      const aggregate = [...lineStats.active.values()].reduce((sum, value) => sum + value, 0);
      lineStats.peakAggregate = Math.max(lineStats.peakAggregate * 0.995, aggregate);
      if (netTime - uploadStarted < settings.warmupMs || isThrottled()) return;
      if (slowRestarts >= settings.maxSlowRestarts || acked >= part.size * 0.15) return;
      const minStartRate = settings.minStartRate;
      const lineFree = lineStats.active.size <= 1 || aggregate < lineStats.peakAggregate * 0.6;
      const absoluteSlow = minStartRate > 0 && rate < minStartRate;
      const relativeSlow = lineStats.bestRate > 0 && rate < lineStats.bestRate * settings.relativeStartRatio;
      if ((absoluteSlow || relativeSlow) && lineFree) {
        event('part_slow', {
          part: part.index, host: target.host, rateBytesPerSecond: Math.round(rate), bestBytesPerSecond: Math.round(lineStats.bestRate),
          rule: absoluteSlow ? 'slow-start' : 'slow-start-relative',
        });
        fail(new PartFailure(`Clouddrop: Langsamer MEGA-Server ${target.host}`, { kind: 'slow' }));
      }
    }, 1000);
    monitor.unref?.();
    const running = [];
    try {
      for (const chunk of plan.chunks) {
        let gotLocal = false;
        let gotSlot = false;
        let spawned = false;
        try {
          await local.acquire(partSignal);
          gotLocal = true;
          if (partError) break;
          await slots.acquire(partSignal);
          gotSlot = true;
          if (partError) break;
          const plain = new ArrayBuffer(chunk.length);
          const view = Buffer.from(plain, 0, chunk.length);
          activeDiskWaitStart = performance.now();
          try {
            await readFully(handle, view, chunk.length, part.offset + chunk.offset, partSignal, { admitRead, onReadSample });
          } finally {
            cumulativeDiskWaitMs += Math.max(0, performance.now() - activeDiskWaitStart);
            activeDiskWaitStart = 0;
          }
          if (partError || partSignal.aborted) break;
          partHash.update(view);
          if (part.offset + chunk.offset === hashedUpTo) {
            fullHash.update(view);
            hashedUpTo += chunk.length;
          }
          spawned = true;
          running.push((async () => {
            try {
              const encrypted = await pool.encrypt({ aesKey, nonce, offset: chunk.offset, data: plain, length: chunk.length, segments: chunk.segments }, partSignal);
              for (let tries = 1; ; tries++) {
                if (partSignal.aborted) throw abortReason(partSignal);
                if (throttle) await throttle.consume(chunk.length, partSignal);
                if (partSignal.aborted) throw abortReason(partSignal);
                let result = null;
                let failure = null;
                let sentThisTry = 0;
                try {
                  result = await postChunk({
                    url: `${target.uploadUrl}/${chunk.offset}`,
                    cipher: encrypted.cipher,
                    signal: partSignal,
                    timeoutMs: settings.requestTimeoutMs,
                    onSent: (bytes) => { sent += bytes; sentThisTry += bytes; },
                  });
                } catch (error) {
                  if (partSignal.aborted) throw abortReason(partSignal);
                  failure = { kind: 'network', message: redactClouddropSecrets(error.code || error.message) };
                }
                if (!failure && result.status !== 200) failure = { kind: 'http', message: `HTTP ${result.status}` };
                const code = !failure && result.body.length ? megaCode(result.body) : null;
                if (!failure && code !== null) failure = { kind: 'mega', code, message: `MEGA ${code}` };
                if (!failure && result.body.length && !isPlausibleCompletionHandle(result.body)) {
                  failure = { kind: 'invalid_handle', message: 'Ungültige MEGA-Abschlussantwort' };
                }
                if (!failure) {
                  if (result.body.length) completionHandle = e64(result.body);
                  macs[chunk.index] = encrypted.macs;
                  acked += chunk.length;
                  report(acked);
                  return;
                }
                sent = Math.max(0, sent - sentThisTry);
                history.length = 0;
                retries++;
                event('chunk_retry', { part: part.index, chunk: chunk.index, try: tries, ...failure });
                if (failure.kind === 'mega' && !RETRYABLE_MEGA_CODES.has(failure.code)) throw new PartFailure(`Clouddrop: MEGA-Fehler ${failure.code}`, failure);
                if (tries > settings.maxChunkRetries) throw new PartFailure(`Clouddrop: Anfrage an MEGA nach ${tries} Versuchen fehlgeschlagen`, failure);
                await api.sleep(Math.min(30_000, 500 * 2 ** tries), partSignal);
              }
            } catch (error) {
              fail(error);
            } finally {
              slots.release();
              local.release();
            }
          })());
        } catch (error) {
          fail(error);
          break;
        } finally {
          if (!spawned) {
            if (gotSlot) slots.release();
            if (gotLocal) local.release();
          }
        }
      }
      await Promise.all(running);
    } finally {
      clearInterval(monitor);
      lineStats.active.delete(leaseId);
    }
    if (partError) { partError.ackedBytes = acked; throw partError; }
    if (partSignal.aborted) {
      const err = abortReason(partSignal);
      if (err && typeof err === 'object') err.ackedBytes = acked;
      throw err;
    }
    if (!completionHandle) throw new PartFailure('Clouddrop: MEGA hat keine Abschluss-Kennung geliefert');
    return {
      completionHandle,
      mac: e64(condenseMacs(aesKey, macs, { trailingMac: plan.trailingMac, nonce })),
      sha256: partHash.digest('hex'),
      uploadMs: performance.now() - uploadStarted,
    };
  }

  async function completePart(part, body) {
    for (let i = 0; ; i++) {
      try {
        return await api.call('POST', `/upload/${leaseId}/parts/${part.index}/complete`, body, { signal });
      } catch (error) {
        if (error.code === 'PART_BUSY' && i < 24) { await api.sleep(5000, signal); continue; }
        throw error;
      }
    }
  }

  try {
    handle = await admitRead(signal, () => fs.promises.open(filePath, 'r'));
    heartbeat = setInterval(async () => {
      if (heartbeatBusy || heartbeatSignal.aborted) return;
      heartbeatBusy = true;
      const at = performance.now();
      const bytes = reportedBytes;
      const seconds = (at - heartbeatPrevious.at) / 1000;
      const bytesPerSecond = seconds > 0 ? Math.max(0, Math.round((bytes - heartbeatPrevious.bytes) / seconds)) : 0;
      heartbeatPrevious = { at, bytes };
      try {
        await api.call('POST', `/upload/${leaseId}/progress`, { bytesUploaded: bytes, bytesPerSecond }, { signal: heartbeatSignal, retries: 0, timeoutMs: 15000 });
      } catch (error) {
        if (error && error.status === 410) {
          control.abort(new Error(error.reason === 'cancelled_by_admin'
            ? 'Clouddrop: Upload wurde vom Administrator abgebrochen'
            : 'Clouddrop: Upload wurde auf dem Server beendet'));
        }
      } finally {
        heartbeatBusy = false;
      }
    }, settings.heartbeatMs);
    heartbeat.unref?.();

    for (const part of lease.parts) {
      let reason = null;
      let failures = 0;
      for (let attempt = 1; ; attempt++) {
        const body = { avoidHosts: [...avoidHosts] };
        if (reason) body.reason = reason;
        let target;
        try {
          target = await api.call('POST', `/upload/${leaseId}/parts/${part.index}/target`, body, { signal, retries: 2 });
        } catch (error) {
          const nothingSent = doneBytes === 0 && attempt === 1;
          if (nothingSent && !signal.aborted && error && (error.status === 507 || error.status === 503)) error.leaseFallback = true;
          throw error;
        }
        const rawTargetUrl = target && typeof target.uploadUrl === 'string' ? target.uploadUrl : '';
        let parsedTargetUrl = null;
        if (rawTargetUrl && !hasControlChars(rawTargetUrl) && !/\s/.test(rawTargetUrl.trim())) {
          try { parsedTargetUrl = new URL(rawTargetUrl.trim()); } catch {}
        }
        if (!parsedTargetUrl || !['http:', 'https:'].includes(parsedTargetUrl.protocol) || parsedTargetUrl.username || parsedTargetUrl.password) {
          throw new PartFailure('Clouddrop: Ungültige MEGA-Upload-URL erhalten', { kind: 'target_url' });
        }
        target.uploadUrl = parsedTargetUrl.href;
        target.host = parsedTargetUrl.host;
        event('target', { part: part.index, attempt: target.attempt, host: target.host, server: target.timings });
        try {
          const sentPart = await sendPart(part, target);
          await completePart(part, {
            attempt: target.attempt,
            completionHandle: sentPart.completionHandle,
            mac: sentPart.mac,
            sha256: sentPart.sha256,
            bytes: part.size,
            stats: { uploadMs: Math.round(sentPart.uploadMs), host: target.host },
          });
          doneBytes += part.size;
          report(0);
          if (!isThrottled() && part.size >= 64 * MIB && sentPart.uploadMs > 0) {
            const partRate = part.size / (sentPart.uploadMs / 1000);
            lineStats.bestRate = lineStats.bestRate > 0 ? Math.max(lineStats.bestRate * 0.9, partRate) : partRate;
          }
          event('part_done', { part: part.index, attempt: target.attempt, bytes: part.size, uploadMs: Math.round(sentPart.uploadMs), bytesPerSecond: Math.round(part.size / (sentPart.uploadMs / 1000)), host: target.host });
          break;
        } catch (error) {
          if (signal && signal.aborted) throw error;
          const slow = error instanceof PartFailure && error.details.kind === 'slow';
          const retryable = error instanceof PartFailure || error.code === 'MEGA_NODE_FAILED';
          if (slow) { slowRestarts++; avoidHosts.add(target.host); } else failures++;
          report(0);
          reason = redactClouddropSecrets(error.message || error).slice(0, 180);
          event(slow ? 'part_retarget_slow' : 'part_failed', { part: part.index, attempt: target.attempt, error: reason });
          if (!retryable || failures >= settings.maxPartAttempts) {
            if (retryable) error.transientNetwork = true;
            throw error;
          }
          if (!slow) await api.sleep(2000 * failures, signal);
        }
      }
    }
    const final = await api.call('POST', `/upload/${leaseId}/finalize`, { sha256: fullHash.digest('hex') }, { signal });
    if (!final || typeof final.fileId !== 'string' || !final.fileId) {
      const err = new Error('Clouddrop: Keine fileId von /finalize erhalten');
      err.transientNetwork = true;
      throw err;
    }
    const durationMs = performance.now() - started;
    events.push({
      kind: 'summary', t: Date.now(), durationMs: Math.round(durationMs), ackedBytes: fileSize,
      averageBytesPerSecond: Math.round(fileSize / (durationMs / 1000)), retries, errors: 0, slowRetargets: slowRestarts,
      settings: { connections: settings.connections, chunkSize: settings.chunkSize, partSize: lease.partBytes, parallelParts: 1 },
      host: { name: os.hostname(), platform: process.platform, cpus: os.cpus().length, node: process.version },
    });
    api.call('POST', `/upload/${leaseId}/telemetry`, { records: events }, { retries: 1, timeoutMs: SHORT_CALL_TIMEOUT_MS }).catch(() => {});
    return final.fileId;
  } catch (error) {
    if (error && typeof error === 'object') error.leaseStarted = true;
    const safeErr = redactClouddropSecrets(error && error.message ? error.message : error);
    events.push({ kind: 'event', type: 'failed', t: Date.now(), error: safeErr.slice(0, 200) });
    api.call('POST', `/upload/${leaseId}/telemetry`, { records: events }, { retries: 0, timeoutMs: SHORT_CALL_TIMEOUT_MS }).catch(() => {});
    api.call('POST', `/upload/${leaseId}/abort`, { reason: safeErr.slice(0, 180) }, { retries: 1, timeoutMs: SHORT_CALL_TIMEOUT_MS }).catch(() => {});
    throw error;
  } finally {
    heartbeatAbort.abort();
    if (heartbeat) clearInterval(heartbeat);
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = { uploadViaLease, DEFAULTS, PartFailure, shutdownLeasePool, resolveDefaultConnections, LEASE_READ_SLICE_BYTES, AGENT_OPTIONS: MEGA_AGENT_OPTIONS, _megaAgent: megaAgent, _lineStats: lineStats };
