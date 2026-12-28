'use strict';

const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DEFAULT_UPLOAD_READ_LIMIT, getUploadReadSnapshot, setUploadReadLimit } = require('./upload-file-io');
const { runtimePerformance } = require('./performance-monitor');
const {
  executeUploadTransfer,
  createAgentRegistry,
  createUploadSessionState,
  finalizeUploadSessionHash,
  disposeUploadSessionState,
  deserializeError,
  errorLocation,
  mergeAgentOptions,
  resolveThrottleSliceBytes,
  DEFAULT_AGENT_OPTIONS,
  DEFAULT_PROGRESS_INTERVAL_MS,
  READ_STATE_ACTIVE,
  READ_STATE_WAITING,
  READ_STATE_MS_SUM,
  READ_STATE_COUNT,
  READ_STATE_BYTES
} = require('./upload-stream-worker');

const MIN_WORKERS = 2;
const DEFAULT_MAX_WORKERS = 4;
const MAX_WORKERS_CAP = 8;
const IDLE_MS = 30_000;
const ABORT_CONFIRM_TIMEOUT_MS = 3_000;
const SESSION_CLOSE_TIMEOUT_MS = 1_000;
const SHUTDOWN_ACK_TIMEOUT_MS = 400;
const TERMINATE_TIMEOUT_MS = 1_000;
const MAX_READ_LIMIT = 32;
const LEASE_READ_LIMIT_CAP = 8;
const ADAPTIVE_READ_INTERVAL_MS = 1_000;
const ADAPTIVE_READ_CUT_MS = 25;
const ADAPTIVE_READ_RAISE_MS = 12;
const ADAPTIVE_READ_DEFAULT_FLOOR = 8;
const ADAPTIVE_READ_LEASE_FLOOR = 2;
const ADAPTIVE_READ_CUT_FACTOR = 0.75;
const ADAPTIVE_READ_DEFAULT_RAISE_STEP = 2;
const ADAPTIVE_READ_LEASE_RAISE_STEP = 1;
const ADAPTIVE_READ_IDLE_RECOVERY_TICKS = 5;
const WORKER_FAILURE_LIMIT = 3;
const WORKER_RETRY_MS = 5 * 60_000;
const LEASE_WORKER_IDLE_MS = 10 * 60_000;
const UPLOAD_AGENT_OPTIONS = DEFAULT_AGENT_OPTIONS;
const TERMINAL_JOB_MESSAGES = new Set(['result', 'error', 'aborted', 'session-result']);

let uploadWorkerLogger = null;

function getCpuCount() {
  if (typeof os.availableParallelism === 'function') {
    const count = os.availableParallelism();
    if (Number.isSafeInteger(count) && count > 0) return count;
  }
  const cpus = os.cpus();
  return Array.isArray(cpus) && cpus.length > 0 ? cpus.length : MIN_WORKERS;
}

function resolveMaxWorkers(optionValue, envValue = process.env.MHU_UPLOAD_WORKERS, cpuCount = getCpuCount()) {
  const raw = optionValue ?? envValue;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(MAX_WORKERS_CAP, parsed);
    }
  }
  const safeCpus = Number.isSafeInteger(cpuCount) && cpuCount > 0 ? cpuCount : MIN_WORKERS;
  return Math.max(MIN_WORKERS, Math.min(DEFAULT_MAX_WORKERS, Math.floor(safeCpus / 2)));
}

function resolvePerWorkerReadLimit(maxWorkers, totalLimit = DEFAULT_UPLOAD_READ_LIMIT) {
  const safeWorkers = Number.isSafeInteger(maxWorkers) && maxWorkers > 0 ? maxWorkers : MIN_WORKERS;
  const safeTotal = Number.isSafeInteger(totalLimit) && totalLimit > 0 ? totalLimit : DEFAULT_UPLOAD_READ_LIMIT;
  return Math.max(1, Math.floor(safeTotal / safeWorkers));
}

function resolveLeaseReadLimit(totalLimit = DEFAULT_UPLOAD_READ_LIMIT) {
  const safeTotal = Number.isSafeInteger(totalLimit) && totalLimit > 0 ? totalLimit : DEFAULT_UPLOAD_READ_LIMIT;
  return Math.min(LEASE_READ_LIMIT_CAP, safeTotal);
}

function isInlineMode(envValue = process.env.MHU_UPLOAD_WORKER) {
  return String(envValue || '').trim().toLowerCase() === 'inline';
}

