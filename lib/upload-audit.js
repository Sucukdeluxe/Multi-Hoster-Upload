const nodePath = require('path');

const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EAGAIN', 'EPERM']);
const DEFAULT_MAX_RETRY_BUFFER_BYTES = 5 * 1024 * 1024;

function isValidLogFileName(fileName, pathApi) {
  if (typeof fileName !== 'string' || !fileName) return false;
  if (fileName === '.' || fileName === '..' || /[\\/]/.test(fileName)) return false;
  return pathApi.basename(fileName) === fileName;
}

function normalizeExcludedPaths(excludedPaths) {
  if (excludedPaths instanceof Set) return excludedPaths;
  if (Array.isArray(excludedPaths)) return new Set(excludedPaths);
  if (excludedPaths === undefined || excludedPaths === null) return new Set();
  return new Set([excludedPaths]);
}

function createInternalLogPathResolver(options) {
  const source = options && typeof options === 'object' ? options : {};
  const fs = source.fs;
  const path = source.path || nodePath;
  const userDataPath = typeof source.userDataPath === 'string' ? source.userDataPath.trim() : '';

  if (!fs || typeof fs.mkdirSync !== 'function' || !userDataPath) {
    throw new TypeError('createInternalLogPathResolver requires fs and userDataPath');
  }

  const directories = [path.join(userDataPath, 'logs'), path.join(userDataPath, 'internal-logs')];

  function resolveInternalLogPath(fileName, excludedPaths = new Set()) {
    if (!isValidLogFileName(fileName, path)) return null;
    const excluded = normalizeExcludedPaths(excludedPaths);
    for (const directory of directories) {
      const targetPath = path.join(directory, fileName);
      if (excluded.has(targetPath)) continue;
      try {
        fs.mkdirSync(directory, { recursive: true });
        return targetPath;
      } catch {}
    }
    return null;
  }

  resolveInternalLogPath.async = async (fileName, excludedPaths = new Set()) => {
    if (!isValidLogFileName(fileName, path)) return null;
    const excluded = normalizeExcludedPaths(excludedPaths);
    for (const directory of directories) {
      const targetPath = path.join(directory, fileName);
      if (excluded.has(targetPath)) continue;
      try {
        await fs.promises.mkdir(directory, { recursive: true });
        return targetPath;
      } catch {}
    }
    return null;
  };
  return resolveInternalLogPath;
}

function createInternalLogWriter(options) {
  const source = options && typeof options === 'object' ? options : {};
  const fs = source.fs;
  const path = source.path || nodePath;
  const fileName = source.fileName;
  const resolveInternalLogPath = source.resolveInternalLogPath;
  const rotateLogFile = typeof source.rotateLogFile === 'function' ? source.rotateLogFile : () => {};
  const rotateLogFileAsync = typeof source.rotateLogFileAsync === 'function' ? source.rotateLogFileAsync : async () => {};
  if (source.resolveInternalLogPathAsync !== undefined && typeof source.resolveInternalLogPathAsync !== 'function') {
    throw new TypeError('resolveInternalLogPathAsync must be a function');
  }
  const resolveAsync = source.resolveInternalLogPathAsync
    || (typeof resolveInternalLogPath?.async === 'function'
      ? resolveInternalLogPath.async
      : async (name, excluded) => resolveInternalLogPath(name, excluded));
  const reportError = typeof source.reportError === 'function' ? source.reportError : () => {};
  const retryDelays = Array.isArray(source.retryDelays) && source.retryDelays.length > 0 ? source.retryDelays : [0, 100, 250];
  const maxBytes = Number.isFinite(source.maxBytes) ? source.maxBytes : 10 * 1024 * 1024;
  const maxBackups = Number.isFinite(source.maxBackups) ? source.maxBackups : 2;
  let activePath = null;
  let pending = Promise.resolve();

  if (!fs || !fs.promises || typeof fs.promises.appendFile !== 'function' || typeof fs.appendFileSync !== 'function' || typeof resolveInternalLogPath !== 'function' || typeof resolveAsync !== 'function' || typeof fileName !== 'string') {
    throw new TypeError('createInternalLogWriter requires fs, fileName and resolveInternalLogPath');
  }

  async function write(line, label) {
    const excludedPaths = new Set();
    const attemptsPerPath = new Map();
    const maxTransientPerPath = Math.max(1, retryDelays.length - 1);
    for (let index = 0; index < retryDelays.length; index++) {
      const delay = retryDelays[index];
      if (delay) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
      }
      const targetPath = await resolveAsync(fileName, excludedPaths);
      if (!targetPath) break;
      try {
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        await rotateLogFileAsync(targetPath, maxBytes, maxBackups);
        await fs.promises.appendFile(targetPath, line, 'utf-8');
        activePath = targetPath;
        return true;
      } catch (error) {
        reportError(label, error);
        const tries = (attemptsPerPath.get(targetPath) || 0) + 1;
        attemptsPerPath.set(targetPath, tries);
        if (!TRANSIENT_FS_CODES.has(error?.code) || tries >= maxTransientPerPath) {
          excludedPaths.add(targetPath);
        }
      }
    }
    return false;
  }

  function append(line, label) {
    const operation = pending.then(() => write(line, label));
    pending = operation.catch(() => {});
    return operation;
  }

  function appendSync(line, label) {
    const excludedPaths = new Set();
    const attemptsPerPath = new Map();
    const totalAttempts = Math.max(2, retryDelays.length);
    const maxTransientPerPath = Math.max(1, totalAttempts - 1);
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      const targetPath = resolveInternalLogPath(fileName, excludedPaths);
      if (!targetPath) break;
      try {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        rotateLogFile(targetPath, maxBytes, maxBackups);
        fs.appendFileSync(targetPath, line, 'utf-8');
        activePath = targetPath;
        return true;
      } catch (error) {
        reportError(label, error);
        const tries = (attemptsPerPath.get(targetPath) || 0) + 1;
        attemptsPerPath.set(targetPath, tries);
        if (!TRANSIENT_FS_CODES.has(error?.code) || tries >= maxTransientPerPath) {
          excludedPaths.add(targetPath);
        }
      }
    }
    return false;
  }

  function flushSync(buffer, label) {
    if (!Array.isArray(buffer) || buffer.length === 0) return true;
    if (!appendSync(buffer.join(''), label)) return false;
    buffer.length = 0;
    return true;
  }

  return {
    append,
    appendSync,
    flushSync,
    drain: () => pending,
    getActivePath: () => activePath,
    getPath: () => activePath || resolveInternalLogPath(fileName)
  };
}

