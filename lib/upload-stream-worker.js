'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { isMainThread, parentPort, workerData } = require('node:worker_threads');
const { request, Agent } = require('undici');
const { createUploadFileReader, readUploadFile, admitUploadRead, retryFs, DEFAULT_UPLOAD_READ_LIMIT } = require('./upload-file-io');
const { applyPatches } = require('./matroska-attachments');
const { UNDICI_HTTP_PARSER_SYMBOL } = require('./http-error-utils');
const { runtimePerformance } = require('./performance-monitor');
const Throttle = require('./throttle');

const DEFAULT_PROGRESS_INTERVAL_MS = 200;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const MAX_REDIRECT_BODY_BYTES = 64 * 1024;
const SOCKET_BUFFER_BYTES = 256 * 1024;
const HASH_SLICE_BYTES = 1024 * 1024;
const RANGE_READ_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_FATAL_REPORTS = 50;
const READ_STATE_ACTIVE = 0;
const READ_STATE_WAITING = 1;
const READ_STATE_MS_SUM = 2;
const READ_STATE_COUNT = 3;
const READ_STATE_BYTES = 4 * Int32Array.BYTES_PER_ELEMENT;
const MAX_READ_SAMPLE_MS = 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FILE_CONTENT_ERROR_CODES = new Set(['ERR_UNEXPECTED_EOF', 'FILE_CHANGED_MID_UPLOAD']);

const DEFAULT_AGENT_OPTIONS = {
  connectTimeout: 15_000,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connect: {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: SOCKET_BUFFER_BYTES
  }
};

const LEASE_ERROR_FLAGS = ['leaseStarted', 'leaseFallback', 'accountError', 'fileRejected', 'storageFull'];

function mergeAgentOptions(baseOptions, overrides) {
  const base = baseOptions && typeof baseOptions === 'object' ? baseOptions : DEFAULT_AGENT_OPTIONS;
  const baseConnect = base.connect && typeof base.connect === 'object' ? base.connect : DEFAULT_AGENT_OPTIONS.connect;
  if (!overrides || typeof overrides !== 'object') {
    return { ...base, connect: { ...baseConnect } };
  }
  const overConnect = overrides.connect && typeof overrides.connect === 'object' ? overrides.connect : {};
  return {
    ...base,
    ...overrides,
    connect: {
      ...baseConnect,
      ...overConnect
    }
  };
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

function toBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return null;
}

function normalizePatches(rawPatches) {
  if (!Array.isArray(rawPatches) || rawPatches.length === 0) return [];
  const out = [];
  for (const patch of rawPatches) {
    if (!patch || typeof patch !== 'object') continue;
    const bytes = toBuffer(patch.bytes);
    if (bytes && bytes.length > 0 && Number.isSafeInteger(patch.offset) && patch.offset >= 0) {
      out.push({ offset: patch.offset, bytes });
    }
  }
  return out;
}

function normalizeResponseHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return out;
}

function serializeError(error, depth = 0) {
  if (!error || typeof error !== 'object') {
    return { name: 'Error', message: String(error || 'Upload error') };
  }
  const out = {
    name: typeof error.name === 'string' && error.name ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error)
  };
  if (error.code !== undefined) out.code = error.code;
  if (error.errno !== undefined) out.errno = error.errno;
  if (error.syscall !== undefined) out.syscall = error.syscall;
  if (error.status !== undefined) out.status = error.status;
  if (error.statusCode !== undefined) out.statusCode = error.statusCode;
  if (error.httpStatus !== undefined) out.httpStatus = error.httpStatus;
  if (error.transientNetwork !== undefined) out.transientNetwork = Boolean(error.transientNetwork);
  if (error.stalled !== undefined) out.stalled = Boolean(error.stalled);
  if (error.phase !== undefined) out.phase = error.phase;
  if (error.responseBody !== undefined) out.responseBody = error.responseBody;
  if (error.bytesSent !== undefined) out.bytesSent = error.bytesSent;
  if (error.bodyTransmitted !== undefined) out.bodyTransmitted = Boolean(error.bodyTransmitted);
  if (error.chunkSha256 !== undefined) out.chunkSha256 = error.chunkSha256;
  if (error.restartFile !== undefined) out.restartFile = Boolean(error.restartFile);
  if (error.localFile !== undefined) out.localFile = Boolean(error.localFile);
  for (const flag of LEASE_ERROR_FLAGS) {
    if (error[flag] !== undefined) out[flag] = Boolean(error[flag]);
  }
  if (typeof error.reason === 'string') out.reason = error.reason;
  if (error[UNDICI_HTTP_PARSER_SYMBOL] === true) out.isUndiciHttpParser = true;
  if (error.cause && depth < 8) {
    out.cause = serializeError(error.cause, depth + 1);
  }
  return out;
}

function deserializeError(info, depth = 0) {
  if (!info || typeof info !== 'object') {
    return new Error(String(info || 'Upload error'));
  }
  const err = new Error(typeof info.message === 'string' ? info.message : 'Upload error');
  if (typeof info.name === 'string' && info.name) err.name = info.name;
  if (info.code !== undefined) err.code = info.code;
  if (info.errno !== undefined) err.errno = info.errno;
  if (info.syscall !== undefined) err.syscall = info.syscall;
  if (info.status !== undefined) err.status = info.status;
  if (info.statusCode !== undefined) err.statusCode = info.statusCode;
  if (info.httpStatus !== undefined) err.httpStatus = info.httpStatus;
  if (info.transientNetwork !== undefined) err.transientNetwork = Boolean(info.transientNetwork);
  if (info.stalled !== undefined) err.stalled = Boolean(info.stalled);
  if (info.phase !== undefined) err.phase = info.phase;
  if (info.responseBody !== undefined) err.responseBody = info.responseBody;
  if (info.bytesSent !== undefined) err.bytesSent = info.bytesSent;
  if (info.bodyTransmitted !== undefined) err.bodyTransmitted = Boolean(info.bodyTransmitted);
  if (info.chunkSha256 !== undefined) err.chunkSha256 = info.chunkSha256;
  if (info.restartFile !== undefined) err.restartFile = Boolean(info.restartFile);
  if (info.localFile !== undefined) err.localFile = Boolean(info.localFile);
  for (const flag of LEASE_ERROR_FLAGS) {
    if (info[flag] !== undefined) err[flag] = Boolean(info[flag]);
  }
  if (typeof info.reason === 'string') err.reason = info.reason;
  if (info.isUndiciHttpParser === true) err[UNDICI_HTTP_PARSER_SYMBOL] = true;
  if (info.cause && depth < 8) {
    err.cause = deserializeError(info.cause, depth + 1);
  }
  return err;
}