function isAdaptiveReadPacerDisabled(envValue = process.env.MHU_DISABLE_ADAPTIVE_READ_PACER) {
  return String(envValue || '').trim() === '1';
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function abortReason(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  if (signal && typeof signal.reason === 'string' && signal.reason) {
    return createAbortError(signal.reason);
  }
  return createAbortError();
}

function createWorkerError(message, props = {}) {
  return Object.assign(new Error(message), { code: 'UPLOAD_WORKER_CRASHED', transientNetwork: true }, props);
}

function hideLocalDetails(text) {
  return String(text || '')
    .split(/\r?\n/, 1)[0]
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[URL]')
    .replace(/(['"`])(?:[a-z]:[\\/]|\\\\|\/)[^'"`]*\1/gi, '[Pfad]')
    .replace(/(?:\b[a-z]:[\\/]|\\\\).*$/i, '[Pfad]')
    .replace(/(^|\s)\/\S+/g, '$1[Pfad]')
    .slice(0, 200);
}

function describeWorkerError(error, location = errorLocation(error)) {
  const kind = String(error?.code || error?.name || 'Error');
  return [`${kind}: ${hideLocalDetails(error?.message)}`, location].filter(Boolean).join(', ');
}

function settleWithin(promise, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    Promise.resolve(promise).catch(() => {}).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startAnswerTimer(onMissing, timeoutMs) {
  return setTimeout(() => setImmediate(onMissing), timeoutMs);
}

function createSessionLostError() {
  return createWorkerError('Die Upload-Sitzung im Worker ist verloren gegangen', { restartFile: true });
}

function inferThrottleSliceBytes(throttle, maxBytesPerSec) {
  return resolveThrottleSliceBytes(Number(maxBytesPerSec || throttle?.maxBps || 0));
}

function resolveLiveSliceBytes(options, throttle) {
  return options.throttleSliceBytes ? undefined : inferThrottleSliceBytes(throttle, options.maxBytesPerSec);
}

class UploadWorkerPool {
  constructor(options = {}) {
    this.maxWorkers = resolveMaxWorkers(options.maxWorkers);
    this.totalReadLimit = Number.isSafeInteger(options.totalReadLimit) && options.totalReadLimit > 0
      ? options.totalReadLimit
      : DEFAULT_UPLOAD_READ_LIMIT;
    this.idleMs = Number.isSafeInteger(options.idleMs) && options.idleMs > 0 ? options.idleMs : IDLE_MS;
    this.progressIntervalMs = Number.isSafeInteger(options.progressIntervalMs) && options.progressIntervalMs > 0
      ? options.progressIntervalMs
      : DEFAULT_PROGRESS_INTERVAL_MS;
    this.agentOptions = mergeAgentOptions(DEFAULT_AGENT_OPTIONS, options.agentOptions);
    this.workerPath = options.workerPath || path.join(__dirname, 'upload-stream-worker.js');
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.slots = new Set();
    this.seq = 0;
    this.sessionSeq = 0;
    this.inlineAgents = null;
    this.inlineSessions = new Set();
    this.startFailures = 0;
    this.startFailureLogged = false;
    this.crashesInRow = 0;
    this.inlineUntil = 0;
  }

  get size() {
    return this.slots.size;
  }

  get workerLimit() {
    return Math.min(this.maxWorkers, this.totalReadLimit);
  }

  get perWorkerReadLimit() {
    return resolvePerWorkerReadLimit(this.workerLimit, this.totalReadLimit);
  }

  getStats() {
    const stats = {
      workers: this.slots.size,
      maxWorkers: this.maxWorkers,
      perWorkerReadLimit: this.perWorkerReadLimit,
      totalReadCap: this.workerLimit * this.perWorkerReadLimit,
      draining: 0,
      pending: 0,
      sessions: 0,
      activeReads: 0,
      waitingReads: 0,
      slots: []
    };
    for (const slot of this.slots) {
      const activeReads = Atomics.load(slot.readState, READ_STATE_ACTIVE);
      const waitingReads = Atomics.load(slot.readState, READ_STATE_WAITING);
      stats.draining += Number(slot.draining);
      stats.pending += slot.pending.size;
      stats.sessions += slot.sessions.size;
      stats.activeReads += activeReads;
      stats.waitingReads += waitingReads;
      stats.slots.push({
        ready: slot.ready,
        draining: slot.draining,
        pending: slot.pending.size,
        sessions: slot.sessions.size,
        dispatched: slot.dispatched,
        readLimit: this._slotReadLimit(slot),
        activeReads,
        waitingReads
      });
    }
    return stats;
  }

  drainReadTelemetry() {
    let totalMs = 0;
    let totalCount = 0;
    let activeReads = 0;
    let waitingReads = 0;
    for (const slot of this.slots) {
      activeReads += Atomics.load(slot.readState, READ_STATE_ACTIVE);
      waitingReads += Atomics.load(slot.readState, READ_STATE_WAITING);
      totalCount += Atomics.exchange(slot.readState, READ_STATE_COUNT, 0) >>> 0;
      totalMs += Atomics.exchange(slot.readState, READ_STATE_MS_SUM, 0) >>> 0;
    }
    return { totalMs, totalCount, activeReads, waitingReads };
  }

  setReadLimit(value) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_READ_LIMIT) throw new Error('Ungültiges Lese-Limit.');
    this.totalReadLimit = value;
    const surplus = this._availableSlots()
      .sort((a, b) => (b.pending.size + b.sessions.size) - (a.pending.size + a.sessions.size))
      .slice(this.workerLimit);
    for (const slot of surplus) this._drainSlot(slot);
    for (const slot of this.slots) this._sendReadLimit(slot);
  }

  _log(message) {
    const logger = this.logger || uploadWorkerLogger;
    if (!logger) return;
    try { logger(message); } catch {}
  }

  _slotReadLimit(slot) {
    return Math.min(MAX_READ_LIMIT, this.perWorkerReadLimit + new Set(slot.hungJobs.values()).size);
  }

  _sendReadLimit(slot) {
    if (slot.shuttingDown) return;
    slot.worker.postMessage({ type: 'read-limit', limit: this._slotReadLimit(slot) });
  }

  _getInlineAgents() {
    if (!this.inlineAgents) {
      this.inlineAgents = createAgentRegistry(this.agentOptions);
    }
    return this.inlineAgents;
  }

  _availableSlots() {
    return Array.from(this.slots).filter(slot => !slot.shuttingDown && !slot.draining);
  }

  _selectSlot(slots) {
    let best = null;
    for (const item of slots) {
      if (!best) {
        best = item;
        continue;
      }
      const itemLoad = item.pending.size + item.sessions.size;
      const bestLoad = best.pending.size + best.sessions.size;
      if (
        itemLoad < bestLoad
        || (itemLoad === bestLoad && item.pending.size < best.pending.size)
        || (itemLoad === bestLoad && item.pending.size === best.pending.size && item.dispatched < best.dispatched)
      ) {
        best = item;
      }
    }
    return best;
  }

  _spawnWorker() {
    const readState = new SharedArrayBuffer(READ_STATE_BYTES);
    const worker = new Worker(this.workerPath, {
      workerData: {
        readLimit: this.perWorkerReadLimit,
        readState,
        agentOptions: this.agentOptions,
        progressIntervalMs: this.progressIntervalMs
      }
    });
    const slot = {
      worker,
      pending: new Map(),
      controlPending: new Map(),
      sessions: new Map(),
      hungJobs: new Map(),
      readState: new Int32Array(readState),
      ready: false,
      draining: false,
      fatalLogged: false,
      lastError: null,
      timer: null,
      dispatched: 0,
      shuttingDown: false,
      resolveShutdownAck: null
    };
    this.slots.add(slot);

    worker.on('message', message => this._onWorkerMessage(slot, message));
    worker.on('error', error => { slot.lastError = error; });
    worker.on('messageerror', error => this._onWorkerCrash(slot, error));
    worker.on('exit', code => {
      if (slot.shuttingDown) return;
      const error = slot.lastError || Object.assign(new Error(`Exit-Code ${code}`), { name: 'Exit' });
      if (slot.ready) this._onWorkerCrash(slot, error);
      else this._onWorkerStartFailed(slot, error);
    });

    return slot;
  }

  _onWorkerMessage(slot, message) {
    if (!message || typeof message !== 'object') return;
    if (message.operations) runtimePerformance.mergeOperations(message.operations);
    if (message.type === 'ready') {
      slot.ready = true;
      this.startFailures = 0;
      this.startFailureLogged = false;
      if (this.crashesInRow < WORKER_FAILURE_LIMIT) this.inlineUntil = 0;
      return;
    }
    if (TERMINAL_JOB_MESSAGES.has(message.type)) this._recordFinishedJob();
    if (message.type === 'shutdown-ack') {
      const resolveAck = slot.resolveShutdownAck;
      slot.resolveShutdownAck = null;
      if (resolveAck) resolveAck();
      return;
    }
    if (message.type === 'fatal') {
      if (!slot.fatalLogged) {
        slot.fatalLogged = true;
        this._log(`Unerwarteter Fehler im Upload-Worker (${describeWorkerError(message.error, message.location)}) - laufende Uploads laufen dort weiter, neue nutzen einen anderen Worker`);
      }
      this._drainSlot(slot);
      return;
    }
    const control = message.type === 'session-result' ? slot.controlPending.get(message.id) : null;
    if (control) {
      slot.controlPending.delete(message.id);
      control(message);
      return;
    }
    const job = slot.pending.get(message.id);
    if (job) {
      job.onMessage(message);
      return;
    }
    if (TERMINAL_JOB_MESSAGES.has(message.type) && slot.hungJobs.delete(message.id)) {
      this._sendReadLimit(slot);
    }
  }

  _onWorkerCrash(slot, error) {
    if (slot.shuttingDown) return;
    this._log(`Upload-Worker unerwartet beendet (${describeWorkerError(error)}) - betroffene Uploads: ${slot.pending.size}`);
    this.crashesInRow += 1;
    if (this.crashesInRow >= WORKER_FAILURE_LIMIT) {
      this.inlineUntil = Date.now() + WORKER_RETRY_MS;
      this._log('Upload-Worker stürzen wiederholt ab - Uploads laufen vorerst im Hauptprozess');
    }
    this._dropSlot(slot);
  }

  _recordFinishedJob() {
    if (this.crashesInRow >= WORKER_FAILURE_LIMIT) this.inlineUntil = 0;
    this.crashesInRow = 0;
  }

  _onWorkerStartFailed(slot, error) {
    this._recordStartFailure(error);
    const { jobs, controls } = this._detachSlot(slot);
    for (const session of slot.sessions.values()) this._moveSessionInline(session);
    slot.sessions.clear();
    for (const handler of controls) handler({ ok: false, startFailed: true });
    for (const job of jobs) job.onStartFailed();
  }

  _recordStartFailure(error) {
    this.startFailures += 1;
    if (this.startFailures >= WORKER_FAILURE_LIMIT) this.inlineUntil = Date.now() + WORKER_RETRY_MS;
    if (this.startFailureLogged) return;
    this.startFailureLogged = true;
    this._log(`Upload-Worker startet nicht (${describeWorkerError(error)}) - Uploads laufen vorerst im Hauptprozess`);
  }

  _acquireSlot() {
    if (Date.now() < this.inlineUntil) return null;
    const available = this._availableSlots();
    let slot = this._selectSlot(available);
    const shouldSpawn = !slot
      || (available.length < this.workerLimit && (slot.pending.size > 0 || slot.sessions.size > 0));
    if (shouldSpawn) {
      try {
        slot = this._spawnWorker();
      } catch (error) {
        this._recordStartFailure(error);
        return null;
      }
    }
    this._keepAlive(slot);
    return slot;
  }

  _keepAlive(slot) {
    clearTimeout(slot.timer);
    slot.timer = null;
    slot.worker.ref();
  }

  _scheduleIdleIfUnused(slot) {
    if (!slot || slot.shuttingDown || !this.slots.has(slot)) return;
    if (slot.pending.size > 0 || slot.controlPending.size > 0 || slot.sessions.size > 0) return;
    if (slot.draining) {
      this._dropSlot(slot);
      return;
    }
    clearTimeout(slot.timer);
    slot.worker.unref();
    slot.timer = setTimeout(() => {
      slot.timer = null;
      if (slot.pending.size === 0 && slot.controlPending.size === 0 && slot.sessions.size === 0) {
        void this._gracefulStopSlot(slot);
      }
    }, this.idleMs);
    slot.timer.unref?.();
  }

  _drainSlot(slot) {
    slot.draining = true;
    this._scheduleIdleIfUnused(slot);
  }

  _replaceHungSlot(slot, id, readOwner = id) {
    slot.hungJobs.set(id, readOwner);
    if (!slot.draining) {
      this._log(`Upload-Worker bestätigt einen Abbruch nicht - er wird ersetzt, dort noch laufende Uploads: ${slot.pending.size}`);
    }
    this._drainSlot(slot);
    if (this.slots.has(slot)) this._sendReadLimit(slot);
  }

  _detachSlot(slot) {
    this.slots.delete(slot);
    slot.shuttingDown = true;
    clearTimeout(slot.timer);
    slot.timer = null;
    const jobs = Array.from(slot.pending.values());
    const controls = Array.from(slot.controlPending.values());
    slot.pending.clear();
    slot.controlPending.clear();
    return { jobs, controls };
  }

  _dropSlot(slot) {
    if (!this.slots.has(slot)) return;
    const { jobs, controls } = this._detachSlot(slot);
    slot.sessions.clear();
    for (const job of jobs) {
      job.onWorkerFailed(createWorkerError('Der Upload-Worker wurde unerwartet beendet', { workerCrashed: true, bodyTransmitted: false }));
    }
    for (const handler of controls) handler({ ok: false, error: createSessionLostError() });
    slot.worker.terminate().catch(() => {});
  }

  async _gracefulStopSlot(slot) {
    if (!this.slots.has(slot)) return;
    const { jobs, controls } = this._detachSlot(slot);
    slot.sessions.clear();

    const shutdownErr = createAbortError('Der Upload-Worker wurde beendet');
    shutdownErr.code = 'UPLOAD_WORKER_SHUTDOWN';
    for (const job of jobs) job.onWorkerFailed(shutdownErr);
    for (const handler of controls) handler({ ok: false, error: shutdownErr });
    try { slot.worker.ref(); } catch {}

    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        slot.resolveShutdownAck = null;
        resolve();
      };
      slot.resolveShutdownAck = finish;
      const timer = setTimeout(finish, SHUTDOWN_ACK_TIMEOUT_MS);
      try {
        slot.worker.postMessage({ type: 'shutdown' });
      } catch {
        finish();
      }
    });

    await settleWithin(slot.worker.terminate(), TERMINATE_TIMEOUT_MS);
  }

  async _runInline(options, inlineSession = null) {
    if (options.mode === 'lease') {
      const { uploadViaLease } = require('./clouddrop-lease');
      const fileId = await uploadViaLease({
        ...options.lease,
        dispatcher: options.dispatcher || this._getInlineAgents().getDispatcher(options),
        signal: options.signal,
        throttle: options.throttle,
        progressCb: options.onProgress
      });
      return { fileId };
    }
    const signal = options.signal || null;
    const throttle = options.throttle && typeof options.throttle.consume === 'function' ? options.throttle : null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const spec = {
      ...options,
      progressIntervalMs: options.progressIntervalMs || this.progressIntervalMs,
      throttleSliceBytes: options.throttleSliceBytes || inferThrottleSliceBytes(throttle, options.maxBytesPerSec)
    };
    const inlineAgents = options.dispatcher ? null : this._getInlineAgents();
    const throttleState = throttle && {
      get maxBps() { return throttle.maxBps; },
      get sliceBytes() { return resolveLiveSliceBytes(options, throttle); }
    };
    return executeUploadTransfer(spec, {
      signal,
      getDispatcher: options.dispatcher ? () => options.dispatcher : s => inlineAgents.getDispatcher(s),
      session: inlineSession,
      onProgress,
      throttleState,
      consumeThrottle: throttle
        ? async (bytes, sig, uploadedBytes, totalBytes) => {
          if (onProgress && uploadedBytes > 0) {
            try { onProgress(uploadedBytes, totalBytes); } catch {}
          }
          await throttle.consume(bytes, sig);
        }
        : null
    });
  }

  upload(options) {
    const signal = options && options.signal ? options.signal : null;
    if (signal && signal.aborted) {
      return Promise.reject(abortReason(signal));
    }
    const session = options._session || null;
    if (session?.closed) {
      return Promise.reject(createAbortError('Upload-Sitzung wurde geschlossen'));
    }
    if (session?.inlineState || options.inline === true || options.dispatcher || isInlineMode()) {
      return this._runInline(options, session?.inlineState || null);
    }
    if (session && (!this.slots.has(session.slot) || session.slot.shuttingDown)) {
      return Promise.reject(createSessionLostError());
    }

    const slot = session ? session.slot : this._acquireSlot();
    if (!slot) return this._runInline(options);
    this._keepAlive(slot);
    const id = ++this.seq;
    slot.dispatched += 1;

    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const throttle = options.throttle && typeof options.throttle.consume === 'function' ? options.throttle : null;

    const spec = {
      url: options.url,
      method: options.method || 'POST',
      mode: options.mode || 'multipart',
      lease: options.lease || null,
      throttleMaxBps: throttle ? throttle.maxBps : undefined,
      filePath: options.filePath,
      fileSize: options.fileSize,
      preamble: options.preamble || null,
      epilogue: options.epilogue || null,
      patches: options.patches || null,
      rangeOffset: options.rangeOffset,
      rangeLength: options.rangeLength,
      headers: options.headers || {},
      headersTimeout: options.headersTimeout,
      bodyTimeout: options.bodyTimeout,
      responseBodyTimeoutMs: options.responseBodyTimeoutMs,
      responseBodyTimeoutMessage: options.responseBodyTimeoutMessage,
      stallTimeoutMs: options.stallTimeoutMs,
      stallMessage: options.stallMessage,
      keepStallTimerForResponse: Boolean(options.keepStallTimerForResponse),
      ignoreRedirectBodyError: Boolean(options.ignoreRedirectBodyError),
      maxResponseBytes: options.maxResponseBytes,
      maxRedirections: options.maxRedirections,
      progressIntervalMs: options.progressIntervalMs || this.progressIntervalMs,
      maxBytesPerSec: options.maxBytesPerSec,
      useRemoteThrottle: Boolean(throttle),
      throttleSliceBytes: options.throttleSliceBytes || inferThrottleSliceBytes(throttle, options.maxBytesPerSec),
      rejectUnauthorized: typeof options.rejectUnauthorized === 'boolean' ? options.rejectUnauthorized : undefined,
      sessionId: session?.sessionId || null,
      enableFileHash: Boolean(options.enableFileHash),
      computeChunkSha256: Boolean(options.computeChunkSha256),
      expectedChunkSha256: options.expectedChunkSha256 || null,
      updateFileHash: Boolean(options.updateFileHash),
      prefetchLength: options.prefetchLength || 0
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let abortRequested = false;
      let abortTimer = null;
      let lastReportedBytes = 0;
      let lastKnownBytes = 0;
      const throttleAbort = new AbortController();
      const ticketAborts = new Map();

      let stopLimitUpdates = null;

      const detach = () => {
        clearTimeout(abortTimer);
        stopLimitUpdates?.();
        throttleAbort.abort();
        if (signal) signal.removeEventListener('abort', onAbort);
        slot.pending.delete(id);
        this._scheduleIdleIfUnused(slot);
      };

      const reportProgress = (uploaded, total) => {
        if (!onProgress || settled || abortRequested) return;
        const clamped = total > 0 ? Math.min(uploaded, total) : uploaded;
        if (clamped < lastReportedBytes) return;
        if (clamped === lastReportedBytes && clamped < total) return;
        lastReportedBytes = clamped;
        lastKnownBytes = Math.max(lastKnownBytes, clamped);
        try { onProgress(clamped, total); } catch {}
      };

      const finishResolve = value => {
        if (settled) return;
        settled = true;
        detach();
        resolve(value);
      };

      const finishReject = error => {
        if (settled) return;
        settled = true;
        detach();
        reject(error);
      };

      const onAbort = () => {
        if (settled || abortRequested) return;
        abortRequested = true;
        throttleAbort.abort(abortReason(signal));
        if (!this.slots.has(slot) || slot.shuttingDown) {
          finishReject(abortReason(signal));
          return;
        }
        slot.worker.postMessage({ type: 'abort', id });
        abortTimer = startAnswerTimer(() => {
          if (settled) return;
          if (slot.pending.delete(id)) this._replaceHungSlot(slot, id, session?.sessionId);
          finishReject(abortReason(signal));
        }, ABORT_CONFIRM_TIMEOUT_MS);
        abortTimer.unref?.();
      };

      const acknowledgeThrottle = (ticket, ok) => {
        if (!this.slots.has(slot) || slot.shuttingDown) return;
        slot.worker.postMessage({ type: 'throttle-ack', id, ticket, ok });
      };

      const sendLimit = () => {
        if (settled || !this.slots.has(slot) || slot.shuttingDown) return;
        slot.worker.postMessage({ type: 'throttle-limit', id, maxBps: throttle.maxBps, sliceBytes: resolveLiveSliceBytes(options, throttle) });
      };

      const throttleSignal = message => {
        if (!message.cancelable) return throttleAbort.signal;
        const ticketAbort = new AbortController();
        ticketAborts.set(message.ticket, ticketAbort);
        return AbortSignal.any([throttleAbort.signal, ticketAbort.signal]);
      };

      const finishThrottle = (ticket, ok) => {
        ticketAborts.delete(ticket);
        acknowledgeThrottle(ticket, ok);
      };

      const job = {
        onMessage: message => {
          if (settled) return;
          if (message.type === 'progress') {
            lastKnownBytes = Math.max(lastKnownBytes, Number(message.uploadedBytes) || 0);
            reportProgress(message.uploadedBytes, message.totalBytes);
            return;
          }
          if (message.type === 'throttle') {
            if (Number.isFinite(message.uploadedBytes) && message.uploadedBytes > lastReportedBytes) {
              reportProgress(message.uploadedBytes, message.totalBytes);
            }
            if (abortRequested || !throttle) {
              acknowledgeThrottle(message.ticket, false);
              return;
            }
            Promise.resolve(throttle.consume(message.bytes, throttleSignal(message))).then(
              () => finishThrottle(message.ticket, !settled && !abortRequested),
              () => finishThrottle(message.ticket, false)
            );
            return;
          }
          if (message.type === 'throttle-cancel') {
            ticketAborts.get(message.ticket)?.abort();
            return;
          }
          if (message.type === 'aborted') {
            const err = abortReason(signal);
            err.bytesSent = Number.isFinite(message.bytesSent) ? message.bytesSent : lastKnownBytes;
            err.bodyTransmitted = Boolean(message.bodyTransmitted);
            finishReject(err);
            return;
          }
          if (message.type === 'result') {
            if (abortRequested || (signal && signal.aborted)) {
              finishReject(abortReason(signal));
              return;
            }
            finishResolve({
              statusCode: message.statusCode,
              headers: message.headers || {},
              bodyText: typeof message.bodyText === 'string' ? message.bodyText : '',
              finalUrl: message.finalUrl || spec.url,
              bytesSent: Number.isFinite(message.bytesSent) ? message.bytesSent : lastKnownBytes,
              bodyTransmitted: Boolean(message.bodyTransmitted),
              chunkSha256: message.chunkSha256 || null,
              aborted: false,
              ...(message.fileId ? { fileId: message.fileId } : {})
            });
            return;
          }
          if (message.type === 'error') {
            if (abortRequested || (signal && signal.aborted)) {
              finishReject(abortReason(signal));
              return;
            }
            const err = deserializeError(message.error);
            if (err.bytesSent === undefined) {
              err.bytesSent = Number.isFinite(message.bytesSent) ? message.bytesSent : lastKnownBytes;
            }
            if (err.bodyTransmitted === undefined) {
              err.bodyTransmitted = Boolean(message.bodyTransmitted);
            }
            if (message.chunkSha256 && !err.chunkSha256) {
              err.chunkSha256 = message.chunkSha256;
            }
            finishReject(err);
          }
        },
        onStartFailed: () => {
          if (settled) return;
          if (abortRequested || (signal && signal.aborted)) {
            finishReject(abortReason(signal));
            return;
          }
          settled = true;
          detach();
          resolve(this._runInline(options, session?.inlineState || null));
        },
        onWorkerFailed: error => {
          if (settled) return;
          if (abortRequested || (signal && signal.aborted)) {
            finishReject(abortReason(signal));
            return;
          }
          if (error.workerCrashed) {
            error.bytesSent = lastKnownBytes;
            if (session) error.restartFile = true;
          }
          finishReject(error);
        }
      };

      slot.pending.set(id, job);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      try {
        slot.worker.postMessage({ type: 'upload', id, spec });
        stopLimitUpdates = throttle?.onLimitChange?.(sendLimit) || null;
      } catch (postErr) {
        this._log(`Upload-Auftrag nicht an den Worker übergeben (${describeWorkerError(postErr)})`);
        finishReject(createWorkerError('Der Upload-Auftrag konnte nicht an den Worker übergeben werden', { bytesSent: 0, bodyTransmitted: false }));
      }
    });
  }

  _sendControl(slot, payload, timeoutMs = 0) {
    if (!this.slots.has(slot) || slot.shuttingDown) {
      return Promise.resolve({ ok: false, error: createSessionLostError() });
    }
    const id = ++this.seq;
    return new Promise(resolve => {
      let timer = null;
      slot.controlPending.set(id, result => {
        clearTimeout(timer);
        this._scheduleIdleIfUnused(slot);
        resolve(result);
      });
      if (timeoutMs > 0) {
        timer = startAnswerTimer(() => {
          if (!slot.controlPending.delete(id)) return;
          this._replaceHungSlot(slot, id, payload.sessionId);
          resolve({ ok: false, error: createSessionLostError() });
        }, timeoutMs);
      }
      slot.worker.postMessage({ ...payload, id });
    });
  }

  _moveSessionInline(session) {
    session.slot = null;
    session.inlineState = createUploadSessionState(session);
    this.inlineSessions.add(session.inlineState);
  }

  createSession({ filePath, fileSize, enableFileHash = false, inline = false, dispatcher = null } = {}) {
    const session = {
      sessionId: `sess-${++this.sessionSeq}`,
      filePath,
      fileSize,
      enableFileHash,
      slot: null,
      inlineState: null,
      closed: false
    };
    const useInline = inline === true || Boolean(dispatcher) || isInlineMode();
    session.slot = useInline ? null : this._acquireSlot();
    if (session.slot) session.slot.sessions.set(session.sessionId, session);
    else this._moveSessionInline(session);

    return {
      sessionId: session.sessionId,
      get inline() {
        return Boolean(session.inlineState);
      },
      uploadChunk: opts => this.upload({
        ...opts,
        mode: 'raw',
        filePath,
        fileSize,
        enableFileHash,
        dispatcher,
        _session: session
      }),
      finalizeHash: async (expectedSize, signal) => {
        if (signal && signal.aborted) throw abortReason(signal);
        if (!session.inlineState) {
          const res = await this._sendControl(session.slot, {
            type: 'session-finalize',
            sessionId: session.sessionId,
            expectedSize
          });
          if (signal && signal.aborted) throw abortReason(signal);
          if (res.ok) return res.clientSha256;
          if (!res.startFailed) throw deserializeError(res.error);
        }
        return finalizeUploadSessionHash(session.inlineState, expectedSize);
      },
      close: async () => {
        if (session.closed) return;
        session.closed = true;
        if (session.inlineState) {
          this.inlineSessions.delete(session.inlineState);
          await settleWithin(disposeUploadSessionState(session.inlineState), SESSION_CLOSE_TIMEOUT_MS);
          return;
        }
        const { slot, sessionId } = session;
        slot.sessions.delete(sessionId);
        if (this.slots.has(slot) && !slot.shuttingDown) {
          await this._sendControl(slot, { type: 'session-close', sessionId }, SESSION_CLOSE_TIMEOUT_MS);
        }
      }
    };
  }

  async shutdown() {
    const inlineStates = Array.from(this.inlineSessions);
    const agents = this.inlineAgents;
    this.inlineSessions.clear();
    this.inlineAgents = null;
    await Promise.all([
      ...Array.from(this.slots, slot => this._gracefulStopSlot(slot)),
      ...inlineStates.map(state => settleWithin(disposeUploadSessionState(state), SESSION_CLOSE_TIMEOUT_MS)),
      settleWithin(agents?.closeAll(), SHUTDOWN_ACK_TIMEOUT_MS)
    ]);
  }
}

