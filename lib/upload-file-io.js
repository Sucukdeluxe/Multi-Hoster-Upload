const fs = require('node:fs');
const { runtimePerformance } = require('./performance-monitor');
const Semaphore = require('./semaphore');

const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EACCES']);
const FS_RETRY_DELAYS_MS = [50, 150, 400, 800, 1500];
const DEFAULT_UPLOAD_READ_LIMIT = 16;
const DEFAULT_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
const BUSY_READERS = 64;
const BUSY_UPLOAD_CHUNK_BYTES = 1536 * 1024;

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

function createUploadFileReader({ limit = DEFAULT_UPLOAD_READ_LIMIT, chunkBytes, open = file => fs.promises.open(file, 'r') } = {}) {
  let readers = 0;
  const slots = new Semaphore(limit);
  const readChunkBytes = Number.isInteger(chunkBytes) && chunkBytes >= 64 * 1024 && chunkBytes <= 8 * 1024 * 1024
    ? chunkBytes
    : DEFAULT_UPLOAD_CHUNK_BYTES;
  const admitted = async (signal, action, onWait) => {
    const waitStarted = runtimePerformance.monotonic();
    try {
      await slots.acquire(signal);
    } catch (err) {
      if (onWait) onWait(runtimePerformance.monotonic() - waitStarted, true);
      throw err;
    }
    if (onWait) onWait(runtimePerformance.monotonic() - waitStarted, false);
    try {
      signal?.throwIfAborted();
      return await action();
    } finally {
      slots.release();
    }
  };
  return {
    snapshot: () => ({ limit: slots.limit, active: slots.active, waiting: slots.pending }),
    updateLimit(value) {
      if (!Number.isInteger(value) || value < 1 || value > 32) throw new Error('Ungültiges Lese-Limit.');
      slots.updateLimit(value);
      return this.snapshot();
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
      readers++;
      try {
        let totalRead = 0;
        for (;;) {
          const chunkResult = await admitted(signal, async () => {
            const limit = chunkBytes === undefined && readers >= BUSY_READERS ? BUSY_UPLOAD_CHUNK_BYTES : readChunkBytes;
            const size = expectedSize === null ? limit : Math.min(limit, Math.max(1, Math.ceil(expectedSize - totalRead)));
            const buffer = Buffer.allocUnsafe(size);
            const readStarted = runtimePerformance.monotonic();
            try {
              const result = await retryFs(() => handle.read(buffer, 0, buffer.length, null), signal);
              totalReadMs += runtimePerformance.monotonic() - readStarted;
              hasRead = true;
              return { buffer, bytesRead: result.bytesRead };
            } catch (err) {
              totalReadMs += runtimePerformance.monotonic() - readStarted;
              readFailed = true;
              throw err;
            }
          }, onWait);
          signal?.throwIfAborted();
          if (!chunkResult.bytesRead) break;
          totalRead += chunkResult.bytesRead;
          if (expectedSize !== null && totalRead > expectedSize) {
            const err = new Error(`Datei wurde während des Uploads verändert (erwartet ${expectedSize} Bytes, gelesen ${totalRead} Bytes)`);
            err.code = 'FILE_CHANGED_MID_UPLOAD';
            throw err;
          }
          yield chunkResult.buffer.subarray(0, chunkResult.bytesRead);
        }
        if (expectedSize !== null && totalRead !== expectedSize) {
          const err = new Error(`Datei wurde während des Uploads verändert (erwartet ${expectedSize} Bytes, gelesen ${totalRead} Bytes)`);
          err.code = 'FILE_CHANGED_MID_UPLOAD';
          throw err;
        }
      } finally {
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
const getUploadReadSnapshot = () => uploadFileReader.snapshot();
const setUploadReadLimit = value => uploadFileReader.updateLimit(value);

module.exports = { statUploadFile, readUploadFile, getUploadReadSnapshot, setUploadReadLimit, createUploadFileReader };