function errorLocation(error) {
  const match = /[^\\/\s()]+\.[cm]?js:\d+/.exec(typeof error?.stack === 'string' ? error.stack : '');
  return match ? match[0] : '';
}

function markLocalFileError(error) {
  if (error && typeof error === 'object' && (error.syscall || FILE_CONTENT_ERROR_CODES.has(error.code))) {
    error.localFile = true;
  }
  return error;
}

async function* withLocalFileErrors(source) {
  try {
    yield* source;
  } catch (err) {
    throw markLocalFileError(err);
  }
}

function openUploadFile(filePath, admitFn, signal) {
  return admitFn(signal, () => retryFs(() => fs.promises.open(filePath, 'r'), signal)).catch(err => {
    throw markLocalFileError(err);
  });
}

function yieldImmediate() {
  return new Promise(resolve => setImmediate(resolve));
}

function recordReadSample(readState, durationMs) {
  if (!readState || readState.length <= READ_STATE_COUNT || !Number.isFinite(durationMs)) return;
  const clamped = Math.max(0, Math.min(MAX_READ_SAMPLE_MS, Math.round(durationMs)));
  Atomics.add(readState, READ_STATE_MS_SUM, clamped);
  Atomics.add(readState, READ_STATE_COUNT, 1);
}

async function readFully(fh, buf, length, offset, signal, onReadSample = null) {
  let done = 0;
  while (done < length) {
    if (signal && signal.aborted) throw abortReason(signal);
    const step = Math.min(RANGE_READ_CHUNK_BYTES, length - done);
    const readStarted = onReadSample ? runtimePerformance.monotonic() : 0;
    const { bytesRead } = await retryFs(() => fh.read(buf, done, step, offset + done), signal).catch(err => {
      throw markLocalFileError(err);
    });
    if (onReadSample && bytesRead > 0) onReadSample(runtimePerformance.monotonic() - readStarted);
    if (bytesRead <= 0) {
      const err = new Error(`Datei endet unerwartet bei Byte ${offset + done}`);
      err.code = 'ERR_UNEXPECTED_EOF';
      throw markLocalFileError(err);
    }
    done += bytesRead;
  }
}

async function sha256HexAsync(buffer, signal, fileHash = null) {
  const chunkHash = crypto.createHash('sha256');
  for (let offset = 0; offset < buffer.length; offset += HASH_SLICE_BYTES) {
    if (signal && signal.aborted) throw abortReason(signal);
    const slice = buffer.subarray(offset, Math.min(offset + HASH_SLICE_BYTES, buffer.length));
    chunkHash.update(slice);
    if (fileHash) fileHash.update(slice);
    if (offset + HASH_SLICE_BYTES < buffer.length) {
      await yieldImmediate();
    }
  }
  return chunkHash.digest('hex');
}

function createAgentRegistry(baseAgentOptions) {
  const options = mergeAgentOptions(DEFAULT_AGENT_OPTIONS, baseAgentOptions);
  const defaultAgent = new Agent(options);
  const agentsByTlsMode = new Map();

  function getDispatcher(spec) {
    if (typeof spec?.rejectUnauthorized !== 'boolean') return defaultAgent;
    let agent = agentsByTlsMode.get(spec.rejectUnauthorized);
    if (!agent) {
      agent = new Agent(mergeAgentOptions(options, { connect: { rejectUnauthorized: spec.rejectUnauthorized } }));
      agentsByTlsMode.set(spec.rejectUnauthorized, agent);
    }
    return agent;
  }

  async function closeAll() {
    const agents = [defaultAgent, ...agentsByTlsMode.values()];
    agentsByTlsMode.clear();
    await Promise.all(agents.map(agent => Promise.resolve(agent.close()).catch(() => {})));
  }

  return { getDispatcher, closeAll };
}

function createUploadSessionState({ sessionId, filePath, fileSize, enableFileHash = false }) {
  return {
    sessionId,
    filePath,
    fileSize,
    fh: null,
    buffer: null,
    spareBuffer: null,
    prefetch: null,
    enableFileHash: Boolean(enableFileHash),
    fileHash: enableFileHash ? crypto.createHash('sha256') : null,
    nextHashOffset: 0,
    hashFinalized: false,
    hashCorrupted: false,
    closed: false,
    inFlightRead: null
  };
}

async function ensureSessionHandle(session, admitFn, signal) {
  if (session.closed) throw createAbortError('Upload-Sitzung wurde geschlossen');
  if (session.fh) return session.fh;
  const fh = await openUploadFile(session.filePath, admitFn, signal);
  if (session.closed) {
    await fh.close().catch(() => {});
    throw createAbortError('Upload-Sitzung wurde geschlossen');
  }
  session.fh = fh;
  return fh;
}