class AdaptiveReadPacer {
  constructor(options = {}) {
    this.intervalMs = Number.isSafeInteger(options.intervalMs) && options.intervalMs > 0
      ? options.intervalMs
      : ADAPTIVE_READ_INTERVAL_MS;
    this.configuredDefaultLimit = Number.isSafeInteger(options.configuredDefaultLimit) && options.configuredDefaultLimit > 0
      ? Math.min(MAX_READ_LIMIT, options.configuredDefaultLimit)
      : DEFAULT_UPLOAD_READ_LIMIT;
    this.configuredLeaseLimit = Number.isSafeInteger(options.configuredLeaseLimit) && options.configuredLeaseLimit > 0
      ? Math.min(LEASE_READ_LIMIT_CAP, options.configuredLeaseLimit)
      : resolveLeaseReadLimit(this.configuredDefaultLimit);
    this.effectiveDefaultLimit = this.configuredDefaultLimit;
    this.effectiveLeaseLimit = this.configuredLeaseLimit;
    this.collectTelemetry = typeof options.collectTelemetry === 'function'
      ? options.collectTelemetry
      : () => ({ totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 });
    this.applyLimits = typeof options.applyLimits === 'function' ? options.applyLimits : () => {};
    this.isDisabled = typeof options.isDisabled === 'function' ? options.isDisabled : isAdaptiveReadPacerDisabled;
    this.timer = null;
    this.idleTicks = 0;
    this.lastAvgReadMs = null;
    this.cuts = 0;
    this.raises = 0;
  }

