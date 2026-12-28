const fs = require('node:fs');
const { runtimePerformance } = require('./performance-monitor');
const Semaphore = require('./semaphore');

const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EACCES']);
const FS_RETRY_DELAYS_MS = [50, 150, 400, 800, 1500];
const DEFAULT_UPLOAD_READ_LIMIT = 24;
const DEFAULT_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
const BUSY_READERS = 64;
const BUSY_UPLOAD_CHUNK_BYTES = 1536 * 1024;
const REUSABLE_RING_MIN_TOTAL_BYTES = 512 * 1024;

function waitWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function retryFs(action, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await action();
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (!err || !RETRYABLE_FS_CODES.has(err.code) || attempt >= FS_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await waitWithSignal(FS_RETRY_DELAYS_MS[attempt], signal);
    }
  }
}

const statUploadFile = (file, signal) => runtimePerformance.measure('file.stat', () => retryFs(() => fs.promises.stat(file), signal));

function createUploadFileReader({ limit = DEFAULT_UPLOAD_READ_LIMIT, chunkBytes, open = file => fs.promises.open(file, 'r'), onChange = null, onReadSample = null } = {}) {
  let readers = 0;
  const slots = new Semaphore(limit);
  const notifyChange = () => {
    if (onChange) onChange({ active: slots.active, waiting: slots.pending });
  };
  const readChunkBytes = Number.isInteger(chunkBytes) && chunkBytes >= 64 * 1024 && chunkBytes <= 8 * 1024 * 1024
    ? chunkBytes
    : DEFAULT_UPLOAD_CHUNK_BYTES;
  const admitted = async (signal, action, onWait) => {
    const waitStarted = runtimePerformance.monotonic();
    try {
      const acquired = slots.acquire(signal);
      notifyChange();
      await acquired;
    } catch (err) {
      notifyChange();
      if (onWait) onWait(runtimePerformance.monotonic() - waitStarted, true);
      throw err;
    }
    if (onWait) onWait(runtimePerformance.monotonic() - waitStarted, false);
    try {
      signal?.throwIfAborted();
      return await action();
    } finally {
      slots.release();
      notifyChange();
    }
  };
  return {
    snapshot: () => ({ limit: slots.limit, active: slots.active, waiting: slots.pending }),
    updateLimit(value) {
      if (!Number.isInteger(value) || value < 1 || value > 32) throw new Error('Ungültiges Lese-Limit.');
      slots.updateLimit(value);
      notifyChange();
      return this.snapshot();
    },
    admit(signal, action) {
      let waitMs = 0;
      let waitFailed = false;
      return admitted(signal, async () => {
        const readStarted = runtimePerformance.monotonic();
        let readFailed = false;
        try {
          return await action();
        } catch (err) {
          readFailed = true;
          throw err;
        } finally {
          runtimePerformance.record('file.read', runtimePerformance.monotonic() - readStarted, readFailed);
        }
      }, (durationMs, failed) => {
        waitMs += durationMs;
        if (failed) waitFailed = true;
      }).finally(() => {
        if (waitMs > 0 || waitFailed) {
          runtimePerformance.record('file.read.wait', waitMs, waitFailed);
        }
      });
    },
    async *read(file, signal, options) {
      signal?.throwIfAborted();
      const rawExpected = typeof options === 'number' ? options : options?.expectedSize;
      const expectedSize = Number.isFinite(rawExpected) && rawExpected > 0 ? rawExpected : null;
      let totalWaitMs = 0;
      let waitFailed = false;
      let totalReadMs = 0;
      let readFailed = false;
      let hasRead = false;
      const onWait = (durationMs, failed) => {
        totalWaitMs += durationMs;
        if (failed) waitFailed = true;
      };
      const handle = await admitted(signal, () => retryFs(() => open(file), signal), onWait);
      const readAbort = new AbortController();
      const onParentAbort = () => readAbort.abort(signal.reason || new Error('Aborted'));
      if (signal) {
        if (signal.aborted) {
          readAbort.abort(signal.reason || new Error('Aborted'));
        } else {
          signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      const readSignal = readAbort.signal;
      const poolSize = readChunkBytes >= REUSABLE_RING_MIN_TOTAL_BYTES
        ? 2
        : Math.min(8, Math.ceil(REUSABLE_RING_MIN_TOTAL_BYTES / readChunkBytes) + 1);
      const buffers = new Array(poolSize).fill(null);
      const getBuffer = (slotIndex, size) => {
        let buf = buffers[slotIndex];
        if (!buf || buf.length < size) {
          buf = Buffer.allocUnsafe(size);
          buffers[slotIndex] = buf;
        }
        return buf.length === size ? buf : buf.subarray(0, size);
      };
      let pendingRead = null;
      const startPrefetch = (slotIndex, knownTotalRead) => {
        const promise = admitted(readSignal, async () => {
          const chunkLimit = chunkBytes === undefined && readers >= BUSY_READERS ? BUSY_UPLOAD_CHUNK_BYTES : readChunkBytes;
          const size = expectedSize === null
            ? chunkLimit
            : Math.min(chunkLimit, Math.max(1, Math.ceil(expectedSize - knownTotalRead)));
          const target = getBuffer(slotIndex, size);
          const readStarted = runtimePerformance.monotonic();
          try {
            const result = await retryFs(() => handle.read(target, 0, target.length, null), readSignal);
            const elapsedMs = runtimePerformance.monotonic() - readStarted;
            totalReadMs += elapsedMs;
            hasRead = true;
            if (onReadSample && result.bytesRead > 0) onReadSample(elapsedMs);
            return { buffer: target, bytesRead: result.bytesRead };
          } catch (err) {
            totalReadMs += runtimePerformance.monotonic() - readStarted;
            readFailed = true;
            throw err;
          }
        }, onWait);
        promise.catch(() => {});
        return promise;
      };
      readers++;
      try {
        signal?.throwIfAborted();
        let totalRead = 0;
        let slotIndex = 0;
        pendingRead = startPrefetch(slotIndex, 0);
        for (;;) {
          const currentRead = pendingRead;
          pendingRead = null;
          const chunkResult = await currentRead;
          signal?.throwIfAborted();
          if (!chunkResult.bytesRead) break;
          totalRead += chunkResult.bytesRead;
          if (expectedSize !== null && totalRead > expectedSize) {
            const err = new Error(`Datei wurde während des Uploads verändert (erwartet ${expectedSize} Bytes, gelesen ${totalRead} Bytes)`);
            err.code = 'FILE_CHANGED_MID_UPLOAD';
            throw err;
          }
          const nextSlotIndex = (slotIndex + 1) % poolSize;
          pendingRead = startPrefetch(nextSlotIndex, totalRead);
          slotIndex = nextSlotIndex;
          yield chunkResult.buffer.subarray(0, chunkResult.bytesRead);
        }
        if (expectedSize !== null && totalRead !== expectedSize) {
          const err = new Error(`Datei wurde während des Uploads verändert (erwartet ${expectedSize} Bytes, gelesen ${totalRead} Bytes)`);
          err.code = 'FILE_CHANGED_MID_UPLOAD';
          throw err;
        }
      } finally {
        readAbort.abort(signal?.aborted ? (signal.reason || new Error('Aborted')) : new Error('Aborted'));
        if (pendingRead) {
          await pendingRead.catch(() => {});
          pendingRead = null;
        }
        if (signal) signal.removeEventListener('abort', onParentAbort);
        readers--;
        if (totalWaitMs > 0 || waitFailed) {
          runtimePerformance.record('file.read.wait', totalWaitMs, waitFailed);
        }
        if (hasRead || readFailed) {
          runtimePerformance.record('file.read', totalReadMs, readFailed);
        }
        await Promise.resolve().then(() => handle.close()).catch(() => {});
      }
    }
  };
}

const uploadFileReader = createUploadFileReader();
const readUploadFile = (file, signal, options) => uploadFileReader.read(file, signal, options);
const admitUploadRead = (signal, action) => uploadFileReader.admit(signal, action);
const getUploadReadSnapshot = () => uploadFileReader.snapshot();
const setUploadReadLimit = value => uploadFileReader.updateLimit(value);

module.exports = {
  retryFs,
  statUploadFile,
  readUploadFile,
  admitUploadRead,
  getUploadReadSnapshot,
  setUploadReadLimit,
  createUploadFileReader,
  DEFAULT_UPLOAD_READ_LIMIT
};