function createUploadAuditWriter(options) {
  return createInternalLogWriter({ ...options, fileName: 'upload-audit.log' });
}

function createBufferedInternalLogFlusher(options) {
  const source = options && typeof options === 'object' ? options : {};
  const buffer = source.buffer;
  const writer = source.writer;
  const schedule = typeof source.schedule === 'function' ? source.schedule : setImmediate;
  const reportError = typeof source.reportError === 'function' ? source.reportError : () => {};
  const maxRetryBufferBytes = Number.isFinite(Number(source.maxRetryBufferBytes)) && Number(source.maxRetryBufferBytes) > 0
    ? Math.floor(Number(source.maxRetryBufferBytes))
    : DEFAULT_MAX_RETRY_BUFFER_BYTES;
  let writing = false;
  let inFlightChunk = null;
  let inFlightSynced = false;
  let retryTimer = null;
  let retryFailures = 0;

  if (!Array.isArray(buffer) || !writer || typeof writer.append !== 'function' || typeof writer.flushSync !== 'function') {
    throw new TypeError('createBufferedInternalLogFlusher requires buffer and writer');
  }

  function trimBufferToCap() {
    let totalBytes = 0;
    let keepFrom = buffer.length;
    for (let i = buffer.length - 1; i >= 0; i--) {
      const entryBytes = Buffer.byteLength(String(buffer[i] || ''), 'utf8');
      if (totalBytes + entryBytes > maxRetryBufferBytes) {
        if (keepFrom === buffer.length) {
          keepFrom = i;
        }
        break;
      }
      totalBytes += entryBytes;
      keepFrom = i;
    }
    if (keepFrom > 0) {
      buffer.splice(0, keepFrom);
    }
  }

  function restoreChunk(chunk) {
    for (let end = chunk.length; end > 0;) {
      const start = Math.max(0, end - 1024);
      buffer.splice(0, 0, ...chunk.slice(start, end));
      end = start;
    }
    trimBufferToCap();
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry(label) {
    if (retryTimer || buffer.length === 0) return;
    retryFailures++;
    const delayMs = Math.min(30000, 1000 * (2 ** Math.min(retryFailures - 1, 5)));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flush(label);
    }, delayMs);
    retryTimer.unref?.();
  }

  async function flush(label) {
    if (writing || buffer.length === 0) return null;
    clearRetryTimer();
    const chunk = buffer.splice(0);
    inFlightChunk = chunk;
    inFlightSynced = false;
    writing = true;
    let written = false;
    try {
      written = await writer.append(chunk.join(''), label);
    } catch (error) {
      reportError(label, error);
    } finally {
      writing = false;
      inFlightChunk = null;
    }
    if (!written && !inFlightSynced) {
      restoreChunk(chunk);
      scheduleRetry(label);
      return false;
    }
    retryFailures = 0;
    if (buffer.length > 0) {
      try {
        schedule(() => { void flush(label); });
      } catch (error) {
        reportError(label, error);
      }
    }
    return true;
  }

  function flushSync(label) {
    clearRetryTimer();
    if (inFlightChunk && !inFlightSynced) {
      const combined = [...inFlightChunk, ...buffer];
      if (!writer.flushSync(combined, label)) return false;
      buffer.length = 0;
      inFlightSynced = true;
      inFlightChunk = null;
      retryFailures = 0;
      return true;
    }
    const ok = writer.flushSync(buffer, label);
    if (ok) retryFailures = 0;
    return ok;
  }

  return {
    flush,
    flushSync,
    isWriting: () => writing
  };
}

function getLogOpenDirectory(targetPath, fallbackDirectory, pathApi = nodePath) {
  return typeof targetPath === 'string' && targetPath ? pathApi.dirname(targetPath) : fallbackDirectory;
}

module.exports = { createInternalLogPathResolver, createInternalLogWriter, createUploadAuditWriter, createBufferedInternalLogFlusher, getLogOpenDirectory };