  get defaultFloor() {
    return Math.min(this.configuredDefaultLimit, ADAPTIVE_READ_DEFAULT_FLOOR);
  }

  get leaseFloor() {
    return Math.min(this.configuredLeaseLimit, ADAPTIVE_READ_LEASE_FLOOR);
  }

  get running() {
    return this.timer !== null;
  }

  getStats() {
    return {
      enabled: !this.isDisabled(),
      running: this.running,
      configuredDefaultLimit: this.configuredDefaultLimit,
      configuredLeaseLimit: this.configuredLeaseLimit,
      effectiveDefaultLimit: this.effectiveDefaultLimit,
      effectiveLeaseLimit: this.effectiveLeaseLimit,
      defaultFloor: this.defaultFloor,
      leaseFloor: this.leaseFloor,
      lastAvgReadMs: this.lastAvgReadMs === null ? null : Math.round(this.lastAvgReadMs * 10) / 10,
      idleTicks: this.idleTicks,
      cuts: this.cuts,
      raises: this.raises
    };
  }

  setConfiguredLimits(defaultLimit, leaseLimit) {
    if (!Number.isInteger(defaultLimit) || defaultLimit < 1 || defaultLimit > MAX_READ_LIMIT) {
      throw new Error('Ungültiges Lese-Limit.');
    }
    const nextLeaseLimit = leaseLimit === undefined ? resolveLeaseReadLimit(defaultLimit) : leaseLimit;
    if (!Number.isInteger(nextLeaseLimit) || nextLeaseLimit < 1 || nextLeaseLimit > LEASE_READ_LIMIT_CAP) {
      throw new Error('Ungültiges Lese-Limit.');
    }
    this.configuredDefaultLimit = defaultLimit;
    this.configuredLeaseLimit = nextLeaseLimit;
    this.effectiveDefaultLimit = defaultLimit;
    this.effectiveLeaseLimit = nextLeaseLimit;
    this.idleTicks = 0;
    this.lastAvgReadMs = null;
  }