function startSessionPrefetch(session, fh, offset, length, admitFn, onReadSample = null) {
  if (!(length > 0) || session.closed || session.prefetch) return;
  if (!session.spareBuffer || session.spareBuffer.length < length) {
    session.spareBuffer = Buffer.allocUnsafe(length);
  }
  const buffer = session.spareBuffer;
  const controller = new AbortController();
  const done = admitFn(controller.signal, () => readFully(fh, buffer, length, offset, controller.signal, onReadSample)).then(() => true, () => false);
  session.prefetch = { offset, length, controller, done };
}

async function takeSessionPrefetch(session, offset, length, signal) {
  const { prefetch } = session;
  if (!prefetch || prefetch.offset !== offset || prefetch.length !== length) return false;
  const onAbort = () => prefetch.controller.abort(abortReason(signal));
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const complete = await prefetch.done;
  if (signal) signal.removeEventListener('abort', onAbort);
  session.prefetch = null;
  if (signal && signal.aborted) throw abortReason(signal);
  if (complete) [session.buffer, session.spareBuffer] = [session.spareBuffer, session.buffer];
  return complete;
}

async function readSessionRange(session, fh, offset, length, admitFn, signal, onReadSample = null) {
  if (!await takeSessionPrefetch(session, offset, length, signal)) {
    if (!session.buffer || session.buffer.length < length) {
      session.buffer = Buffer.allocUnsafe(Math.max(1, length));
    }
    const { buffer } = session;
    await admitFn(signal, () => readFully(fh, buffer, length, offset, signal, onReadSample));
  }
  return session.buffer.subarray(0, length);
}

function finalizeUploadSessionHash(session, expectedSize) {
  if (!session || session.closed || !session.fileHash || session.hashCorrupted || session.hashFinalized) {
    const err = new Error('Die Prüfsumme der Datei ist nicht verfügbar');
    err.restartFile = true;
    throw err;
  }
  if (Number.isFinite(expectedSize) && session.nextHashOffset !== expectedSize) {
    const err = new Error(`Die Prüfsumme umfasst ${session.nextHashOffset} statt ${expectedSize} Bytes`);
    err.restartFile = true;
    throw err;
  }
  session.hashFinalized = true;
  return session.fileHash.digest('hex');
}

async function disposeUploadSessionState(session) {
  if (!session) return;
  session.closed = true;
  if (session.inFlightRead) {
    await session.inFlightRead.catch(() => {});
    session.inFlightRead = null;
  }
  if (session.prefetch) {
    session.prefetch.controller.abort(createAbortError('Upload-Sitzung wurde geschlossen'));
    await session.prefetch.done;
    session.prefetch = null;
  }
  if (session.fh) {
    const fh = session.fh;
    session.fh = null;
    await fh.close().catch(() => {});
  }
  session.buffer = null;
  session.spareBuffer = null;
  session.fileHash = null;
}

async function readResponseBodyCapped(body, statusCode, headers, maxBytes, signal, timeoutMs, timeoutMessage) {
  if (!body) return '';
  if (signal && signal.aborted) {
    if (typeof body.destroy === 'function') {
      try { body.destroy(); } catch {}
    }
    throw abortReason(signal);
  }
  const rawType = headers ? headers['content-type'] : '';
  const contentType = Array.isArray(rawType) ? rawType[0] : String(rawType || '');
  const isRedirect = statusCode >= 300 && statusCode < 400;
  const isExpectedJson = statusCode >= 200 && statusCode < 300 && /json/i.test(contentType);
  const limit = isRedirect ? Math.min(maxBytes, MAX_REDIRECT_BODY_BYTES) : maxBytes;

  const readCore = async () => {
    if (isExpectedJson || typeof body[Symbol.asyncIterator] !== 'function') {
      const text = typeof body.text === 'function' ? await body.text() : '';
      return isExpectedJson ? text : text.slice(0, limit);
    }
    const chunks = [];
    let total = 0;
    let truncated = false;
    for await (const chunk of body) {
      if (signal && signal.aborted) {
        if (typeof body.destroy === 'function') {
          try { body.destroy(); } catch {}
        }
        throw abortReason(signal);
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.length > limit) {
        const remaining = limit - total;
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
  };

  if (!(timeoutMs > 0) && !signal) {
    return readCore();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const destroyBody = () => {
      if (typeof body.destroy === 'function') {
        try { body.destroy(); } catch {}
      }
    };
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyBody();
      reject(abortReason(signal));
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        destroyBody();
        const err = new Error(timeoutMessage || 'Upload-Antwort Zeitüberschreitung');
        err.code = 'RESPONSE_BODY_TIMEOUT';
        err.transientNetwork = true;
        reject(err);
      }, timeoutMs);
      timer.unref?.();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve(readCore()).then(
      text => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(text);
      },
      err => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal && signal.aborted) {
          reject(abortReason(signal));
          return;
        }
        reject(err);
      }
    );
  });
}

async function* readFileRangeStream(filePath, rangeOffset, rangeLength, signal, admitFn, existingHandle = null, onReadSample = null) {
  signal?.throwIfAborted();
  const fh = existingHandle || await openUploadFile(filePath, admitFn, signal);
  const ownsHandle = !existingHandle;
  const readAbort = new AbortController();
  const onParentAbort = () => readAbort.abort(abortReason(signal));
  if (signal) {
    if (signal.aborted) readAbort.abort(abortReason(signal));
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const readSignal = readAbort.signal;
  const chunkCap = Math.min(RANGE_READ_CHUNK_BYTES, Math.max(1, rangeLength));
  const buffers = [Buffer.allocUnsafe(chunkCap), Buffer.allocUnsafe(chunkCap)];
  let pendingRead = null;

  const startPrefetch = (slotIdx, pos, remaining) => {
    const toRead = Math.min(chunkCap, remaining);
    const promise = admitFn(readSignal, async () => {
      const target = buffers[slotIdx];
      await readFully(fh, target, toRead, pos, readSignal, onReadSample);
      return target.subarray(0, toRead);
    });
    promise.catch(() => {});
    return promise;
  };

  try {
    let offset = rangeOffset;
    let remaining = rangeLength;
    let slotIdx = 0;
    if (remaining > 0) {
      pendingRead = startPrefetch(slotIdx, offset, remaining);
    }
    while (remaining > 0) {
      const current = pendingRead;
      pendingRead = null;
      const chunk = await current;
      signal?.throwIfAborted();
      offset += chunk.length;
      remaining -= chunk.length;
      if (remaining > 0) {
        const nextIdx = (slotIdx + 1) % 2;
        pendingRead = startPrefetch(nextIdx, offset, remaining);
        slotIdx = nextIdx;
      }
      yield chunk;
    }
  } finally {
    readAbort.abort(signal?.aborted ? abortReason(signal) : createAbortError());
    if (pendingRead) {
      await pendingRead.catch(() => {});
      pendingRead = null;
    }
    if (signal) signal.removeEventListener('abort', onParentAbort);
    if (ownsHandle) {
      await fh.close().catch(() => {});
    }
  }
}

function isLimited(throttleState) {
  return !(typeof throttleState?.maxBps === 'number' && throttleState.maxBps <= 0);
}

function resolveThrottleSliceBytes(maxBytesPerSec, explicitSliceBytes) {
  if (Number.isSafeInteger(explicitSliceBytes) && explicitSliceBytes >= 4096) {
    return explicitSliceBytes;
  }
  if (Number.isFinite(maxBytesPerSec) && maxBytesPerSec > 0 && maxBytesPerSec < 8 * 1024 * 1024) {
    return Math.max(16 * 1024, Math.min(SOCKET_BUFFER_BYTES, Math.floor(maxBytesPerSec / 4)));
  }
  return 0;
}

async function executeUploadTransfer(spec, runtime = {}) {
  const signal = runtime.signal || null;
  if (signal && signal.aborted) throw abortReason(signal);

  const onProgress = typeof runtime.onProgress === 'function' ? runtime.onProgress : null;
  const consumeRemoteThrottle = typeof runtime.consumeThrottle === 'function' ? runtime.consumeThrottle : null;
  const throttleState = runtime.throttleState || null;
  const isRemotelyLimited = () => Boolean(consumeRemoteThrottle) && isLimited(throttleState);
  const readFileFn = typeof runtime.readUploadFile === 'function' ? runtime.readUploadFile : readUploadFile;
  const admitFn = typeof runtime.admitUploadRead === 'function' ? runtime.admitUploadRead : admitUploadRead;
  const onReadSample = typeof runtime.onReadSample === 'function' ? runtime.onReadSample : null;
  const getDispatcher = typeof runtime.getDispatcher === 'function'
    ? runtime.getDispatcher
    : () => runtime.dispatcher;
  const session = runtime.session || null;

  const mode = spec.mode === 'raw' ? 'raw' : 'multipart';
  const filePath = spec.filePath;
  const fileSize = Number.isFinite(spec.fileSize) && spec.fileSize >= 0 ? spec.fileSize : 0;
  const rangeOffset = Number.isSafeInteger(spec.rangeOffset) && spec.rangeOffset >= 0 ? spec.rangeOffset : 0;
  const rangeLength = Number.isSafeInteger(spec.rangeLength) && spec.rangeLength >= 0
    ? spec.rangeLength
    : Math.max(0, fileSize - rangeOffset);
  const progressTotalBytes = mode === 'raw' ? rangeLength : fileSize;
  const progressIntervalMs = Number.isSafeInteger(spec.progressIntervalMs) && spec.progressIntervalMs > 0
    ? spec.progressIntervalMs
    : DEFAULT_PROGRESS_INTERVAL_MS;
  const maxResponseBytes = Number.isSafeInteger(spec.maxResponseBytes) && spec.maxResponseBytes > 0
    ? spec.maxResponseBytes
    : MAX_RESPONSE_BODY_BYTES;
  const maxRedirections = Number.isSafeInteger(spec.maxRedirections) && spec.maxRedirections > 0
    ? spec.maxRedirections
    : 0;
  const headersTimeout = Number.isFinite(spec.headersTimeout) && spec.headersTimeout > 0
    ? spec.headersTimeout
    : 1800000;
  const bodyTimeout = Number.isFinite(spec.bodyTimeout) && spec.bodyTimeout > 0
    ? spec.bodyTimeout
    : 1800000;
  const responseBodyTimeoutMs = Number.isFinite(spec.responseBodyTimeoutMs) && spec.responseBodyTimeoutMs > 0
    ? spec.responseBodyTimeoutMs
    : 0;
  const stallTimeoutMs = Number.isFinite(spec.stallTimeoutMs) && spec.stallTimeoutMs > 0
    ? spec.stallTimeoutMs
    : 0;
  const keepStallTimerForResponse = Boolean(spec.keepStallTimerForResponse);
  const ignoreRedirectBodyError = Boolean(spec.ignoreRedirectBodyError);

  const maxSliceBytes = mode === 'raw' ? SOCKET_BUFFER_BYTES : Infinity;
  const preambleBuf = mode === 'multipart' ? toBuffer(spec.preamble) : null;
  const epilogueBuf = mode === 'multipart' ? toBuffer(spec.epilogue) : null;
  const patches = normalizePatches(spec.patches);

  const maxBytesPerSec = Number(spec.maxBytesPerSec || 0);
  const localThrottle = Number.isFinite(maxBytesPerSec) && maxBytesPerSec > 0
    ? new Throttle(maxBytesPerSec)
    : null;
  const specSliceBytes = resolveThrottleSliceBytes(maxBytesPerSec, spec.throttleSliceBytes);
  const getSliceBytes = () => {
    if (!localThrottle && !isRemotelyLimited()) return maxSliceBytes;
    const sliceBytes = throttleState?.sliceBytes ?? specSliceBytes;
    return sliceBytes > 0 ? Math.min(maxSliceBytes, sliceBytes) : maxSliceBytes;
  };

  let preparedRawBuffer = null;
  let chunkSha256 = null;

  if (mode === 'raw' && spec.computeChunkSha256) {
    let buf;
    let sessionHandle = null;
    if (session) {
      sessionHandle = await ensureSessionHandle(session, admitFn, signal);
      const readPromise = readSessionRange(session, sessionHandle, rangeOffset, rangeLength, admitFn, signal, onReadSample);
      session.inFlightRead = readPromise;
      try {
        buf = await readPromise;
      } finally {
        if (session.inFlightRead === readPromise) session.inFlightRead = null;
      }
    } else {
      buf = Buffer.allocUnsafe(rangeLength);
      const fh = await openUploadFile(filePath, admitFn, signal);
      try {
        await admitFn(signal, () => readFully(fh, buf, rangeLength, rangeOffset, signal, onReadSample));
      } finally {
        await fh.close().catch(() => {});
      }
    }
    if (patches.length > 0) {
      buf = applyPatches(buf, rangeOffset, patches);
    }
    const shouldUpdateFileHash = Boolean(
      spec.updateFileHash
      && session
      && session.fileHash
      && !session.hashFinalized
      && !session.hashCorrupted
      && rangeOffset === session.nextHashOffset
    );
    try {
      chunkSha256 = await sha256HexAsync(buf, signal, shouldUpdateFileHash ? session.fileHash : null);
      if (shouldUpdateFileHash) {
        session.nextHashOffset = rangeOffset + buf.length;
      }
    } catch (hashErr) {
      if (shouldUpdateFileHash && session) session.hashCorrupted = true;
      throw hashErr;
    }
    if (spec.expectedChunkSha256 && chunkSha256 !== spec.expectedChunkSha256) {
      const err = new Error('Datei wurde während des Uploads verändert');
      err.code = 'FILE_CHANGED_MID_UPLOAD';
      err.restartFile = true;
      throw markLocalFileError(err);
    }
    if (session) startSessionPrefetch(session, sessionHandle, rangeOffset + rangeLength, Number(spec.prefetchLength), admitFn, onReadSample);
    preparedRawBuffer = buf;
  }

  let currentUrl = String(spec.url);
  let currentMethod = String(spec.method || 'POST').toUpperCase();
  let currentHeaders = { ...(spec.headers && typeof spec.headers === 'object' ? spec.headers : {}) };
  if (chunkSha256) {
    currentHeaders['X-Chunk-SHA256'] = chunkSha256;
  }
  let includeBody = currentMethod !== 'GET' && currentMethod !== 'HEAD';
  let redirects = 0;

  let bytesSent = 0;
  let bodyTransmitted = false;

  for (;;) {
    if (signal && signal.aborted) throw abortReason(signal);

    const reqAbort = new AbortController();
    const bodyAbort = new AbortController();
    let stalled = false;
    let stallError = null;
    let stallTimer = null;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const armStallTimer = () => {
      if (!(stallTimeoutMs > 0)) return;
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stalled = true;
        const err = new Error(
          spec.stallMessage
            || `Upload abgebrochen (keine Datenübertragung seit ${Math.round(stallTimeoutMs / 1000)}s)`
        );
        err.transientNetwork = true;
        err.stalled = true;
        err.code = 'ETIMEDOUT';
        stallError = err;
        bodyAbort.abort(err);
        reqAbort.abort(err);
      }, stallTimeoutMs);
      stallTimer.unref?.();
    };

    const onParentAbort = () => {
      clearStallTimer();
      const reason = abortReason(signal);
      bodyAbort.abort(reason);
      reqAbort.abort(reason);
    };
    if (signal) {
      if (signal.aborted) {
        onParentAbort();
        throw abortReason(signal);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    bytesSent = 0;
    bodyTransmitted = false;
    let lastProgressAt = Date.now();
    let emittedFinalProgress = false;

    const reportProgress = (uploaded) => {
      if (!onProgress) return;
      const isFinal = progressTotalBytes > 0 && uploaded >= progressTotalBytes;
      if (isFinal && emittedFinalProgress) return;
      const now = Date.now();
      if (isFinal) {
        emittedFinalProgress = true;
        lastProgressAt = now;
        onProgress(progressTotalBytes, progressTotalBytes);
        return;
      }
      if (!isRemotelyLimited() && now - lastProgressAt >= progressIntervalMs) {
        lastProgressAt = now;
        onProgress(uploaded, progressTotalBytes);
      }
    };

    const consumeThrottle = async (bytes) => {
      const remotelyLimited = isRemotelyLimited();
      if (!localThrottle && !remotelyLimited) return;
      clearStallTimer();
      if (localThrottle) {
        await localThrottle.consume(bytes, bodyAbort.signal);
        bodyAbort.signal.throwIfAborted();
      }
      if (remotelyLimited) {
        await consumeRemoteThrottle(bytes, bodyAbort.signal, bytesSent, progressTotalBytes);
        bodyAbort.signal.throwIfAborted();
      }
    };

    const sendChunk = async function* (chunk, { reusedBuffer = false } = {}) {
      for (let pos = 0; pos < chunk.length;) {
        bodyAbort.signal.throwIfAborted();
        const slice = chunk.subarray(pos, Math.min(pos + getSliceBytes(), chunk.length));
        const canOutliveBuffer = reusedBuffer && slice.length < SOCKET_BUFFER_BYTES;
        pos += slice.length;
        await consumeThrottle(slice.length);
        armStallTimer();
        bytesSent += slice.length;
        yield canOutliveBuffer ? Buffer.from(slice) : slice;
        armStallTimer();
        reportProgress(bytesSent);
      }
    };

    const createBodyGenerator = () => {
      if (!includeBody) return null;
      return (async function* generateBody() {
        armStallTimer();
        try {
          if (mode === 'multipart') {
            if (preambleBuf && preambleBuf.length > 0) {
              yield preambleBuf;
              armStallTimer();
            }
            for await (const rawChunk of withLocalFileErrors(readFileFn(filePath, bodyAbort.signal, { expectedSize: fileSize }))) {
              bodyAbort.signal.throwIfAborted();
              const patchedChunk = patches.length > 0 ? applyPatches(rawChunk, bytesSent, patches) : rawChunk;
              yield* sendChunk(patchedChunk, { reusedBuffer: patchedChunk === rawChunk });
            }
            armStallTimer();
            if (epilogueBuf && epilogueBuf.length > 0) {
              yield epilogueBuf;
            }
            bodyTransmitted = true;
            if (keepStallTimerForResponse) {
              armStallTimer();
            }
          } else if (preparedRawBuffer) {
            yield* sendChunk(preparedRawBuffer);
            bodyTransmitted = true;
            if (keepStallTimerForResponse) {
              armStallTimer();
            }
          } else {
            const useWholeFileReader = !session && rangeOffset === 0 && rangeLength === fileSize;
            const sessionHandle = session ? await ensureSessionHandle(session, admitFn, bodyAbort.signal) : null;
            const source = useWholeFileReader
              ? withLocalFileErrors(readFileFn(filePath, bodyAbort.signal, { expectedSize: fileSize }))
              : readFileRangeStream(filePath, rangeOffset, rangeLength, bodyAbort.signal, admitFn, sessionHandle, onReadSample);
            let chunkOffset = rangeOffset;
            for await (const rawChunk of source) {
              bodyAbort.signal.throwIfAborted();
              const patchedChunk = patches.length > 0 ? applyPatches(rawChunk, chunkOffset, patches) : rawChunk;
              chunkOffset += rawChunk.length;
              yield* sendChunk(patchedChunk, { reusedBuffer: patchedChunk === rawChunk });
            }
            bodyTransmitted = true;
            if (keepStallTimerForResponse) {
              armStallTimer();
            }
          }
        } finally {
          if (!keepStallTimerForResponse) {
            clearStallTimer();
          }
        }
      })();
    };

    const bodyIter = createBodyGenerator();
    let bodyClosed = false;
    const closeBodyIter = async () => {
      if (bodyClosed) return;
      bodyClosed = true;
      bodyAbort.abort();
      if (bodyIter && typeof bodyIter.return === 'function') {
        await bodyIter.return().catch(() => {});
      }
    };

    let responseBody = null;
    let phase = 'request';
    try {
      const dispatcher = getDispatcher(spec);
      const reqOptions = {
        method: currentMethod,
        headers: currentHeaders,
        signal: reqAbort.signal,
        headersTimeout,
        bodyTimeout
      };
      if (dispatcher) reqOptions.dispatcher = dispatcher;
      if (bodyIter) reqOptions.body = bodyIter;

      const response = await request(currentUrl, reqOptions);
      if (!keepStallTimerForResponse) {
        clearStallTimer();
      }

      const statusCode = response.statusCode;
      const headers = normalizeResponseHeaders(response.headers);
      responseBody = response.body;
      phase = 'response-body';

      if (maxRedirections > 0 && REDIRECT_STATUSES.has(statusCode)) {
        const rawLocation = Array.isArray(headers.location) ? headers.location[0] : headers.location;
        await readResponseBodyCapped(responseBody, statusCode, headers, MAX_REDIRECT_BODY_BYTES, reqAbort.signal, responseBodyTimeoutMs, spec.responseBodyTimeoutMessage).catch(() => {});
        responseBody = null;
        await closeBodyIter();
        clearStallTimer();
        if (rawLocation) {
          if (redirects >= maxRedirections) {
            const err = new Error('Zu viele Redirects');
            err.code = 'ERR_TOO_MANY_REDIRECTS';
            throw err;
          }
          const prevOrigin = new URL(currentUrl).origin;
          const nextUrl = new URL(String(rawLocation), currentUrl).href;
          const nextOrigin = new URL(nextUrl).origin;
          const preserveMethod = statusCode === 307 || statusCode === 308;
          const nextHeaders = { ...currentHeaders };
          for (const key of Object.keys(nextHeaders)) {
            const lower = key.toLowerCase();
            if (!preserveMethod && (lower === 'content-type' || lower === 'content-length')) {
              delete nextHeaders[key];
            } else if (nextOrigin !== prevOrigin && (lower === 'authorization' || lower === 'cookie')) {
              delete nextHeaders[key];
            }
          }
          currentUrl = nextUrl;
          currentHeaders = nextHeaders;
          if (!preserveMethod) {
            currentMethod = 'GET';
            includeBody = false;
          }
          redirects += 1;
          continue;
        }
      }

      let bodyText = '';
      try {
        bodyText = await readResponseBodyCapped(
          responseBody,
          statusCode,
          headers,
          maxResponseBytes,
          reqAbort.signal,
          responseBodyTimeoutMs,
          spec.responseBodyTimeoutMessage
        );
      } catch (bodyError) {
        const redirectIsEnough = ignoreRedirectBodyError && REDIRECT_STATUSES.has(statusCode);
        const statusIsEnough = statusCode >= 400 && bodyError?.code === 'RESPONSE_BODY_TIMEOUT';
        if (!(redirectIsEnough || statusIsEnough) || (signal && signal.aborted)) throw bodyError;
      }
      responseBody = null;
      await closeBodyIter();
      clearStallTimer();

      return {
        statusCode,
        headers,
        bodyText,
        finalUrl: currentUrl,
        bytesSent,
        bodyTransmitted,
        chunkSha256,
        aborted: false
      };
    } catch (err) {
      clearStallTimer();
      reqAbort.abort();
      if (responseBody && typeof responseBody.destroy === 'function') {
        try { responseBody.destroy(); } catch {}
        responseBody = null;
      }
      await closeBodyIter();

      if (signal && signal.aborted) {
        const abortErr = abortReason(signal);
        abortErr.bytesSent = bytesSent;
        abortErr.bodyTransmitted = bodyTransmitted;
        if (chunkSha256) abortErr.chunkSha256 = chunkSha256;
        throw abortErr;
      }
      const targetErr = stalled && stallError ? stallError : err;
      if (targetErr && typeof targetErr === 'object') {
        if (targetErr.bytesSent === undefined) targetErr.bytesSent = bytesSent;
        if (targetErr.bodyTransmitted === undefined) targetErr.bodyTransmitted = bodyTransmitted;
        if (targetErr.phase === undefined) targetErr.phase = phase;
        if (stalled) targetErr.stalled = true;
        if (chunkSha256 && !targetErr.chunkSha256) targetErr.chunkSha256 = chunkSha256;
      }
      throw targetErr;
    } finally {
      clearStallTimer();
      if (signal) signal.removeEventListener('abort', onParentAbort);
      if (responseBody && typeof responseBody.destroy === 'function') {
        try { responseBody.destroy(); } catch {}
      }
      await closeBodyIter();
    }
  }
}

function startWorkerLoop() {
  const initData = workerData && typeof workerData === 'object' ? workerData : {};
  const readLimit = Number.isSafeInteger(initData.readLimit) && initData.readLimit >= 1
    ? initData.readLimit
    : DEFAULT_UPLOAD_READ_LIMIT;
  const defaultProgressIntervalMs = Number.isSafeInteger(initData.progressIntervalMs) && initData.progressIntervalMs > 0
    ? initData.progressIntervalMs
    : DEFAULT_PROGRESS_INTERVAL_MS;

  const readState = initData.readState instanceof SharedArrayBuffer ? new Int32Array(initData.readState) : null;
  const onReadSample = readState ? durationMs => recordReadSample(readState, durationMs) : null;
  const fileReader = createUploadFileReader({
    limit: readLimit,
    onChange: readState
      ? ({ active, waiting }) => {
        Atomics.store(readState, READ_STATE_ACTIVE, active);
        Atomics.store(readState, READ_STATE_WAITING, waiting);
      }
      : null,
    onReadSample
  });
  const agents = createAgentRegistry(initData.agentOptions);
  const activeJobs = new Map();
  const sessions = new Map();
  const throttleTickets = new Map();
  let nextTicketId = 0;
  let shuttingDown = false;
  let fatalReports = 0;

  function postWithOperations(message) {
    const operations = runtimePerformance.takeOperations();
    parentPort.postMessage(operations.length > 0 ? { ...message, operations } : message);
  }

  process.on('uncaughtException', error => {
    fatalReports += 1;
    if (fatalReports > MAX_FATAL_REPORTS) {
      process.exit(1);
      return;
    }
    parentPort.postMessage({ type: 'fatal', error: serializeError(error), location: errorLocation(error) });
  });

  function requestRemoteThrottle(jobId, bytes, signal, uploadedBytes, totalBytes, cancelable = false) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      const ticket = ++nextTicketId;
      const onAbort = () => {
        throttleTickets.delete(ticket);
        if (cancelable) parentPort.postMessage({ type: 'throttle-cancel', id: jobId, ticket });
        reject(abortReason(signal));
      };
      throttleTickets.set(ticket, {
        jobId,
        complete(ok) {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (ok) resolve();
          else reject(abortReason(signal));
        }
      });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      parentPort.postMessage({
        type: 'throttle',
        id: jobId,
        ticket,
        bytes,
        uploadedBytes,
        totalBytes,
        cancelable
      });
    });
  }

  async function runLeaseTransfer(jobState, spec) {
    const { uploadViaLease } = require('./clouddrop-lease');
    const { id, controller } = jobState;
    const { throttleState } = jobState;
    const throttle = throttleState && {
      get maxBps() { return throttleState.maxBps; },
      consume: async (bytes, sig) => {
        if (isLimited(throttleState)) await requestRemoteThrottle(id, bytes, sig, 0, 0, true);
      }
    };
    const fileId = await uploadViaLease({
      ...spec.lease,
      dispatcher: agents.getDispatcher(spec),
      signal: controller.signal,
      throttle,
      admitRead: (sig, action) => fileReader.admit(sig, action),
      onReadSample,
      progressCb: (uploadedBytes, totalBytes) => {
        if (controller.signal.aborted || shuttingDown) return;
        parentPort.postMessage({ type: 'progress', id, uploadedBytes, totalBytes });
      }
    });
    return { fileId };
  }

  async function runUploadJob(id, spec) {
    const controller = new AbortController();
    const throttleState = spec.useRemoteThrottle ? { maxBps: spec.throttleMaxBps, sliceBytes: undefined } : null;
    const jobState = { id, controller, donePromise: null, throttleState };
    activeJobs.set(id, jobState);

    const runPromise = (async () => {
      try {
        if (spec.mode === 'lease') {
          postWithOperations({ type: 'result', id, ...await runLeaseTransfer(jobState, spec) });
          return;
        }
        let session = null;
        if (spec.sessionId) {
          session = sessions.get(spec.sessionId);
          if (!session) {
            session = createUploadSessionState({
              sessionId: spec.sessionId,
              filePath: spec.filePath,
              fileSize: spec.fileSize,
              enableFileHash: Boolean(spec.enableFileHash)
            });
            sessions.set(spec.sessionId, session);
          }
        }
        const effectiveSpec = {
          ...spec,
          progressIntervalMs: spec.progressIntervalMs || defaultProgressIntervalMs
        };
        const result = await executeUploadTransfer(effectiveSpec, {
          signal: controller.signal,
          readUploadFile: (file, sig, opts) => fileReader.read(file, sig, opts),
          admitUploadRead: (sig, action) => fileReader.admit(sig, action),
          onReadSample,
          getDispatcher: s => agents.getDispatcher(s),
          session,
          onProgress: (uploadedBytes, totalBytes) => {
            if (controller.signal.aborted || shuttingDown) return;
            parentPort.postMessage({ type: 'progress', id, uploadedBytes, totalBytes });
          },
          throttleState,
          consumeThrottle: spec.useRemoteThrottle
            ? (bytes, sig, uploadedBytes, totalBytes) => requestRemoteThrottle(id, bytes, sig, uploadedBytes, totalBytes)
            : null
        });
        postWithOperations({ type: 'result', id, ...result });
      } catch (err) {
        if (controller.signal.aborted) {
          postWithOperations({
            type: 'aborted',
            id,
            bytesSent: err && Number.isFinite(err.bytesSent) ? err.bytesSent : 0,
            bodyTransmitted: Boolean(err && err.bodyTransmitted)
          });
        } else {
          postWithOperations({
            type: 'error',
            id,
            error: serializeError(err),
            bytesSent: err && Number.isFinite(err.bytesSent) ? err.bytesSent : 0,
            bodyTransmitted: Boolean(err && err.bodyTransmitted),
            chunkSha256: err && err.chunkSha256 ? err.chunkSha256 : null
          });
        }
      } finally {
        activeJobs.delete(id);
        for (const [ticket, entry] of Array.from(throttleTickets.entries())) {
          if (entry.jobId === id) {
            throttleTickets.delete(ticket);
            entry.complete(false);
          }
        }
      }
    })();

    jobState.donePromise = runPromise;
    await runPromise;
  }

  parentPort.on('message', message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'upload') {
      if (shuttingDown) {
        parentPort.postMessage({
          type: 'error',
          id: message.id,
          error: { name: 'Error', message: 'Der Upload-Worker wird gerade beendet', code: 'UPLOAD_WORKER_SHUTDOWN', transientNetwork: true }
        });
        return;
      }
      void runUploadJob(message.id, message.spec);
      return;
    }
    if (message.type === 'abort') {
      const job = activeJobs.get(message.id);
      if (job) {
        job.controller.abort(createAbortError());
      }
      return;
    }
    if (message.type === 'throttle-ack') {
      const entry = throttleTickets.get(message.ticket);
      if (entry) {
        throttleTickets.delete(message.ticket);
        entry.complete(Boolean(message.ok));
      }
      return;
    }
    if (message.type === 'throttle-limit') {
      const throttleState = activeJobs.get(message.id)?.throttleState;
      if (throttleState) Object.assign(throttleState, { maxBps: message.maxBps, sliceBytes: message.sliceBytes });
      return;
    }
    if (message.type === 'read-limit') {
      fileReader.updateLimit(message.limit);
      return;
    }
    if (message.type === 'session-finalize') {
      try {
        const session = sessions.get(message.sessionId);
        const clientSha256 = finalizeUploadSessionHash(session, message.expectedSize);
        parentPort.postMessage({ type: 'session-result', id: message.id, ok: true, clientSha256 });
      } catch (err) {
        parentPort.postMessage({ type: 'session-result', id: message.id, ok: false, error: serializeError(err) });
      }
      return;
    }
    if (message.type === 'session-close') {
      const session = sessions.get(message.sessionId);
      sessions.delete(message.sessionId);
      disposeUploadSessionState(session).then(
        () => parentPort.postMessage({ type: 'session-result', id: message.id, ok: true }),
        () => parentPort.postMessage({ type: 'session-result', id: message.id, ok: true })
      );
      return;
    }
    if (message.type === 'shutdown') {
      shuttingDown = true;
      const waiters = [];
      for (const job of activeJobs.values()) {
        job.controller.abort(createAbortError('Der Upload-Worker wurde beendet'));
        if (job.donePromise) waiters.push(job.donePromise.catch(() => {}));
      }
      for (const [ticket, entry] of Array.from(throttleTickets.entries())) {
        throttleTickets.delete(ticket);
        entry.complete(false);
      }
      Promise.all(waiters)
        .then(async () => {
          const allSessions = Array.from(sessions.values());
          sessions.clear();
          await Promise.all(allSessions.map(s => disposeUploadSessionState(s).catch(() => {})));
          await agents.closeAll();
        })
        .finally(() => {
          try { parentPort.postMessage({ type: 'shutdown-ack' }); } catch {}
        });
    }
  });

  parentPort.postMessage({ type: 'ready' });
}

if (!isMainThread && parentPort) {
  startWorkerLoop();
}

module.exports = {
  executeUploadTransfer,
  createAgentRegistry,
  createUploadSessionState,
  finalizeUploadSessionHash,
  disposeUploadSessionState,
  serializeError,
  deserializeError,
  errorLocation,
  mergeAgentOptions,
  resolveThrottleSliceBytes,
  DEFAULT_AGENT_OPTIONS,
  DEFAULT_PROGRESS_INTERVAL_MS,
  MAX_RESPONSE_BODY_BYTES,
  READ_STATE_ACTIVE,
  READ_STATE_WAITING,
  READ_STATE_MS_SUM,
  READ_STATE_COUNT,
  READ_STATE_BYTES,
  recordReadSample
};