  reset() {
    this.effectiveDefaultLimit = this.configuredDefaultLimit;
    this.effectiveLeaseLimit = this.configuredLeaseLimit;
    this.idleTicks = 0;
    this.lastAvgReadMs = null;
  }

  start() {
    if (this.timer !== null || this.isDisabled()) return;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  close() {
    this.stop();
    this.reset();
  }

  tick() {
    if (this.isDisabled()) return false;
    const telemetry = this.collectTelemetry() || {};
    const totalMs = Number(telemetry.totalMs) || 0;
    const totalCount = Number(telemetry.totalCount) || 0;
    const activeReads = Number(telemetry.activeReads) || 0;
    const waitingReads = Number(telemetry.waitingReads) || 0;
    let nextDefault = this.effectiveDefaultLimit;
    let nextLease = this.effectiveLeaseLimit;

    if (totalCount > 0) {
      this.idleTicks = 0;
      const avgReadMs = totalMs / totalCount;
      this.lastAvgReadMs = avgReadMs;
      if (avgReadMs >= ADAPTIVE_READ_CUT_MS) {
        nextDefault = Math.max(this.defaultFloor, Math.min(nextDefault - 1, Math.floor(nextDefault * ADAPTIVE_READ_CUT_FACTOR)));
        nextLease = Math.max(this.leaseFloor, Math.min(nextLease - 1, Math.floor(nextLease * ADAPTIVE_READ_CUT_FACTOR)));
        if (nextDefault < this.effectiveDefaultLimit || nextLease < this.effectiveLeaseLimit) this.cuts += 1;
      } else if (avgReadMs <= ADAPTIVE_READ_RAISE_MS) {
        nextDefault = Math.min(this.configuredDefaultLimit, nextDefault + ADAPTIVE_READ_DEFAULT_RAISE_STEP);
        nextLease = Math.min(this.configuredLeaseLimit, nextLease + ADAPTIVE_READ_LEASE_RAISE_STEP);
        if (nextDefault > this.effectiveDefaultLimit || nextLease > this.effectiveLeaseLimit) this.raises += 1;
      }
    } else if (activeReads === 0 && waitingReads === 0) {
      this.idleTicks += 1;
      if (this.idleTicks >= ADAPTIVE_READ_IDLE_RECOVERY_TICKS) {
        nextDefault = this.configuredDefaultLimit;
        nextLease = this.configuredLeaseLimit;
      }
    } else {
      this.idleTicks = 0;
    }

    if (nextDefault === this.effectiveDefaultLimit && nextLease === this.effectiveLeaseLimit) {
      return false;
    }
    this.effectiveDefaultLimit = nextDefault;
    this.effectiveLeaseLimit = nextLease;
    this.applyLimits(nextDefault, nextLease);
    return true;
  }
}

let defaultPool = null;
let leasePool = null;
let configuredReadLimit = DEFAULT_UPLOAD_READ_LIMIT;

const adaptiveReadPacer = new AdaptiveReadPacer({
  configuredDefaultLimit: configuredReadLimit,
  configuredLeaseLimit: resolveLeaseReadLimit(configuredReadLimit),
  collectTelemetry: () => {
    const def = defaultPool ? defaultPool.drainReadTelemetry() : { totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 };
    const lease = leasePool ? leasePool.drainReadTelemetry() : { totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 };
    return {
      totalMs: def.totalMs + lease.totalMs,
      totalCount: def.totalCount + lease.totalCount,
      activeReads: def.activeReads + lease.activeReads,
      waitingReads: def.waitingReads + lease.waitingReads
    };
  },
  applyLimits: (nextDefault, nextLease) => {
    if (defaultPool && defaultPool.totalReadLimit !== nextDefault) defaultPool.setReadLimit(nextDefault);
    if (leasePool && leasePool.totalReadLimit !== nextLease) leasePool.setReadLimit(nextLease);
  }
});

function getDefaultUploadWorkerPool() {
  if (!defaultPool) {
    defaultPool = new UploadWorkerPool({ totalReadLimit: adaptiveReadPacer.effectiveDefaultLimit });
    adaptiveReadPacer.start();
  }
  return defaultPool;
}

function uploadStreamInWorker(options) {
  return getDefaultUploadWorkerPool().upload(options);
}

function createUploadWorkerSession(options) {
  return getDefaultUploadWorkerPool().createSession(options);
}

async function uploadLeaseInWorker({ progressCb, signal, throttle, dispatcher, ...lease }) {
  if (!leasePool) {
    leasePool = new UploadWorkerPool({ maxWorkers: 1, totalReadLimit: adaptiveReadPacer.effectiveLeaseLimit, idleMs: LEASE_WORKER_IDLE_MS });
    adaptiveReadPacer.start();
  }
  const { fileId } = await leasePool.upload({ mode: 'lease', lease, dispatcher, onProgress: progressCb, signal, throttle });
  return fileId;
}

async function shutdownUploadWorkerPool() {
  adaptiveReadPacer.close();
  const pools = [defaultPool, leasePool].filter(Boolean);
  defaultPool = null;
  leasePool = null;
  await Promise.all(pools.map(pool => pool.shutdown()));
}

function getUploadWorkerPoolStats() {
  return (defaultPool || new UploadWorkerPool({ totalReadLimit: adaptiveReadPacer.effectiveDefaultLimit })).getStats();
}

function getUploadDiskReads() {
  const mainProcess = getUploadReadSnapshot();
  const { slots: _slots, ...workerPool } = getUploadWorkerPoolStats();
  const lease = leasePool
    ? leasePool.getStats()
    : { workers: 0, pending: 0, activeReads: 0, waitingReads: 0, totalReadCap: adaptiveReadPacer.effectiveLeaseLimit };
  return {
    limit: configuredReadLimit,
    effectiveLimit: adaptiveReadPacer.effectiveDefaultLimit,
    active: mainProcess.active + workerPool.activeReads + lease.activeReads,
    waiting: mainProcess.waiting + workerPool.waitingReads + lease.waitingReads,
    mainProcess,
    workerPool,
    leaseWorker: {
      workers: lease.workers,
      pending: lease.pending,
      activeReads: lease.activeReads,
      waitingReads: lease.waitingReads,
      totalReadCap: lease.totalReadCap,
      effectiveLimit: adaptiveReadPacer.effectiveLeaseLimit
    },
    adaptivePacer: adaptiveReadPacer.getStats()
  };
}

function setUploadDiskReadLimit(value) {
  setUploadReadLimit(value);
  configuredReadLimit = value;
  const leaseLimit = resolveLeaseReadLimit(value);
  adaptiveReadPacer.setConfiguredLimits(value, leaseLimit);
  if (defaultPool) defaultPool.setReadLimit(value);
  if (leasePool) leasePool.setReadLimit(leaseLimit);
  return getUploadDiskReads();
}

function setUploadWorkerLogger(logger) {
  uploadWorkerLogger = typeof logger === 'function' ? logger : null;
}

module.exports = {
  UploadWorkerPool,
  AdaptiveReadPacer,
  getDefaultUploadWorkerPool,
  uploadStreamInWorker,
  createUploadWorkerSession,
  uploadLeaseInWorker,
  shutdownUploadWorkerPool,
  getUploadWorkerPoolStats,
  getUploadDiskReads,
  setUploadDiskReadLimit,
  setUploadWorkerLogger,
  resolveMaxWorkers,
  resolvePerWorkerReadLimit,
  resolveLeaseReadLimit,
  LEASE_READ_LIMIT_CAP,
  isInlineMode,
  isAdaptiveReadPacerDisabled,
  UPLOAD_AGENT_OPTIONS
};
