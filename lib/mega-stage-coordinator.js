'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('./http-error-utils');

const STAGE_DIR_NAME = '.mhu-mega-stage';
const RETRY_CACHE_DIR_NAME = 'rc';
const RETRY_CACHE_MANIFEST_NAME = 'rc-manifest.json';
const RETRY_CACHE_MANIFEST_VERSION = 1;
const MAX_SET_TIMEOUT_MS = 2147483647;
const DEFAULT_MAX_CONCURRENT_FILES = 12;
const MAX_CONCURRENT_FILES_CAP = 100;
const DEFAULT_MAX_DISK_BYTES = 80 * 1024 ** 3;
const MAX_DISK_BYTES_CAP = 250 * 1024 ** 3;
const DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS = 2;
const MIN_ACTIVE_MEGA_DOWNLOADS = 1;
const MAX_ACTIVE_MEGA_DOWNLOADS = 24;
const MAX_DISK_HOL_SKIPS = 16;
const DEFAULT_FILE_RETRY_DELAY_MS = 1500;
const DEFAULT_CLEANUP_BATCH_TIMEOUT_MS = 3000;
const DEFAULT_RETAIN_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RETAIN_FAILED_TTL_MS = 72 * 60 * 60 * 1000;
const DEFAULT_RETAIN_DISK_FLOOR_BYTES = 20 * 1024 ** 3;
const DEFAULT_PREWARM_CONCURRENCY = 2;
const MAX_PREWARM_CONCURRENCY = 8;
const DEFAULT_PREWARM_URL_COUNT = 2;
const MAX_PREWARM_URL_COUNT = 6;
const DEFAULT_PREWARM_TTL_MS = 150000;
const MAX_PREWARM_LOOKAHEAD = 24;
const PREWARM_FAILURE_COOLDOWN_MS = 30000;
const PREWARM_WAIT_CAP_MS = 2500;
const MAX_STAGED_FILENAME_LEN = 180;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const RETRY_CACHE_BUCKETS = new Map();
const RETRY_CACHE_MANIFEST_CHAINS = new Map();

const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_HEADERS_OVERFLOW',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED'
]);

const TRANSIENT_SOCKET_SUBSTRINGS = [
  'econnreset',
  'und_err_socket',
  'etimedout',
  'other side closed',
  'socket hang up',
  'response does not match',
  'content-length header',
  'missing expected cr',
  'premature close'
];

class HosterRefCountMap extends Map {
  [Symbol.iterator]() {
    return this.keys();
  }
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isTransientSocketError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
  if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err)) {
    return true;
  }
  let cursor = err;
  for (let depth = 0; depth < 6 && cursor && typeof cursor === 'object'; depth += 1) {
    if (cursor.name === 'AbortError' || cursor.code === 'ABORT_ERR') return false;
    const code = typeof cursor.code === 'string' ? cursor.code.trim().toUpperCase() : '';
    if (code && TRANSIENT_SOCKET_CODES.has(code)) return true;
    const message = typeof cursor.message === 'string' ? cursor.message.toLowerCase() : '';
    if (message) {
      for (const token of TRANSIENT_SOCKET_SUBSTRINGS) {
        if (message.includes(token)) return true;
      }
    }
    cursor = cursor.cause;
  }
  return false;
}

function sleepAbortable(ms, signal) {
  if (signal && signal.aborted) return Promise.reject(createAbortError());
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(createAbortError());
    };
    timer = setTimeout(() => {
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sanitizeSegment(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 96);
  return cleaned || fallback;
}

function isWindowsReservedName(name) {
  const firstDotIdx = name.indexOf('.');
  const leadingBase = firstDotIdx === -1 ? name : name.slice(0, firstDotIdx);
  return WINDOWS_RESERVED_NAME_RE.test(leadingBase);
}

function sanitizeFileName(raw, fallback = 'mega-staged.bin', maxLen = MAX_STAGED_FILENAME_LEN) {
  const effectiveMaxLen = Number.isFinite(Number(maxLen)) && Number(maxLen) >= 8
    ? Math.min(MAX_STAGED_FILENAME_LEN, Math.floor(Number(maxLen)))
    : MAX_STAGED_FILENAME_LEN;
  const rawFallback = String(fallback || 'mega-staged.bin');
  const safeFallback = (() => {
    if (rawFallback.length <= effectiveMaxLen) return rawFallback;
    const fbExt = path.extname(rawFallback);
    const hasFbExt = fbExt.length > 1 && fbExt.length < effectiveMaxLen;
    const keepStem = Math.max(1, effectiveMaxLen - (hasFbExt ? fbExt.length : 0));
    return `${rawFallback.slice(0, keepStem)}${hasFbExt ? fbExt : ''}`;
  })();

  const base = path.basename(String(raw || '').trim());
  let cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return safeFallback;

  const rawExt = path.extname(cleaned);
  const maxExtLen = Math.min(24, Math.max(0, effectiveMaxLen - 2));
  const hasValidExt = rawExt.length > 1 && rawExt.length <= maxExtLen && rawExt.length < cleaned.length;
  let stem = hasValidExt ? cleaned.slice(0, -rawExt.length) : cleaned;
  const ext = hasValidExt ? rawExt.replace(/[. ]+$/g, '') : '';

  stem = stem.replace(/[. ]+$/g, '').trim();
  if (!stem) return safeFallback;

  if (isWindowsReservedName(stem)) {
    stem = `_${stem}`;
  }

  const maxStemLen = Math.max(1, effectiveMaxLen - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/g, '').trim();
    if (!stem) return safeFallback;
    if (isWindowsReservedName(stem)) {
      stem = `_${stem.slice(0, Math.max(1, maxStemLen - 1))}`.replace(/[. ]+$/g, '').trim();
    }
  }

  cleaned = `${stem}${ext}`.replace(/[. ]+$/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return safeFallback;
  return cleaned;
}

function deriveNodeId(canonicalKey, meta) {
  if (meta && meta.nodeId) return sanitizeSegment(meta.nodeId, 'node');
  const hash = crypto.createHash('sha256').update(String(canonicalKey)).digest('hex').slice(0, 16);
  return `node-${hash}`;
}

function isStrictSubpath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function splitStagePath(resolvedPath) {
  const base = path.basename(resolvedPath);
  if (base && base.toLowerCase() === STAGE_DIR_NAME) {
    const parent = path.dirname(resolvedPath);
    if (parent && parent !== resolvedPath) {
      return { tempRoot: parent, stageRoot: resolvedPath };
    }
  }
  return { tempRoot: resolvedPath, stageRoot: path.join(resolvedPath, STAGE_DIR_NAME) };
}

function findExistingProbeTarget(startPath) {
  let cursor = startPath;
  let last = '';
  while (cursor && cursor !== last) {
    try {
      const st = fs.statSync(cursor);
      return { dir: cursor, isDirectory: st.isDirectory() };
    } catch (err) {
      const code = err && err.code;
      if (code !== 'ENOENT') {
        return { dir: null, isDirectory: false, errorCode: code || 'stat-failed' };
      }
    }
    last = cursor;
    cursor = path.dirname(cursor);
  }
  return { dir: null, isDirectory: false, errorCode: 'root-missing' };
}

function probeDirectoryWritable(dirPath) {
  const probeName = `.mhu-stage-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const probePath = path.join(dirPath, probeName);
  let fd = null;
  try {
    fd = fs.openSync(probePath, 'wx');
    return { ok: true, errorCode: null };
  } catch (err) {
    return { ok: false, errorCode: (err && err.code) || 'unwritable' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(probePath); } catch {}
    }
  }
}

function resolveStageTempRoot(rawPath, options = {}) {
  const fallbackBase = path.resolve(options.fallbackTempRoot ? String(options.fallbackTempRoot) : os.tmpdir());
  const fallbackParts = splitStagePath(fallbackBase);
  const raw = typeof rawPath === 'string'
    ? rawPath.trim()
    : (rawPath !== undefined && rawPath !== null ? String(rawPath).trim() : '');
  if (!raw) {
    return {
      tempRoot: fallbackParts.tempRoot,
      stageRoot: fallbackParts.stageRoot,
      fallbackUsed: false,
      fallbackReason: null,
      requestedPath: ''
    };
  }
  const resolved = path.resolve(raw);
  const parts = splitStagePath(resolved);
  if (options.checkWritable === false) {
    return {
      tempRoot: parts.tempRoot,
      stageRoot: parts.stageRoot,
      fallbackUsed: false,
      fallbackReason: null,
      requestedPath: raw
    };
  }
  const parsedRoot = path.parse(parts.tempRoot).root;
  if (parsedRoot && !fs.existsSync(parsedRoot)) {
    return {
      tempRoot: fallbackParts.tempRoot,
      stageRoot: fallbackParts.stageRoot,
      fallbackUsed: true,
      fallbackReason: 'drive-missing',
      requestedPath: raw
    };
  }
  const probeTarget = findExistingProbeTarget(parts.stageRoot);
  if (!probeTarget.dir || !probeTarget.isDirectory) {
    return {
      tempRoot: fallbackParts.tempRoot,
      stageRoot: fallbackParts.stageRoot,
      fallbackUsed: true,
      fallbackReason: probeTarget.dir ? 'not-directory' : (probeTarget.errorCode || 'root-missing'),
      requestedPath: raw
    };
  }
  const probe = probeDirectoryWritable(probeTarget.dir);
  if (!probe.ok) {
    return {
      tempRoot: fallbackParts.tempRoot,
      stageRoot: fallbackParts.stageRoot,
      fallbackUsed: true,
      fallbackReason: probe.errorCode || 'unwritable',
      requestedPath: raw
    };
  }
  return {
    tempRoot: parts.tempRoot,
    stageRoot: parts.stageRoot,
    fallbackUsed: false,
    fallbackReason: null,
    requestedPath: raw
  };
}

async function safeRemovePath(targetPath, stageRoot) {
  if (!targetPath || !stageRoot) return false;
  if (!isStrictSubpath(stageRoot, targetPath)) return false;
  try {
    await fsp.rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    return true;
  } catch {
    return false;
  }
}

async function tryRemoveEmptyDir(dirPath, stageRoot) {
  if (!dirPath || !stageRoot) return;
  if (!isStrictSubpath(stageRoot, dirPath)) return;
  try {
    const entries = await fsp.readdir(dirPath);
    if (entries.length === 0) {
      await fsp.rmdir(dirPath);
    }
  } catch {}
}

function incrementHosterCount(map, hoster, amount = 1) {
  if (!hoster || amount <= 0) return;
  map.set(hoster, (map.get(hoster) || 0) + amount);
}

function decrementHosterCount(map, hoster) {
  if (!hoster || !map.has(hoster)) return false;
  const next = map.get(hoster) - 1;
  if (next > 0) {
    map.set(hoster, next);
  } else {
    map.delete(hoster);
  }
  return true;
}

function isSafeSinglePathSegment(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) return false;
  return path.basename(value) === value;
}

function normalizeAllowedRetryKeySet(allowedKeys) {
  const out = new Set();
  if (!allowedKeys) return out;
  const iterable = allowedKeys instanceof Set ? allowedKeys : (Array.isArray(allowedKeys) ? allowedKeys : []);
  for (const raw of iterable) {
    if (typeof raw === 'string' && raw.trim()) out.add(raw.trim());
  }
  return out;
}

async function renameWithRetry(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.rename(srcPath, destPath);
      return true;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function extractOpenMegaQueueKeys(pendingQueue) {
  const keys = new Set();
  const sizesByKey = new Map();
  const jobs = Array.isArray(pendingQueue)
    ? pendingQueue
    : (pendingQueue && typeof pendingQueue === 'object' && Array.isArray(pendingQueue.queueJobs) ? pendingQueue.queueJobs : []);
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (!job || typeof job !== 'object') continue;
    const status = typeof job.status === 'string' ? job.status : '';
    if (status === 'done') continue;
    const fileStr = typeof job.file === 'string' ? job.file.trim() : '';
    const meta = job.megaMeta && typeof job.megaMeta === 'object' ? job.megaMeta : null;
    const isMega = job.sourceType === 'mega' || fileStr.startsWith('mega://') || Boolean(meta);
    if (!isMega) continue;
    let key = '';
    if (meta && typeof meta.canonicalFileKey === 'string' && meta.canonicalFileKey.trim()) {
      key = meta.canonicalFileKey.trim();
    } else if (fileStr.startsWith('mega://')) {
      key = fileStr;
    } else if (meta && typeof meta.nodeId === 'string' && meta.nodeId.trim()) {
      key = `mega://file/${meta.nodeId.trim()}`;
    }
    if (!key) continue;
    keys.add(key);
    const rawSize = Number(meta?.fileSize || job.bytesTotal || job.sourceSize || 0);
    if (Number.isFinite(rawSize) && rawSize > 0 && !sizesByKey.has(key)) {
      sizesByKey.set(key, Math.floor(rawSize));
    }
  }
  return { keys, sizesByKey };
}

function serializeRetryCacheManifest(bucket) {
  const entries = [];
  if (!bucket) return entries;
  for (let i = 0; i < bucket.order.length; i += 1) {
    const key = bucket.order[i];
    const item = bucket.entries.get(key);
    if (!item || !item.nodeDir || !item.filePath) continue;
    if (!isStrictSubpath(bucket.cacheDir, item.nodeDir)) continue;
    const dirName = path.relative(bucket.cacheDir, item.nodeDir);
    const fileBaseName = path.basename(item.filePath);
    if (!isSafeSinglePathSegment(dirName) || !isSafeSinglePathSegment(fileBaseName)) continue;
    entries.push({
      canonicalKey: item.canonicalKey,
      nodeId: typeof item.nodeId === 'string' ? item.nodeId : '',
      fileName: typeof item.fileName === 'string' ? item.fileName : fileBaseName,
      dirName,
      fileBaseName,
      actualFileSize: Math.max(0, Number(item.actualFileSize) || 0),
      expectedBytes: Math.max(0, Number(item.expectedBytes) || 0),
      lastMode: typeof item.lastMode === 'string' ? item.lastMode : null,
      lastPoolHealthy: Math.max(0, Number(item.lastPoolHealthy) || 0),
      retainedAt: Math.max(0, Number(item.retainedAt) || 0),
      expiresAt: Math.max(0, Number(item.expiresAt) || 0),
      seq: Math.max(0, Number(item.seq) || 0)
    });
  }
  return entries;
}

function queueRetryCacheManifestSync(stageRoot) {
  const resolvedRoot = path.resolve(stageRoot);
  const cacheDir = path.join(resolvedRoot, RETRY_CACHE_DIR_NAME);
  const manifestPath = path.join(resolvedRoot, RETRY_CACHE_MANIFEST_NAME);
  const prev = RETRY_CACHE_MANIFEST_CHAINS.get(resolvedRoot) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const bucket = getRetryCacheBucket(resolvedRoot, false);
    const entries = serializeRetryCacheManifest(bucket);
    if (entries.length === 0) {
      await safeRemovePath(manifestPath, resolvedRoot);
      await tryRemoveEmptyDir(cacheDir, resolvedRoot);
      await tryRemoveEmptyDir(resolvedRoot, path.dirname(resolvedRoot));
      return;
    }
    try {
      await fsp.mkdir(resolvedRoot, { recursive: true });
      const payload = JSON.stringify({ version: RETRY_CACHE_MANIFEST_VERSION, entries });
      const tmpPath = path.join(resolvedRoot, `${RETRY_CACHE_MANIFEST_NAME}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
      await fsp.writeFile(tmpPath, payload, 'utf8');
      try {
        await fsp.rename(tmpPath, manifestPath);
      } catch {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
      }
    } catch {}
  });
  RETRY_CACHE_MANIFEST_CHAINS.set(resolvedRoot, next);
  next.finally(() => {
    if (RETRY_CACHE_MANIFEST_CHAINS.get(resolvedRoot) === next) {
      RETRY_CACHE_MANIFEST_CHAINS.delete(resolvedRoot);
    }
  });
  return next;
}

async function flushRetryCacheManifest(stageRoot) {
  const resolvedRoot = path.resolve(stageRoot);
  const pending = RETRY_CACHE_MANIFEST_CHAINS.get(resolvedRoot);
  if (pending) {
    await pending.catch(() => {});
  }
}

function getRetryCacheBucket(stageRoot, create = false) {
  if (!create && RETRY_CACHE_BUCKETS.size === 0) return null;
  const existing = RETRY_CACHE_BUCKETS.get(stageRoot);
  if (existing) return existing;
  const resolvedRoot = path.resolve(stageRoot);
  let bucket = RETRY_CACHE_BUCKETS.get(resolvedRoot);
  if (!bucket && create) {
    bucket = {
      stageRoot: resolvedRoot,
      cacheDir: path.join(resolvedRoot, RETRY_CACHE_DIR_NAME),
      entries: new Map(),
      order: [],
      totalBytes: 0,
      evictingBytes: 0,
      nextExpiry: 0,
      timer: null,
      seq: 0
    };
    RETRY_CACHE_BUCKETS.set(resolvedRoot, bucket);
  }
  return bucket || null;
}

function maybeCleanupEmptyRetryBucket(bucket) {
  if (!bucket) return;
  if (bucket.entries.size === 0 && bucket.evictingBytes <= 0) {
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    if (RETRY_CACHE_BUCKETS.get(bucket.stageRoot) === bucket) {
      RETRY_CACHE_BUCKETS.delete(bucket.stageRoot);
    }
  }
}

function removeRetryCacheEntry(bucket, key, deleteFiles = false, syncManifest = true) {
  if (!bucket || !bucket.entries.has(key)) return null;
  const item = bucket.entries.get(key);
  bucket.entries.delete(key);
  const idx = bucket.order.indexOf(key);
  if (idx !== -1) bucket.order.splice(idx, 1);
  const size = Math.max(0, Number(item.actualFileSize) || 0);
  bucket.totalBytes = Math.max(0, bucket.totalBytes - size);
  let deletePromise = null;
  if (deleteFiles) {
    bucket.evictingBytes += size;
    deletePromise = (async () => {
      try {
        await safeRemovePath(item.filePath, bucket.stageRoot);
        await safeRemovePath(`${item.filePath}.part`, bucket.stageRoot);
        await safeRemovePath(`${item.filePath}.rd.part`, bucket.stageRoot);
        await safeRemovePath(item.nodeDir, bucket.stageRoot);
        await tryRemoveEmptyDir(bucket.cacheDir, bucket.stageRoot);
        await tryRemoveEmptyDir(bucket.stageRoot, path.dirname(bucket.stageRoot));
      } finally {
        bucket.evictingBytes = Math.max(0, bucket.evictingBytes - size);
        maybeCleanupEmptyRetryBucket(bucket);
      }
    })();
    deletePromise.catch(() => {});
  } else {
    maybeCleanupEmptyRetryBucket(bucket);
  }
  if (syncManifest) {
    void queueRetryCacheManifestSync(bucket.stageRoot);
  }
  return { item, deletePromise };
}

function scheduleRetryCacheTimer(bucket) {
  if (!bucket) return;
  if (bucket.timer !== null) {
    clearTimeout(bucket.timer);
    bucket.timer = null;
  }
  if (bucket.entries.size === 0) {
    maybeCleanupEmptyRetryBucket(bucket);
    return;
  }
  let earliest = Infinity;
  for (const item of bucket.entries.values()) {
    if (item.expiresAt < earliest) earliest = item.expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  bucket.nextExpiry = earliest;
  const delay = Math.min(MAX_SET_TIMEOUT_MS, Math.max(10, earliest - Date.now()));
  bucket.timer = setTimeout(() => {
    bucket.timer = null;
    pruneExpiredRetryCache(bucket.stageRoot);
  }, delay);
  if (typeof bucket.timer.unref === 'function') bucket.timer.unref();
}

function pruneExpiredRetryCache(stageRoot) {
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket) return [];
  const now = Date.now();
  if (bucket.timer !== null && now < bucket.nextExpiry) return [];
  const expiredKeys = [];
  for (const [key, item] of bucket.entries.entries()) {
    if (item.expiresAt <= now) expiredKeys.push(key);
  }
  const promises = [];
  for (const key of expiredKeys) {
    const removed = removeRetryCacheEntry(bucket, key, true, false);
    if (removed && removed.deletePromise) promises.push(removed.deletePromise);
  }
  if (expiredKeys.length > 0) {
    void queueRetryCacheManifestSync(bucket.stageRoot);
  }
  scheduleRetryCacheTimer(bucket);
  return promises;
}

function storeRetryCacheEntry(stageRoot, item, caps = {}) {
  pruneExpiredRetryCache(stageRoot);
  const bucket = getRetryCacheBucket(stageRoot, true);
  const evictPromises = [];
  const existing = bucket.entries.get(item.canonicalKey);
  if (existing) {
    const shouldDeleteOld = existing.nodeDir !== item.nodeDir;
    const removedOld = removeRetryCacheEntry(bucket, item.canonicalKey, shouldDeleteOld, false);
    if (removedOld && removedOld.deletePromise) evictPromises.push(removedOld.deletePromise);
  }
  const size = Math.max(0, Number(item.actualFileSize) || 0);
  bucket.seq += 1;
  const record = {
    ...item,
    actualFileSize: size,
    seq: bucket.seq
  };
  bucket.entries.set(record.canonicalKey, record);
  bucket.order.push(record.canonicalKey);
  bucket.totalBytes += size;

  const maxFiles = Number.isFinite(Number(caps.maxFiles)) ? Math.max(0, Math.floor(Number(caps.maxFiles))) : Infinity;
  const maxDiskBytes = Number.isFinite(Number(caps.maxDiskBytes)) ? Math.max(0, Math.floor(Number(caps.maxDiskBytes))) : Infinity;
  for (let i = 0; i < bucket.order.length; ) {
    const overFiles = bucket.entries.size > maxFiles;
    const overDisk = bucket.totalBytes > maxDiskBytes;
    if (!overFiles && !overDisk) break;
    const candidateKey = bucket.order[i];
    if (candidateKey === record.canonicalKey && bucket.entries.size > 1) {
      i += 1;
      continue;
    }
    const removed = removeRetryCacheEntry(bucket, candidateKey, true, false);
    if (removed && removed.deletePromise) evictPromises.push(removed.deletePromise);
  }
  void queueRetryCacheManifestSync(bucket.stageRoot);
  scheduleRetryCacheTimer(bucket);
  return evictPromises;
}

function peekRetryCacheEntry(stageRoot, canonicalKey, meta = null) {
  pruneExpiredRetryCache(stageRoot);
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket) return null;
  const item = bucket.entries.get(canonicalKey);
  if (!item) return null;
  const metaSize = Number(meta && meta.fileSize);
  if (Number.isFinite(metaSize) && metaSize > 0 && item.actualFileSize > 0 && metaSize !== item.actualFileSize) {
    return null;
  }
  return item;
}

function claimRetryCacheEntry(stageRoot, canonicalKey, meta = null) {
  const item = peekRetryCacheEntry(stageRoot, canonicalKey, meta);
  if (!item) return null;
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket) return null;
  const removed = removeRetryCacheEntry(bucket, canonicalKey, false, true);
  scheduleRetryCacheTimer(bucket);
  return removed ? removed.item : null;
}

function getRetryCacheUsage(stageRoot) {
  pruneExpiredRetryCache(stageRoot);
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket) return { count: 0, totalBytes: 0, evictingBytes: 0 };
  return {
    count: bucket.entries.size,
    totalBytes: bucket.totalBytes,
    evictingBytes: bucket.evictingBytes
  };
}

function getRetryCacheEntryBytes(stageRoot, canonicalKey) {
  if (!canonicalKey) return 0;
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket) return 0;
  const item = bucket.entries.get(canonicalKey);
  return item ? Math.max(0, Number(item.actualFileSize) || 0) : 0;
}

function evictRetryCacheToFreeBytes(stageRoot, bytesToFree, preferSkipKeys = null, hardExcludeKey = null) {
  const bucket = getRetryCacheBucket(stageRoot, false);
  if (!bucket || bytesToFree <= 0) return [];
  let remainingToFree = bytesToFree;
  const promises = [];
  let changed = false;
  const tryEvictPass = (skipPreferred) => {
    for (let i = 0; i < bucket.order.length && remainingToFree > 0; ) {
      const key = bucket.order[i];
      if (hardExcludeKey && key === hardExcludeKey) {
        i += 1;
        continue;
      }
      if (skipPreferred && preferSkipKeys && preferSkipKeys.has(key)) {
        i += 1;
        continue;
      }
      const item = bucket.entries.get(key);
      const size = Math.max(0, Number(item && item.actualFileSize) || 0);
      const removed = removeRetryCacheEntry(bucket, key, true, false);
      if (removed) changed = true;
      if (removed && removed.deletePromise) promises.push(removed.deletePromise);
      remainingToFree -= Math.max(1, size);
    }
  };
  tryEvictPass(true);
  if (remainingToFree > 0) tryEvictPass(false);
  if (changed) void queueRetryCacheManifestSync(bucket.stageRoot);
  scheduleRetryCacheTimer(bucket);
  return promises;
}

async function reconcileRetryCacheForStageRoot(stageRoot, allowedKeys) {
  const resolvedRoot = path.resolve(stageRoot);
  const allowedSet = normalizeAllowedRetryKeySet(allowedKeys);
  const bucket = getRetryCacheBucket(resolvedRoot, false);
  if (!bucket) {
    return { removedCount: 0, remainingCount: 0, freedBytes: 0 };
  }
  const promises = [];
  let removedCount = 0;
  let freedBytes = 0;
  const keys = [...bucket.order];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (allowedSet.has(key)) continue;
    const item = bucket.entries.get(key);
    const size = Math.max(0, Number(item && item.actualFileSize) || 0);
    const removed = removeRetryCacheEntry(bucket, key, true, false);
    if (removed) {
      removedCount += 1;
      freedBytes += size;
      if (removed.deletePromise) promises.push(removed.deletePromise);
    }
  }
  const remainingCount = bucket.entries.size;
  if (removedCount > 0) {
    void queueRetryCacheManifestSync(resolvedRoot);
  }
  scheduleRetryCacheTimer(bucket);
  if (promises.length > 0) {
    await Promise.allSettled(promises);
  }
  if (removedCount > 0) {
    await flushRetryCacheManifest(resolvedRoot);
  }
  return { removedCount, remainingCount, freedBytes };
}

async function hydrateAndPruneRetryCacheOnStartup(stageRoot, options = {}) {
  const resolvedRoot = path.resolve(stageRoot);
  const cacheDir = path.join(resolvedRoot, RETRY_CACHE_DIR_NAME);
  const manifestPath = path.join(resolvedRoot, RETRY_CACHE_MANIFEST_NAME);
  const allowedSet = normalizeAllowedRetryKeySet(options.allowedRetryKeys);
  const expectedSizesByKey = options.expectedSizesByKey instanceof Map ? options.expectedSizesByKey : null;
  const maxFiles = Number.isFinite(Number(options.maxFiles)) && Number(options.maxFiles) > 0
    ? Math.floor(Number(options.maxFiles))
    : MAX_CONCURRENT_FILES_CAP;
  const maxDiskBytes = Number.isFinite(Number(options.maxDiskBytes)) && Number(options.maxDiskBytes) > 0
    ? Math.floor(Number(options.maxDiskBytes))
    : MAX_DISK_BYTES_CAP;
  const maxTtlMs = Number.isFinite(Number(options.maxTtlMs)) && Number(options.maxTtlMs) > 0
    ? Math.min(MAX_RETAIN_FAILED_TTL_MS, Math.floor(Number(options.maxTtlMs)))
    : DEFAULT_RETAIN_FAILED_TTL_MS;

  let cacheStat;
  try {
    cacheStat = await fsp.lstat(cacheDir);
  } catch {
    await safeRemovePath(manifestPath, resolvedRoot);
    return { preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 0 };
  }
  if (!cacheStat.isDirectory() || cacheStat.isSymbolicLink()) {
    await safeRemovePath(cacheDir, resolvedRoot);
    await safeRemovePath(manifestPath, resolvedRoot);
    return { preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 1 };
  }

  let diskChildren = [];
  try {
    diskChildren = await fsp.readdir(cacheDir);
  } catch {
    return { preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 0 };
  }

  let parsed = null;
  if (allowedSet.size > 0) {
    try {
      const raw = await fsp.readFile(manifestPath, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && obj.version === RETRY_CACHE_MANIFEST_VERSION && Array.isArray(obj.entries)) {
        parsed = obj.entries;
      }
    } catch {}
  }

  if (!parsed || parsed.length === 0) {
    const prunedCount = diskChildren.length;
    await safeRemovePath(cacheDir, resolvedRoot);
    await safeRemovePath(manifestPath, resolvedRoot);
    return { preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: prunedCount };
  }

  const now = Date.now();
  const validByKey = new Map();
  for (let i = 0; i < parsed.length; i += 1) {
    const rec = parsed[i];
    if (!rec || typeof rec !== 'object') continue;
    const key = typeof rec.canonicalKey === 'string' ? rec.canonicalKey.trim() : '';
    if (!key || !allowedSet.has(key)) continue;
    if (!isSafeSinglePathSegment(rec.dirName) || !isSafeSinglePathSegment(rec.fileBaseName)) continue;
    const nodeDir = path.join(cacheDir, rec.dirName);
    const filePath = path.join(nodeDir, rec.fileBaseName);
    if (!isStrictSubpath(cacheDir, nodeDir) || !isStrictSubpath(nodeDir, filePath)) continue;
    const retainedAt = Number(rec.retainedAt) || 0;
    const rawExpiresAt = Number(rec.expiresAt) || 0;
    const cappedExpiresAt = retainedAt > 0 ? Math.min(rawExpiresAt, retainedAt + maxTtlMs) : rawExpiresAt;
    if (!Number.isFinite(cappedExpiresAt) || cappedExpiresAt <= now) continue;
    if (retainedAt > 0 && now - retainedAt > maxTtlMs) continue;

    let dirStat;
    let fileStat;
    try {
      dirStat = await fsp.lstat(nodeDir);
      fileStat = await fsp.lstat(filePath);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
    const actualSize = Math.max(0, Number(fileStat.size) || 0);
    if (actualSize <= 0 || actualSize > maxDiskBytes) continue;
    const recordedSize = Math.max(0, Number(rec.actualFileSize) || 0);
    if (recordedSize > 0 && recordedSize !== actualSize) continue;
    const queueExpectedSize = expectedSizesByKey ? Number(expectedSizesByKey.get(key) || 0) : 0;
    if (Number.isFinite(queueExpectedSize) && queueExpectedSize > 0 && queueExpectedSize !== actualSize) continue;

    const candidate = {
      canonicalKey: key,
      nodeId: typeof rec.nodeId === 'string' ? rec.nodeId : '',
      fileName: typeof rec.fileName === 'string' && rec.fileName ? rec.fileName : rec.fileBaseName,
      dirName: rec.dirName,
      nodeDir,
      filePath,
      actualFileSize: actualSize,
      expectedBytes: Math.max(actualSize, Number(rec.expectedBytes) || actualSize),
      meta: null,
      lastMode: typeof rec.lastMode === 'string' ? rec.lastMode : null,
      lastPoolHealthy: Math.max(0, Number(rec.lastPoolHealthy) || 0),
      retainedAt: retainedAt > 0 ? retainedAt : now,
      expiresAt: cappedExpiresAt,
      seq: Math.max(0, Number(rec.seq) || i + 1)
    };
    const prev = validByKey.get(key);
    if (!prev || candidate.retainedAt >= prev.retainedAt) {
      validByKey.set(key, candidate);
    }
  }

  const ordered = [...validByKey.values()].sort((a, b) => (a.retainedAt - b.retainedAt) || (a.seq - b.seq));
  let totalBytes = 0;
  for (let i = 0; i < ordered.length; i += 1) totalBytes += ordered[i].actualFileSize;
  let dropCount = 0;
  while (ordered.length - dropCount > maxFiles || totalBytes > maxDiskBytes) {
    totalBytes -= ordered[dropCount].actualFileSize;
    dropCount += 1;
  }
  const surviving = dropCount > 0 ? ordered.slice(dropCount) : ordered;

  const keptDirNames = new Set();
  let preservedRetryBytes = 0;
  if (surviving.length > 0) {
    const bucket = getRetryCacheBucket(resolvedRoot, true);
    for (let i = 0; i < surviving.length; i += 1) {
      const item = surviving[i];
      bucket.seq += 1;
      const record = {
        canonicalKey: item.canonicalKey,
        nodeId: item.nodeId,
        fileName: item.fileName,
        nodeDir: item.nodeDir,
        filePath: item.filePath,
        actualFileSize: item.actualFileSize,
        expectedBytes: item.expectedBytes,
        meta: null,
        lastMode: item.lastMode,
        lastPoolHealthy: item.lastPoolHealthy,
        retainedAt: item.retainedAt,
        expiresAt: item.expiresAt,
        seq: bucket.seq
      };
      bucket.entries.set(record.canonicalKey, record);
      bucket.order.push(record.canonicalKey);
      bucket.totalBytes += record.actualFileSize;
      keptDirNames.add(item.dirName);
      preservedRetryBytes += record.actualFileSize;
    }
    scheduleRetryCacheTimer(bucket);
  }

  let prunedRetryCount = 0;
  for (let i = 0; i < diskChildren.length; i += 1) {
    const childName = diskChildren[i];
    if (keptDirNames.has(childName)) continue;
    const childPath = path.join(cacheDir, childName);
    if (!isStrictSubpath(cacheDir, childPath)) continue;
    try {
      await fsp.rm(childPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      prunedRetryCount += 1;
    } catch {}
  }

  if (surviving.length > 0) {
    await queueRetryCacheManifestSync(resolvedRoot);
  } else {
    await safeRemovePath(cacheDir, resolvedRoot);
    await safeRemovePath(manifestPath, resolvedRoot);
  }

  return {
    preservedRetryCount: surviving.length,
    preservedRetryBytes,
    prunedRetryCount
  };
}

async function clearRetryCacheForStageRoot(stageRoot) {
  const resolvedRoot = path.resolve(stageRoot);
  const bucket = getRetryCacheBucket(resolvedRoot, false);
  const promises = [];
  if (bucket) {
    const keys = [...bucket.order];
    for (const key of keys) {
      const removed = removeRetryCacheEntry(bucket, key, true, false);
      if (removed && removed.deletePromise) promises.push(removed.deletePromise);
    }
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
  }
  if (promises.length > 0) {
    await Promise.allSettled(promises);
  }
  await flushRetryCacheManifest(resolvedRoot);
  const cacheDir = path.join(resolvedRoot, RETRY_CACHE_DIR_NAME);
  const manifestPath = path.join(resolvedRoot, RETRY_CACHE_MANIFEST_NAME);
  await safeRemovePath(manifestPath, resolvedRoot);
  await safeRemovePath(cacheDir, resolvedRoot);
  await tryRemoveEmptyDir(resolvedRoot, path.dirname(resolvedRoot));
}

class MegaStageCoordinator {
  constructor(options = {}) {
    const rawStagePath = options.stageDir !== undefined && options.stageDir !== null && String(options.stageDir).trim() !== ''
      ? String(options.stageDir).trim()
      : (options.tempRoot !== undefined && options.tempRoot !== null && String(options.tempRoot).trim() !== ''
        ? String(options.tempRoot).trim()
        : '');
    const resolvedStage = resolveStageTempRoot(rawStagePath, {
      fallbackTempRoot: options.fallbackTempRoot || os.tmpdir(),
      checkWritable: options.checkWritable !== false
    });
    this.tempRoot = resolvedStage.tempRoot;
    this.stageRoot = resolvedStage.stageRoot;
    this.stageFallbackUsed = resolvedStage.fallbackUsed;
    this.stageFallbackReason = resolvedStage.fallbackReason;
    this.requestedStageDir = resolvedStage.requestedPath;
    const rawBatchId = sanitizeSegment(options.batchId, `batch-${crypto.randomBytes(6).toString('hex')}`);
    const initialBatchDir = path.join(this.stageRoot, rawBatchId);
    if (initialBatchDir.length > 180) {
      const compactBatchHash = crypto.createHash('sha256').update(rawBatchId).digest('hex').slice(0, 8);
      this.batchId = `b${compactBatchHash}`;
      this.batchDir = path.join(this.stageRoot, this.batchId);
    } else {
      this.batchId = rawBatchId;
      this.batchDir = initialBatchDir;
    }

    const rawMaxFiles = Number(options.maxConcurrentFiles);
    this.maxConcurrentFiles = Number.isFinite(rawMaxFiles) && rawMaxFiles > 0
      ? Math.min(MAX_CONCURRENT_FILES_CAP, Math.max(1, Math.round(rawMaxFiles)))
      : DEFAULT_MAX_CONCURRENT_FILES;

    const rawMaxDisk = Number(options.maxDiskBytes);
    this.maxDiskBytes = Number.isFinite(rawMaxDisk) && rawMaxDisk > 0
      ? Math.min(MAX_DISK_BYTES_CAP, Math.max(1, Math.floor(rawMaxDisk)))
      : DEFAULT_MAX_DISK_BYTES;

    const rawMaxDownloads = Number(options.maxActiveMegaDownloads ?? options.maxActiveDownloads);
    this.maxActiveMegaDownloads = Number.isFinite(rawMaxDownloads) && rawMaxDownloads > 0
      ? Math.min(MAX_ACTIVE_MEGA_DOWNLOADS, Math.max(MIN_ACTIVE_MEGA_DOWNLOADS, Math.round(rawMaxDownloads)))
      : DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS;

    const rawRetryDelay = Number(options.fileRetryDelayMs);
    this.fileRetryDelayMs = Number.isFinite(rawRetryDelay) && rawRetryDelay >= 0
      ? Math.floor(rawRetryDelay)
      : DEFAULT_FILE_RETRY_DELAY_MS;

    const rawCleanupTimeout = Number(options.cleanupTimeoutMs);
    this.cleanupTimeoutMs = Number.isFinite(rawCleanupTimeout) && rawCleanupTimeout > 0
      ? Math.floor(rawCleanupTimeout)
      : DEFAULT_CLEANUP_BATCH_TIMEOUT_MS;

    this._explicitRetainMaxFiles = options.retainFailedMaxFiles !== undefined;
    this._explicitRetainMaxDiskBytes = options.retainFailedMaxDiskBytes !== undefined;
    this.retainFailedMaxFiles = this._resolveRetainMaxFiles(options.retainFailedMaxFiles);
    this.retainFailedMaxDiskBytes = this._resolveRetainMaxDiskBytes(options.retainFailedMaxDiskBytes);
    const rawRetainTtl = Number(options.retainFailedTtlMs);
    this.retainFailedTtlMs = options.retainFailedTtlMs !== undefined && Number.isFinite(rawRetainTtl) && rawRetainTtl >= 0
      ? Math.min(MAX_RETAIN_FAILED_TTL_MS, Math.floor(rawRetainTtl))
      : DEFAULT_RETAIN_FAILED_TTL_MS;

    this._plans = new Map();
    this._planOrder = [];
    this._retainedOrder = [];
    this._retainedSeq = 0;
    this._retainedExpiryTimer = null;
    this._evictingFiles = 0;
    this._evictingDiskBytes = 0;
    this._pendingRecoveryHosters = new Map();
    this._failedKeys = new Map();
    this._entrySeq = 0;
    this._generationSeq = 0;
    this._activeFiles = 0;
    this._reservedDiskBytes = 0;
    this._budgetWaiters = [];
    this._activeDownloads = 0;
    this._tailOverlapCount = 0;
    this._downloadWaiters = [];
    this._downloadFactory = null;
    this._prewarmFactory = typeof options.prewarmFactory === 'function' ? options.prewarmFactory : null;
    const rawPrewarmLookahead = Number(options.prewarmLookahead);
    this._explicitPrewarmLookahead = options.prewarmLookahead !== undefined && Number.isFinite(rawPrewarmLookahead) && rawPrewarmLookahead >= 0;
    this.prewarmLookahead = this._resolvePrewarmLookahead(options.prewarmLookahead);
    const rawPrewarmTtl = Number(options.prewarmTtlMs);
    this.prewarmTtlMs = options.prewarmTtlMs !== undefined && Number.isFinite(rawPrewarmTtl) && rawPrewarmTtl >= 0
      ? Math.floor(rawPrewarmTtl)
      : DEFAULT_PREWARM_TTL_MS;
    const rawPrewarmConcurrency = Number(options.prewarmConcurrency);
    this._explicitPrewarmConcurrency = options.prewarmConcurrency !== undefined && Number.isFinite(rawPrewarmConcurrency) && rawPrewarmConcurrency > 0;
    this.prewarmConcurrency = this._resolvePrewarmConcurrency(options.prewarmConcurrency);
    const rawPrewarmUrlCount = Number(options.prewarmUrlCount);
    this.prewarmUrlCount = Number.isFinite(rawPrewarmUrlCount) && rawPrewarmUrlCount > 0
      ? Math.min(MAX_PREWARM_URL_COUNT, Math.max(1, Math.floor(rawPrewarmUrlCount)))
      : DEFAULT_PREWARM_URL_COUNT;
    this._prewarmInFlight = new Map();
    this._prewarmCache = new Map();
    this._onEntryUpdate = typeof options.onEntryUpdate === 'function' ? options.onEntryUpdate : null;
    this._prefetchedFiles = 0;
    this._disposed = false;
  }

  _resolvePrewarmLookahead(raw) {
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        return Math.min(MAX_PREWARM_LOOKAHEAD, Math.floor(n));
      }
    }
    return Math.min(MAX_PREWARM_LOOKAHEAD, Math.max(4, this.maxActiveMegaDownloads + this._getMaxTailOverlap() + 2));
  }

  _resolvePrewarmConcurrency(raw) {
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) {
        return Math.min(MAX_PREWARM_CONCURRENCY, Math.floor(n));
      }
    }
    return Math.min(MAX_PREWARM_CONCURRENCY, Math.max(DEFAULT_PREWARM_CONCURRENCY, Math.ceil(this.maxActiveMegaDownloads / 2)));
  }

  _getMaxTailOverlap() {
    if (this.maxActiveMegaDownloads < 2) return 0;
    return Math.min(8, Math.max(1, Math.ceil(this.maxActiveMegaDownloads / 2)));
  }

  _normalizePrewarmResult(res) {
    if (!res) return null;
    const list = Array.isArray(res)
      ? res
      : (Array.isArray(res.urls) ? res.urls : (res.downloadUrl ? [res] : []));
    const normalized = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (typeof item === 'string' && item.trim()) {
        normalized.push({ downloadUrl: item.trim(), size: 0 });
      } else if (item && typeof item === 'object' && typeof item.downloadUrl === 'string' && item.downloadUrl.trim()) {
        normalized.push({
          downloadUrl: item.downloadUrl.trim(),
          size: Number.isFinite(Number(item.size)) && Number(item.size) > 0 ? Math.floor(Number(item.size)) : 0
        });
      }
    }
    return normalized.length > 0 ? normalized : null;
  }

  _getFreshPrewarmedUrls(key, consume = false) {
    const cached = this._prewarmCache.get(key);
    if (!cached) return null;
    if (this.prewarmTtlMs > 0 && Date.now() - cached.fetchedAt > this.prewarmTtlMs) {
      this._prewarmCache.delete(key);
      return null;
    }
    if (consume) {
      this._prewarmCache.delete(key);
    }
    return Array.isArray(cached.urls) && cached.urls.length > 0 ? cached.urls.slice() : null;
  }

  _clearPrewarmForKey(key) {
    if (!key) return;
    this._prewarmCache.delete(key);
    const inflight = this._prewarmInFlight.get(key);
    if (inflight) {
      this._prewarmInFlight.delete(key);
      try {
        inflight.controller.abort(createAbortError('Prewarm cancelled'));
      } catch {}
    }
  }

  _abortAllPrewarms() {
    this._prewarmCache.clear();
    for (const inflight of this._prewarmInFlight.values()) {
      try {
        inflight.controller.abort(createAbortError('Stage batch cleaned up'));
      } catch {}
    }
    this._prewarmInFlight.clear();
  }

  _prunePrewarmCache(now) {
    if (this._prewarmCache.size === 0) return;
    for (const [key, item] of this._prewarmCache.entries()) {
      const entry = this._plans.get(key);
      const staleEntry = !entry || entry.state === 'downloading' || entry.state === 'ready' || entry.state === 'retained' || entry.state === 'cleaned' || entry.state === 'failed';
      const expired = this.prewarmTtlMs > 0 && now - item.fetchedAt > this.prewarmTtlMs;
      if (staleEntry || expired) {
        this._prewarmCache.delete(key);
      }
    }
  }

  _selectPrewarmCandidates(limit) {
    if (limit <= 0) return [];
    const now = Date.now();
    const seen = new Set();
    const picked = [];
    const stagedByHoster = this._getStagedCountByHoster();

    const pickFairFromPool = (pool) => {
      const remaining = pool.slice();
      while (remaining.length > 0 && picked.length < limit) {
        const indices = remaining.map((_, idx) => idx);
        const pickIdx = this._pickFairIndex(indices, remaining, stagedByHoster, e => e);
        const chosenIdx = pickIdx === -1 ? 0 : pickIdx;
        const [entry] = remaining.splice(chosenIdx, 1);
        picked.push(entry);
        this._incrementStagedCountForEntry(stagedByHoster, entry);
      }
    };

    const admissibleDemandPool = [];
    const blockedDemandPool = [];
    const admissibleWaiterPool = [];
    const blockedWaiterPool = [];
    for (let i = 0; i < this._downloadWaiters.length; i += 1) {
      const w = this._downloadWaiters[i];
      const entry = w && w.entry;
      if (!entry || seen.has(entry.canonicalKey)) continue;
      if (entry.state !== 'waiting-download' && entry.state !== 'waiting-budget') continue;
      if ((entry._prewarmRetryAfter || 0) > now) continue;
      seen.add(entry.canonicalKey);
      const admissible = this._isDownloadWaiterAdmissible(w);
      if (entry.activeCallers > 0) {
        if (admissible) admissibleDemandPool.push(entry);
        else blockedDemandPool.push(entry);
      } else if (admissible) {
        admissibleWaiterPool.push(entry);
      } else {
        blockedWaiterPool.push(entry);
      }
    }

    const admissiblePlannedPool = [];
    const blockedPlannedPool = [];
    if (this._downloadFactory) {
      for (let i = 0; i < this._planOrder.length; i += 1) {
        const key = this._planOrder[i];
        if (seen.has(key)) continue;
        const entry = this._plans.get(key);
        if (!entry || entry.state !== 'planned' || entry.downloadPromise || entry.remainingHosters.size === 0) continue;
        if ((entry._prewarmRetryAfter || 0) > now) continue;
        if (peekRetryCacheEntry(this.stageRoot, key, entry.meta)) continue;
        seen.add(key);
        if (this._canAcquireBudget(entry.expectedBytes, key)) {
          admissiblePlannedPool.push(entry);
        } else {
          blockedPlannedPool.push(entry);
        }
      }
    }

    pickFairFromPool(admissibleDemandPool);
    if (picked.length < limit) pickFairFromPool(admissibleWaiterPool);
    if (picked.length < limit) pickFairFromPool(admissiblePlannedPool);
    if (picked.length < limit) pickFairFromPool(blockedDemandPool);
    if (picked.length < limit) pickFairFromPool(blockedWaiterPool);
    if (picked.length < limit) pickFairFromPool(blockedPlannedPool);

    return picked;
  }

  _launchPrewarmForEntry(entry) {
    if (this._disposed || !this._prewarmFactory || !entry) return false;
    const key = entry.canonicalKey;
    if (this._prewarmInFlight.has(key) || this._getFreshPrewarmedUrls(key, false)) return false;
    if ((entry._prewarmRetryAfter || 0) > Date.now()) return false;
    if (entry.state !== 'planned' && entry.state !== 'waiting-download' && entry.state !== 'waiting-budget') {
      return false;
    }
    const controller = new AbortController();
    const generation = entry.generation;
    const run = Promise.resolve()
      .then(() => this._prewarmFactory(entry.meta, {
        canonicalKey: key,
        signal: controller.signal,
        count: this.prewarmUrlCount
      }))
      .then((res) => {
        const urls = this._normalizePrewarmResult(res);
        if (
          urls
          && !this._disposed
          && !controller.signal.aborted
          && this._plans.get(key) === entry
          && entry.generation === generation
          && entry.state !== 'cleaned'
          && entry.state !== 'failed'
          && entry.state !== 'ready'
        ) {
          this._prewarmCache.set(key, { urls, fetchedAt: Date.now() });
          entry._prewarmRetryAfter = 0;
          return urls;
        }
        if (!controller.signal.aborted && !this._disposed && this._plans.get(key) === entry) {
          entry._prewarmRetryAfter = Date.now() + PREWARM_FAILURE_COOLDOWN_MS;
        }
        return null;
      })
      .catch(() => {
        if (!controller.signal.aborted && !this._disposed && this._plans.get(key) === entry) {
          entry._prewarmRetryAfter = Date.now() + PREWARM_FAILURE_COOLDOWN_MS;
        }
        return null;
      })
      .finally(() => {
        const current = this._prewarmInFlight.get(key);
        if (current && current.controller === controller) {
          this._prewarmInFlight.delete(key);
        }
        if (!this._disposed) {
          this._schedulePrewarm();
        }
      });
    this._prewarmInFlight.set(key, { controller, promise: run });
    return true;
  }

  _schedulePrewarm() {
    if (this._disposed || !this._prewarmFactory || this.prewarmLookahead <= 0) return 0;
    const now = Date.now();
    this._prunePrewarmCache(now);
    if (this._prewarmInFlight.size >= this.prewarmConcurrency) return 0;
    const candidates = this._selectPrewarmCandidates(this.prewarmLookahead);
    let launched = 0;
    for (let i = 0; i < candidates.length && this._prewarmInFlight.size < this.prewarmConcurrency; i += 1) {
      if (this._launchPrewarmForEntry(candidates[i])) {
        launched += 1;
      }
    }
    return launched;
  }

  async _awaitInFlightPrewarm(key, signal) {
    const inflight = this._prewarmInFlight.get(key);
    if (!inflight) return this._getFreshPrewarmedUrls(key, true);
    if (signal && signal.aborted) {
      throw createAbortError();
    }
    let onAbort = null;
    let timer = null;
    try {
      const racers = [inflight.promise];
      racers.push(new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), PREWARM_WAIT_CAP_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }));
      if (signal) {
        racers.push(new Promise((_, reject) => {
          onAbort = () => {
            try {
              inflight.controller.abort(createAbortError());
            } catch {}
            reject(createAbortError());
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }));
      }
      const awaited = await Promise.race(racers);
      const cached = this._getFreshPrewarmedUrls(key, true);
      if (cached) return cached;
      return Array.isArray(awaited) && awaited.length > 0 ? awaited.slice() : null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  _resolveRetainMaxFiles(raw) {
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        return Math.min(this.maxConcurrentFiles, Math.floor(n));
      }
    }
    return this.maxConcurrentFiles;
  }

  _resolveRetainMaxDiskBytes(raw) {
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        return Math.min(this.maxDiskBytes, Math.floor(n));
      }
    }
    const floorCap = Math.min(this.maxDiskBytes, DEFAULT_RETAIN_DISK_FLOOR_BYTES);
    return Math.min(this.maxDiskBytes, Math.max(floorCap, Math.floor(this.maxDiskBytes * 0.5)));
  }

  _removeFromRetainedOrder(key) {
    const idx = this._retainedOrder.indexOf(key);
    if (idx !== -1) this._retainedOrder.splice(idx, 1);
  }

  _getRetryCacheBytes() {
    const usage = getRetryCacheUsage(this.stageRoot);
    return usage.totalBytes + usage.evictingBytes;
  }

  _scheduleRetainedExpiryTimer() {
    if (this._retainedExpiryTimer !== null) {
      clearTimeout(this._retainedExpiryTimer);
      this._retainedExpiryTimer = null;
    }
    if (this._disposed || this._retainedOrder.length === 0 || this.retainFailedTtlMs <= 0) return;
    let earliest = Infinity;
    for (const key of this._retainedOrder) {
      const entry = this._plans.get(key);
      if (!entry || entry.state !== 'retained') continue;
      const exp = (entry.retainedAt || 0) + this.retainFailedTtlMs;
      if (exp < earliest) earliest = exp;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(MAX_SET_TIMEOUT_MS, Math.max(10, earliest - Date.now()));
    this._retainedExpiryTimer = setTimeout(() => {
      this._retainedExpiryTimer = null;
      this._evictExpiredRetained();
    }, delay);
    if (typeof this._retainedExpiryTimer.unref === 'function') this._retainedExpiryTimer.unref();
  }

  _evictExpiredRetained() {
    if (this._disposed || this._retainedOrder.length === 0) return;
    const now = Date.now();
    const expired = [];
    for (const key of this._retainedOrder) {
      const entry = this._plans.get(key);
      if (!entry || entry.state !== 'retained') continue;
      if ((entry.retainedAt || 0) + this.retainFailedTtlMs <= now) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      void this._finalizeCleanup(entry);
    }
    this._scheduleRetainedExpiryTimer();
  }

  _enforceRetainedBounds(excludeKey = null) {
    if (this._disposed || this._retainedOrder.length === 0) return;
    let count = 0;
    let bytes = 0;
    for (const key of this._retainedOrder) {
      const entry = this._plans.get(key);
      if (!entry || entry.state !== 'retained') continue;
      count += 1;
      bytes += Math.max(0, Number(entry.reservedBytes || entry.actualFileSize) || 0);
    }
    const toEvict = [];
    for (let i = 0; i < this._retainedOrder.length; i += 1) {
      if (count <= this.retainFailedMaxFiles && bytes <= this.retainFailedMaxDiskBytes) break;
      const key = this._retainedOrder[i];
      if (excludeKey && key === excludeKey && count > 1) continue;
      const entry = this._plans.get(key);
      if (!entry || entry.state !== 'retained') continue;
      toEvict.push(entry);
      count = Math.max(0, count - 1);
      bytes = Math.max(0, bytes - Math.max(0, Number(entry.reservedBytes || entry.actualFileSize) || 0));
    }
    for (const entry of toEvict) {
      void this._finalizeCleanup(entry);
    }
  }

  _hasBudgetBlockedDownloadWaiter() {
    for (let i = 0; i < this._downloadWaiters.length; i += 1) {
      const waiter = this._downloadWaiters[i];
      if (!waiter.requireBudget) continue;
      const key = waiter.entry ? waiter.entry.canonicalKey : null;
      if (!this._canAcquireBudget(waiter.neededBytes, key)) {
        return true;
      }
    }
    return false;
  }

  _hasUnstartedPlannedEntry() {
    if (!this._downloadFactory) return false;
    for (let i = 0; i < this._planOrder.length; i += 1) {
      const plan = this._plans.get(this._planOrder[i]);
      if (plan && plan.state === 'planned' && !plan.downloadPromise && plan.remainingHosters.size > 0) {
        return true;
      }
    }
    return false;
  }

  _canRetainEntry(entry) {
    if (this._disposed) return false;
    if (!entry || entry.state !== 'ready' || !entry.result || !entry.result.filePath) return false;
    if (this.retainFailedMaxFiles <= 0 || this.retainFailedMaxDiskBytes <= 0 || this.retainFailedTtlMs <= 0) return false;
    if (this._budgetWaiters.length > 0 || this._hasBudgetBlockedDownloadWaiter()) return false;
    if (this._activeFiles >= this.maxConcurrentFiles && this._hasUnstartedPlannedEntry()) return false;
    const entryBytes = Math.max(0, Number(entry.reservedBytes || entry.actualFileSize) || 0);
    if (entryBytes > this.retainFailedMaxDiskBytes) return false;
    return true;
  }

  _canSpillToRetryCache(entry) {
    if (this._disposed) return false;
    if (!entry || entry.state !== 'ready' || !entry.result || !entry.result.filePath) return false;
    if (this.retainFailedMaxFiles <= 0 || this.retainFailedMaxDiskBytes <= 0 || this.retainFailedTtlMs <= 0) return false;
    const entryBytes = Math.max(0, Number(entry.reservedBytes || entry.actualFileSize) || 0);
    if (entryBytes > this.retainFailedMaxDiskBytes) return false;
    const heldBytes = entry.slotHeld ? Math.max(0, Number(entry.reservedBytes) || 0) : 0;
    const projectedDisk = Math.max(0, this._reservedDiskBytes - heldBytes) + this._getRetryCacheBytes() + entryBytes;
    if (projectedDisk > this.maxDiskBytes) return false;
    return true;
  }

  async _spillEntryToRetryCache(entry) {
    if (!this._canSpillToRetryCache(entry)) return false;
    if (entry.activeLeases && entry.activeLeases.size > 0) return false;
    const sourceFilePath = entry.result.filePath;
    const sourceFileName = entry.result.fileName || entry.fileName;
    const sourceNodeDir = entry.nodeDir;
    const retryCacheDir = path.join(this.stageRoot, RETRY_CACHE_DIR_NAME);

    entry.state = 'cleaned';
    entry.result = null;
    entry.downloadPromise = null;
    entry.downloadAbortController = null;
    entry.lastSpeedBps = 0;
    entry.lastDirectSlots = 0;
    entry.lastProxySlots = 0;
    entry.failedHosters.clear();
    entry.retainedAt = 0;
    entry.retainedSeq = 0;
    entry.remainingHosters.clear();
    entry.activeLeases.clear();
    this._removeFromRetainedOrder(entry.canonicalKey);
    if (this._plans.get(entry.canonicalKey) === entry) {
      this._plans.delete(entry.canonicalKey);
      this._removeFromPlanOrder(entry.canonicalKey);
    }
    this._clearPrewarmForKey(entry.canonicalKey);
    this._scheduleRetainedExpiryTimer();

    let spilled = false;
    try {
      const st = await fsp.stat(sourceFilePath);
      const fileSize = st.isFile() ? Math.max(0, Number(st.size) || 0) : 0;
      if (st.isFile() && fileSize > 0 && fileSize <= this.retainFailedMaxDiskBytes) {
        await fsp.mkdir(retryCacheDir, { recursive: true });
        const now = Date.now();
        let targetDir = sourceNodeDir;
        let targetFilePath = sourceFilePath;
        if (!isStrictSubpath(retryCacheDir, sourceNodeDir)) {
          const hash = crypto.createHash('sha256')
            .update(`${entry.canonicalKey}:${now}:${entry.generation}:${crypto.randomBytes(4).toString('hex')}`)
            .digest('hex')
            .slice(0, 10);
          targetDir = path.join(retryCacheDir, `r${hash}`);
          await renameWithRetry(sourceNodeDir, targetDir);
          targetFilePath = path.join(targetDir, path.basename(sourceFilePath));
        }
        const evictions = storeRetryCacheEntry(this.stageRoot, {
          canonicalKey: entry.canonicalKey,
          nodeId: entry.nodeId,
          fileName: sourceFileName,
          nodeDir: targetDir,
          filePath: targetFilePath,
          actualFileSize: fileSize,
          expectedBytes: entry.expectedBytes || fileSize,
          meta: entry.meta,
          lastMode: entry.lastMode,
          lastPoolHealthy: entry.lastPoolHealthy || 0,
          retainedAt: now,
          expiresAt: now + this.retainFailedTtlMs
        }, {
          maxFiles: this.retainFailedMaxFiles,
          maxDiskBytes: this.retainFailedMaxDiskBytes
        });
        if (evictions.length > 0) {
          await Promise.allSettled(evictions);
        }
        spilled = true;
      }
    } catch {
      spilled = false;
    }

    if (!spilled) {
      await this._deleteEntryFiles(entry, { pruneEmptyParents: false });
    }
    if (entry.slotHeld) {
      const releasedBytes = entry.reservedBytes;
      entry.slotHeld = false;
      entry.reservedBytes = 0;
      if (!this._disposed) {
        this._releaseBudget(releasedBytes);
      }
    }
    if (this._plans.size === 0) {
      await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
    }
    return spilled;
  }

  _retainEntry(entry) {
    entry.state = 'retained';
    entry.retainedAt = Date.now();
    entry.retainedSeq = ++this._retainedSeq;
    entry.lastSpeedBps = 0;
    entry.lastDirectSlots = 0;
    entry.lastProxySlots = 0;
    entry.waitReason = null;
    this._removeFromRetainedOrder(entry.canonicalKey);
    this._retainedOrder.push(entry.canonicalKey);
    this._removeFromPlanOrder(entry.canonicalKey);
    this._enforceRetainedBounds(entry.canonicalKey);
    this._scheduleRetainedExpiryTimer();
    this._schedulePrefetch();
  }

  _reviveRetainedEntry(entry, meta = {}, hosters = []) {
    this._removeFromRetainedOrder(entry.canonicalKey);
    entry.state = 'ready';
    if (hosters.length > 0) {
      for (const h of hosters) {
        entry.failedHosters.delete(h);
      }
    } else {
      entry.failedHosters.clear();
    }
    entry.retainedAt = 0;
    entry.retainedSeq = 0;
    entry.waitReason = 'upload-slot';
    entry.lastPercent = 100;
    for (const h of hosters) {
      incrementHosterCount(entry.remainingHosters, h, 1);
    }
    if (hosters.length > 0) {
      entry._hadRegisteredHosters = true;
    }
    if (meta && typeof meta === 'object') {
      if (meta.fileName && !entry.fileName) {
        const existingMaxLen = Math.min(MAX_STAGED_FILENAME_LEN, Math.max(24, 240 - entry.nodeDir.length - 1 - 8));
        entry.fileName = sanitizeFileName(meta.fileName, 'mega-staged.bin', existingMaxLen);
      }
      if (Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0 && !entry.expectedBytes) {
        entry.expectedBytes = Number(meta.fileSize);
      }
      entry.meta = { ...entry.meta, ...meta };
    }
    this._ensureInPlanOrder(entry.canonicalKey);
    this._scheduleRetainedExpiryTimer();
    if (entry.remainingHosters.size > 0) {
      this._emitEntryState(entry);
    }
  }

  _evictRetainedForBudget(neededBytes, excludeKey = null, slotsNeeded = 1) {
    if (this._disposed) return false;
    let triggered = false;
    const targetSlots = Math.max(1, Math.floor(Number(slotsNeeded) || 1));
    const retryUsage = getRetryCacheUsage(this.stageRoot);
    const ownRetryBytes = excludeKey ? getRetryCacheEntryBytes(this.stageRoot, excludeKey) : 0;
    const otherRetryBytes = Math.max(0, retryUsage.totalBytes - ownRetryBytes);
    const effectiveNeeded = Math.max(Math.max(0, Number(neededBytes) || 0), ownRetryBytes);
    const projectedActiveBase = Math.max(0, this._activeFiles - this._evictingFiles);
    const projectedDiskBase = Math.max(0, this._reservedDiskBytes - this._evictingDiskBytes) + otherRetryBytes;

    if (otherRetryBytes > 0 && projectedDiskBase + effectiveNeeded > this.maxDiskBytes) {
      const excess = (projectedDiskBase + effectiveNeeded) - this.maxDiskBytes;
      const promises = evictRetryCacheToFreeBytes(this.stageRoot, excess, this._plans, excludeKey);
      if (promises.length > 0) {
        triggered = true;
        Promise.allSettled(promises).then(() => {
          if (!this._disposed) {
            this._pumpWaiters();
            this._pumpDownloadWaiters();
            this._schedulePrefetch();
          }
        });
      }
    }

    let projectedActive = projectedActiveBase;
    const retryAfter = getRetryCacheUsage(this.stageRoot);
    const ownRetryAfter = excludeKey ? getRetryCacheEntryBytes(this.stageRoot, excludeKey) : 0;
    const otherRetryAfter = Math.max(0, retryAfter.totalBytes - ownRetryAfter);
    let projectedDisk = Math.max(0, this._reservedDiskBytes - this._evictingDiskBytes) + otherRetryAfter;
    const toEvict = [];
    for (let i = 0; i < this._retainedOrder.length; i += 1) {
      const fitsSlot = projectedActive + targetSlots <= this.maxConcurrentFiles;
      const fitsDisk = (projectedActive === 0 && otherRetryAfter === 0)
        || (projectedDisk + effectiveNeeded <= this.maxDiskBytes);
      if (fitsSlot && fitsDisk) break;
      const key = this._retainedOrder[i];
      if (excludeKey && key === excludeKey) continue;
      const candidate = this._plans.get(key);
      if (!candidate || candidate.state !== 'retained') continue;
      toEvict.push(candidate);
      projectedActive = Math.max(0, projectedActive - 1);
      projectedDisk = Math.max(0, projectedDisk - Math.max(0, Number(candidate.reservedBytes || candidate.actualFileSize) || 0));
    }
    for (const candidate of toEvict) {
      triggered = true;
      void this._finalizeCleanup(candidate);
    }
    return triggered;
  }

  setDownloadFactory(fn) {
    this._downloadFactory = typeof fn === 'function' ? fn : null;
  }

  setPrewarmFactory(fn) {
    this._prewarmFactory = typeof fn === 'function' ? fn : null;
    if (this._prewarmFactory && !this._disposed) {
      this._schedulePrewarm();
    }
  }

  setEntryUpdateListener(fn) {
    this._onEntryUpdate = typeof fn === 'function' ? fn : null;
  }

  kickPrefetch() {
    const started = this._schedulePrefetch();
    this._schedulePrewarm();
    return started;
  }

  updateLimits(limits = {}) {
    if (this._disposed || !limits || typeof limits !== 'object') {
      return this.getStats();
    }
    if (limits.maxConcurrentFiles !== undefined) {
      const rawMaxFiles = Number(limits.maxConcurrentFiles);
      if (Number.isFinite(rawMaxFiles) && rawMaxFiles > 0) {
        this.maxConcurrentFiles = Math.min(MAX_CONCURRENT_FILES_CAP, Math.max(1, Math.round(rawMaxFiles)));
      }
    }
    if (limits.maxDiskBytes !== undefined) {
      const rawMaxDisk = Number(limits.maxDiskBytes);
      if (Number.isFinite(rawMaxDisk) && rawMaxDisk > 0) {
        this.maxDiskBytes = Math.min(MAX_DISK_BYTES_CAP, Math.max(1, Math.floor(rawMaxDisk)));
      }
    }
    const rawDownloadsInput = limits.maxActiveMegaDownloads !== undefined
      ? limits.maxActiveMegaDownloads
      : limits.maxActiveDownloads;
    if (rawDownloadsInput !== undefined) {
      const rawMaxDownloads = Number(rawDownloadsInput);
      if (Number.isFinite(rawMaxDownloads) && rawMaxDownloads > 0) {
        this.maxActiveMegaDownloads = Math.min(
          MAX_ACTIVE_MEGA_DOWNLOADS,
          Math.max(MIN_ACTIVE_MEGA_DOWNLOADS, Math.round(rawMaxDownloads))
        );
      }
    }
    this.retainFailedMaxFiles = this._explicitRetainMaxFiles
      ? Math.min(this.retainFailedMaxFiles, this.maxConcurrentFiles)
      : this._resolveRetainMaxFiles(undefined);
    this.retainFailedMaxDiskBytes = this._explicitRetainMaxDiskBytes
      ? Math.min(this.retainFailedMaxDiskBytes, this.maxDiskBytes)
      : this._resolveRetainMaxDiskBytes(undefined);
    if (!this._explicitPrewarmLookahead) {
      this.prewarmLookahead = this._resolvePrewarmLookahead(undefined);
    }
    if (!this._explicitPrewarmConcurrency) {
      this.prewarmConcurrency = this._resolvePrewarmConcurrency(undefined);
    }
    if (limits.prewarmUrlCount !== undefined) {
      const rawUrlCount = Number(limits.prewarmUrlCount);
      if (Number.isFinite(rawUrlCount) && rawUrlCount > 0) {
        this.prewarmUrlCount = Math.min(MAX_PREWARM_URL_COUNT, Math.max(1, Math.floor(rawUrlCount)));
      }
    }
    this._enforceRetainedBounds();
    if (this._activeFiles > this.maxConcurrentFiles || this._reservedDiskBytes + this._getRetryCacheBytes() > this.maxDiskBytes) {
      this._evictRetainedForBudget(0);
    }
    this._pumpWaiters();
    this._pumpDownloadWaiters();
    this._schedulePrefetch();
    this._promoteWaitingTailDrainers();
    this._schedulePrewarm();
    return this.getStats();
  }

  getStagedIfReady(canonicalKey) {
    if (this._disposed) return null;
    const key = String(canonicalKey || '').trim();
    if (!key) return null;
    const entry = this._plans.get(key);
    if (!entry || entry.state !== 'ready' || !entry.result || !entry.result.filePath) {
      return null;
    }
    return { ...entry.result };
  }

  acquireLease(canonicalKey, leaseId) {
    if (this._disposed || !leaseId) return null;
    const key = String(canonicalKey || '').trim();
    const entry = this._plans.get(key);
    if (!entry || entry.state === 'cleaned' || entry.state === 'failed') return null;
    entry.activeLeases.add(leaseId);
    return leaseId;
  }

  async releaseLease(canonicalKey, leaseId, options = {}) {
    if (!leaseId) return { released: false, deleted: false };
    const key = String(canonicalKey || '').trim();
    const entry = this._plans.get(key);
    if (!entry) return { released: false, deleted: false };
    if (options && options.preserveOnError === true && entry.state === 'ready') {
      entry.failedHosters.add(String(options.hoster || '*'));
    }
    const released = entry.activeLeases.delete(leaseId);
    if (
      entry.state === 'ready'
      && entry.remainingHosters.size === 0
      && entry.activeLeases.size === 0
    ) {
      if (options && options.forShutdown === true && entry.result && entry.result.filePath) {
        return { released, deleted: false, retained: true };
      }
      if (entry.failedHosters.size > 0) {
        if (this._canRetainEntry(entry)) {
          this._retainEntry(entry);
          return { released, deleted: false, retained: true };
        }
        if (this._canSpillToRetryCache(entry)) {
          const spilled = await this._spillEntryToRetryCache(entry);
          if (spilled) return { released, deleted: false, retained: true };
          return { released, deleted: true };
        }
      }
      const deleted = await this._finalizeCleanup(entry);
      return { released, deleted };
    }
    return { released, deleted: false };
  }

  async acquireReadyIfVerified(canonicalKey, options = {}) {
    if (this._disposed) return null;
    const key = String(canonicalKey || '').trim();
    if (!key) return null;
    const entry = this._plans.get(key);
    if (!entry || (entry.state !== 'ready' && entry.state !== 'retained') || !entry.result || !entry.result.filePath) {
      return null;
    }
    if (entry._fileVerifiedOnDisk || entry.state === 'retained') {
      let stillExists = false;
      try {
        const st = await fsp.stat(entry.result.filePath);
        stillExists = st.isFile() && (entry.actualFileSize <= 0 || st.size === entry.actualFileSize);
      } catch {}
      if (!stillExists) return null;
    }
    if (this._disposed || this._plans.get(key) !== entry || (entry.state !== 'ready' && entry.state !== 'retained') || !entry.result) {
      return null;
    }
    if (entry.state === 'retained') {
      this._reviveRetainedEntry(entry);
    }
    if (options.leaseId) {
      entry.activeLeases.add(options.leaseId);
    }
    return { ...entry.result };
  }

  _buildEntrySnapshot(entry, rawInfo = null) {
    const fileSize = entry.actualFileSize || entry.expectedBytes || 0;
    if (entry.state === 'planned' || entry.state === 'waiting-budget' || entry.state === 'waiting-download') {
      if (peekRetryCacheEntry(this.stageRoot, entry.canonicalKey, entry.meta)) {
        return {
          canonicalKey: entry.canonicalKey,
          state: entry.state,
          megaPhase: 'staged-ready',
          waitReason: 'upload-slot',
          stage: 'staged-ready',
          mode: entry.lastMode || 'direct',
          percent: 100,
          downloadedBytes: fileSize,
          bytesDownloaded: fileSize,
          totalBytes: fileSize,
          speedBps: 0,
          speedBytesPerSec: 0,
          directSlots: 0,
          proxySlots: 0,
          activeProxySlots: 0,
          activeProxies: 0,
          poolHealthy: entry.lastPoolHealthy || 0,
          proxyPoolReady: entry.lastPoolHealthy || 0,
          proxyAuthWarning: Boolean(entry.lastAuthWarning),
          fileSize
        };
      }
      const budgetBlocked = !entry.slotHeld && !this._canAcquireBudget(entry.expectedBytes, entry.canonicalKey);
      const waitReason = entry.state === 'waiting-budget'
        || (entry.state === 'waiting-download' && this._activeDownloads < this.maxActiveMegaDownloads && budgetBlocked)
        ? (this._activeFiles >= this.maxConcurrentFiles ? 'stage-slot' : 'disk-budget')
        : 'download-slot';
      return {
        canonicalKey: entry.canonicalKey,
        state: entry.state,
        megaPhase: 'queued',
        waitReason,
        stage: 'queued',
        mode: entry.lastMode || 'direct',
        percent: 0,
        downloadedBytes: 0,
        bytesDownloaded: 0,
        totalBytes: fileSize,
        speedBps: 0,
        speedBytesPerSec: 0,
        directSlots: 0,
        proxySlots: 0,
        activeProxySlots: 0,
        activeProxies: 0,
        poolHealthy: entry.lastPoolHealthy || 0,
        proxyPoolReady: entry.lastPoolHealthy || 0,
        proxyAuthWarning: Boolean(entry.lastAuthWarning),
        fileSize
      };
    }
    if (entry.state === 'downloading') {
      const base = rawInfo && typeof rawInfo === 'object' ? rawInfo : (entry.lastProgress || {});
      const loaded = Math.max(0, Number(base.bytesDownloaded ?? base.downloadedBytes) || 0);
      const total = Math.max(0, Number(base.totalBytes) || fileSize);
      const pct = Math.max(0, Math.min(100, Math.round(Number(entry.lastPercent) || 0)));
      const speedBps = Math.max(0, Math.round(Number(entry.lastSpeedBps) || 0));
      const hasTransfer = Boolean(entry.lastProgress && (loaded > 0 || pct > 0 || speedBps > 0));
      const mode = entry.lastMode || 'direct';
      return {
        canonicalKey: entry.canonicalKey,
        state: 'downloading',
        megaPhase: hasTransfer ? 'downloading' : 'starting',
        waitReason: null,
        stage: base.stage || mode,
        mode,
        percent: hasTransfer ? pct : 0,
        downloadedBytes: loaded,
        bytesDownloaded: loaded,
        totalBytes: total,
        speedBps,
        speedBytesPerSec: speedBps,
        directSlots: entry.lastDirectSlots,
        proxySlots: entry.lastProxySlots,
        activeProxySlots: entry.lastProxySlots,
        activeProxies: entry.lastActiveProxies,
        poolHealthy: entry.lastPoolHealthy,
        proxyPoolReady: entry.lastPoolHealthy,
        proxyAuthWarning: Boolean(entry.lastAuthWarning),
        fileSize: total || fileSize
      };
    }
    if (entry.state === 'ready') {
      return {
        canonicalKey: entry.canonicalKey,
        state: 'ready',
        megaPhase: 'staged-ready',
        waitReason: 'upload-slot',
        stage: 'staged-ready',
        mode: entry.lastMode || 'direct',
        percent: 100,
        downloadedBytes: fileSize,
        bytesDownloaded: fileSize,
        totalBytes: fileSize,
        speedBps: 0,
        speedBytesPerSec: 0,
        directSlots: 0,
        proxySlots: 0,
        activeProxySlots: 0,
        activeProxies: 0,
        poolHealthy: entry.lastPoolHealthy || 0,
        proxyPoolReady: entry.lastPoolHealthy || 0,
        proxyAuthWarning: Boolean(entry.lastAuthWarning),
        fileSize
      };
    }
    return {
      canonicalKey: entry.canonicalKey,
      state: entry.state,
      megaPhase: null,
      waitReason: null,
      stage: entry.state,
      mode: entry.lastMode || 'direct',
      percent: 0,
      downloadedBytes: 0,
      bytesDownloaded: 0,
      totalBytes: fileSize,
      speedBps: 0,
      speedBytesPerSec: 0,
      directSlots: 0,
      proxySlots: 0,
      activeProxySlots: 0,
      activeProxies: 0,
      poolHealthy: 0,
      proxyPoolReady: 0,
      proxyAuthWarning: Boolean(entry.lastAuthWarning),
      fileSize
    };
  }

  _emitEntryState(entry, rawInfo = null) {
    const snapshot = this._buildEntrySnapshot(entry, rawInfo);
    const payload = rawInfo && typeof rawInfo === 'object' ? { ...rawInfo, ...snapshot } : snapshot;
    for (const listener of entry.progressListeners) {
      try {
        listener(payload);
      } catch {}
    }
    if (this._onEntryUpdate) {
      try {
        this._onEntryUpdate(entry.canonicalKey, payload);
      } catch {}
    }
    return payload;
  }

  _removeFromPlanOrder(key) {
    const idx = this._planOrder.indexOf(key);
    if (idx !== -1) this._planOrder.splice(idx, 1);
  }

  _ensureInPlanOrder(key) {
    if (!this._planOrder.includes(key)) {
      this._planOrder.push(key);
    }
  }

  _getSuggestedDirectConcurrency() {
    const active = Math.max(1, this._activeDownloads);
    if (active <= 1) return 8;
    if (active === 2) return 6;
    return 4;
  }

  _wrapDownloadFactory(entry) {
    const factory = this._downloadFactory;
    if (!factory) return null;
    return (destPath, ctx) => factory(entry.meta, {
      filePath: destPath,
      destPath,
      canonicalKey: entry.canonicalKey,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
      meta: entry.meta,
      suggestedDirectConcurrency: ctx.suggestedDirectConcurrency,
      ...(Array.isArray(ctx.prefetchedGUrls) && ctx.prefetchedGUrls.length > 0 ? { prefetchedGUrls: ctx.prefetchedGUrls } : {})
    });
  }

  registerFilePlan(canonicalKey, meta = {}, hosterList = [], options = {}) {
    if (this._disposed) throw createAbortError('Stage coordinator disposed');
    const key = String(canonicalKey || '').trim();
    if (!key) throw new Error('MegaStageCoordinator: canonicalKey erforderlich');
    const hosters = Array.isArray(hosterList)
      ? hosterList.map(h => String(h || '').trim()).filter(Boolean)
      : [];
    const allowRetry = options && options.allowRetry;
    const autoPrefetch = !(options && options.autoPrefetch === false);

    if (this._failedKeys.has(key)) {
      if (allowRetry === true || (allowRetry !== false && hosters.length > 0)) {
        this._failedKeys.delete(key);
      } else {
        const nodeId = deriveNodeId(key, meta);
        const fileName = sanitizeFileName(meta?.fileName || `${nodeId}.bin`, `${nodeId}.bin`);
        const fileSize = Number.isFinite(Number(meta?.fileSize)) && Number(meta.fileSize) > 0
          ? Number(meta.fileSize)
          : 0;
        return {
          canonicalKey: key,
          nodeId,
          fileName,
          fileSize,
          remainingHosters: [],
          failed: true
        };
      }
    }

    const existing = this._plans.get(key);
    if (existing && existing.state === 'retained') {
      const metaSize = Number(meta && meta.fileSize);
      const sizeMismatch = Number.isFinite(metaSize) && metaSize > 0 && existing.actualFileSize > 0 && metaSize !== existing.actualFileSize;
      if (!sizeMismatch && existing.result && existing.result.filePath) {
        this._reviveRetainedEntry(existing, meta, hosters);
        return this._planSnapshot(existing);
      }
      void this._finalizeCleanup(existing, { force: true });
    } else if (existing && existing.state !== 'cleaned' && existing.state !== 'failed') {
      for (const h of hosters) {
        incrementHosterCount(existing.remainingHosters, h, 1);
      }
      if (hosters.length > 0) {
        existing._hadRegisteredHosters = true;
      }
      if (meta && typeof meta === 'object') {
        if (meta.fileName && !existing.fileName) {
          const existingMaxLen = Math.min(MAX_STAGED_FILENAME_LEN, Math.max(24, 240 - existing.nodeDir.length - 1 - 8));
          existing.fileName = sanitizeFileName(meta.fileName, 'mega-staged.bin', existingMaxLen);
        }
        if (Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0 && !existing.expectedBytes) {
          existing.expectedBytes = Number(meta.fileSize);
        }
        existing.meta = { ...existing.meta, ...meta };
      }
      if (autoPrefetch && this._downloadFactory && existing.state === 'planned' && existing.remainingHosters.size > 0) {
        this._schedulePrefetch();
      }
      return this._planSnapshot(existing);
    }

    const cachedRetry = peekRetryCacheEntry(this.stageRoot, key, meta);
    if (
      cachedRetry
      && this._activeFiles < this.maxConcurrentFiles
      && (this._activeFiles === 0 || this._reservedDiskBytes + cachedRetry.actualFileSize <= this.maxDiskBytes)
    ) {
      const claimed = claimRetryCacheEntry(this.stageRoot, key, meta);
      if (claimed) {
        this._entrySeq += 1;
        this._generationSeq += 1;
        const remainingHosters = new HosterRefCountMap();
        const recoveredHosters = this._pendingRecoveryHosters.get(key);
        if (recoveredHosters) {
          this._pendingRecoveryHosters.delete(key);
          for (const [h, count] of recoveredHosters.entries()) {
            incrementHosterCount(remainingHosters, h, count);
          }
        }
        for (const h of hosters) {
          incrementHosterCount(remainingHosters, h, 1);
        }
        const expectedBytes = Number.isFinite(Number(meta?.fileSize)) && Number(meta.fileSize) > 0
          ? Number(meta.fileSize)
          : claimed.actualFileSize;
        const entry = {
          canonicalKey: key,
          generation: this._generationSeq,
          nodeId: claimed.nodeId || deriveNodeId(key, meta),
          fileName: claimed.fileName,
          expectedBytes,
          reservedBytes: claimed.actualFileSize,
          actualFileSize: claimed.actualFileSize,
          nodeDir: claimed.nodeDir,
          filePath: claimed.filePath,
          meta: { ...(claimed.meta || {}), ...(meta || {}) },
          remainingHosters,
          activeLeases: new Set(),
          verifyPromise: null,
          _hadRegisteredHosters: remainingHosters.size > 0,
          _fileVerifiedOnDisk: true,
          failedHosters: new Set(),
          retainedAt: 0,
          retainedSeq: 0,
          wasPrefetched: false,
          _tailSlotReleased: false,
          _tailDraining: false,
          _tryReleaseTailSlot: null,
          _prewarmRetryAfter: 0,
          state: 'ready',
          slotHeld: true,
          downloadPromise: null,
          downloadAbortController: null,
          activeCallers: 0,
          progressListeners: new Set(),
          lastProgress: null,
          lastSpeedBps: 0,
          lastMode: claimed.lastMode || null,
          lastDirectSlots: 0,
          lastProxySlots: 0,
          lastActiveProxies: 0,
          lastPoolHealthy: claimed.lastPoolHealthy || 0,
          lastAuthWarning: false,
          lastPercent: 100,
          waitReason: 'upload-slot',
          result: {
            filePath: claimed.filePath,
            fileSize: claimed.actualFileSize,
            fileName: claimed.fileName
          }
        };
        this._activeFiles += 1;
        this._reservedDiskBytes += claimed.actualFileSize;
        this._plans.set(key, entry);
        this._ensureInPlanOrder(key);
        if (entry.remainingHosters.size > 0) {
          this._emitEntryState(entry);
        }
        return this._planSnapshot(entry);
      }
    }

    const nodeId = deriveNodeId(key, meta);
    const expectedBytes = Number.isFinite(Number(meta?.fileSize)) && Number(meta.fileSize) > 0
      ? Number(meta.fileSize)
      : 0;
    this._entrySeq += 1;
    this._generationSeq += 1;
    let nodeDirSegment = `${nodeId}-${this._entrySeq}`;
    let nodeDir = path.join(this.batchDir, nodeDirSegment);
    if (nodeDir.length > 200) {
      const compactNodeHash = crypto.createHash('sha256').update(`${key}:${this._entrySeq}`).digest('hex').slice(0, 8);
      nodeDirSegment = `n${compactNodeHash}`;
      nodeDir = path.join(this.batchDir, nodeDirSegment);
      if (nodeDir.length > 200) {
        const compactBatchHash = crypto.createHash('sha256').update(this.batchId).digest('hex').slice(0, 8);
        const compactBatchDir = path.join(this.stageRoot, `b${compactBatchHash}`);
        if (compactBatchDir.length < this.batchDir.length) {
          this.batchId = `b${compactBatchHash}`;
          this.batchDir = compactBatchDir;
          nodeDir = path.join(this.batchDir, nodeDirSegment);
        }
      }
    }
    const maxFileNameLen = Math.min(MAX_STAGED_FILENAME_LEN, Math.max(24, 240 - nodeDir.length - 1 - 8));
    const fileName = sanitizeFileName(meta?.fileName || `${nodeId}.bin`, `${nodeId}.bin`, maxFileNameLen);
    const filePath = path.join(nodeDir, fileName);

    const remainingHosters = new HosterRefCountMap();
    const recoveredHosters = this._pendingRecoveryHosters.get(key);
    if (recoveredHosters) {
      this._pendingRecoveryHosters.delete(key);
      for (const [h, count] of recoveredHosters.entries()) {
        incrementHosterCount(remainingHosters, h, count);
      }
    }
    for (const h of hosters) {
      incrementHosterCount(remainingHosters, h, 1);
    }

    const entry = {
      canonicalKey: key,
      generation: this._generationSeq,
      nodeId,
      fileName,
      expectedBytes,
      reservedBytes: 0,
      actualFileSize: expectedBytes,
      nodeDir,
      filePath,
      meta: { ...(meta || {}) },
      remainingHosters,
      activeLeases: new Set(),
      verifyPromise: null,
      _hadRegisteredHosters: remainingHosters.size > 0,
      _fileVerifiedOnDisk: false,
      failedHosters: new Set(),
      retainedAt: 0,
      retainedSeq: 0,
      wasPrefetched: false,
      prefetchBypasses: 0,
      _tailSlotReleased: false,
      _tailDraining: false,
      _tryReleaseTailSlot: null,
      _prewarmRetryAfter: 0,
      state: 'planned',
      slotHeld: false,
      downloadPromise: null,
      downloadAbortController: null,
      activeCallers: 0,
      progressListeners: new Set(),
      lastProgress: null,
      lastSpeedBps: 0,
      lastMode: null,
      lastDirectSlots: 0,
      lastProxySlots: 0,
      lastActiveProxies: 0,
      lastPoolHealthy: 0,
      lastAuthWarning: false,
      lastPercent: 0,
      waitReason: 'download-slot',
      result: null
    };
    this._plans.set(key, entry);
    this._ensureInPlanOrder(key);
    if (entry.remainingHosters.size > 0) {
      this._emitEntryState(entry);
    }
    if (autoPrefetch && this._downloadFactory && entry.remainingHosters.size > 0) {
      this._schedulePrefetch();
    }
    return this._planSnapshot(entry);
  }

  _planSnapshot(entry) {
    return {
      canonicalKey: entry.canonicalKey,
      nodeId: entry.nodeId,
      fileName: entry.fileName,
      fileSize: entry.actualFileSize || entry.expectedBytes,
      remainingHosters: [...entry.remainingHosters.keys()]
    };
  }

  _getStagedCountByHoster() {
    const counts = new Map();
    for (const entry of this._plans.values()) {
      if (entry.state !== 'ready' && entry.state !== 'downloading') continue;
      for (const hoster of entry.remainingHosters.keys()) {
        counts.set(hoster, (counts.get(hoster) || 0) + 1);
      }
    }
    return counts;
  }

  _incrementStagedCountForEntry(stagedByHoster, entry) {
    if (!entry || !entry.remainingHosters) return;
    for (const hoster of entry.remainingHosters.keys()) {
      stagedByHoster.set(hoster, (stagedByHoster.get(hoster) || 0) + 1);
    }
  }

  _getEntryHosterFairnessScore(entry, stagedByHoster) {
    if (!entry || !entry.remainingHosters || entry.remainingHosters.size === 0) {
      return Number.MAX_SAFE_INTEGER;
    }
    let minStaged = Infinity;
    for (const hoster of entry.remainingHosters.keys()) {
      const count = stagedByHoster.get(hoster) || 0;
      if (count < minStaged) {
        minStaged = count;
        if (minStaged === 0) break;
      }
    }
    return minStaged;
  }

  _pickFairIndex(indices, list, stagedByHoster, entryGetter) {
    let bestIdx = -1;
    let bestScore = Infinity;
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i];
      const entry = entryGetter(list[idx]);
      const score = this._getEntryHosterFairnessScore(entry, stagedByHoster);
      if (score < bestScore) {
        bestScore = score;
        bestIdx = idx;
        if (bestScore === 0) break;
      }
    }
    return bestIdx;
  }

  _canAcquireBudget(neededBytes, entryKey = null) {
    if (this._activeFiles >= this.maxConcurrentFiles) return false;
    const retryBytes = this._getRetryCacheBytes();
    const ownRetryBytes = entryKey ? getRetryCacheEntryBytes(this.stageRoot, entryKey) : 0;
    const effectiveRetryBytes = Math.max(0, retryBytes - ownRetryBytes);
    const effectiveNeeded = Math.max(Math.max(0, Number(neededBytes) || 0), ownRetryBytes);
    if (this._activeFiles === 0 && effectiveRetryBytes === 0) return true;
    return this._reservedDiskBytes + effectiveRetryBytes + effectiveNeeded <= this.maxDiskBytes;
  }

  _grantBudgetWaiterAt(index) {
    const [waiter] = this._budgetWaiters.splice(index, 1);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    this._activeFiles += 1;
    this._reservedDiskBytes += waiter.neededBytes;
    waiter.resolve();
    return waiter;
  }

  _acquireBudget(neededBytes, signal, entry = null) {
    if (this._disposed) return Promise.reject(createAbortError('Stage coordinator disposed'));
    if (signal && signal.aborted) return Promise.reject(createAbortError());

    const entryKey = entry ? entry.canonicalKey : null;
    if (this._budgetWaiters.length === 0 && this._canAcquireBudget(neededBytes, entryKey)) {
      this._activeFiles += 1;
      this._reservedDiskBytes += neededBytes;
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        neededBytes,
        resolve,
        reject,
        signal,
        onAbort: null,
        skippedCount: 0,
        entry
      };

      if (signal) {
        waiter.onAbort = () => {
          const idx = this._budgetWaiters.indexOf(waiter);
          if (idx !== -1) {
            this._budgetWaiters.splice(idx, 1);
            this._pumpWaiters();
            this._pumpDownloadWaiters();
          }
          reject(createAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this._budgetWaiters.push(waiter);
      this._pumpWaiters();
    });
  }

  _releaseBudget(reservedBytes) {
    this._activeFiles = Math.max(0, this._activeFiles - 1);
    this._reservedDiskBytes = Math.max(0, this._reservedDiskBytes - Math.max(0, reservedBytes));
    this._pumpWaiters();
    this._pumpDownloadWaiters();
    this._schedulePrefetch();
    this._promoteWaitingTailDrainers();
  }

  _pumpWaiters() {
    if (this._budgetWaiters.length === 0 || this._disposed) return;
    const stagedByHoster = this._getStagedCountByHoster();
    while (this._budgetWaiters.length > 0 && !this._disposed) {
      const head = this._budgetWaiters[0];
      const headKey = head.entry ? head.entry.canonicalKey : null;
      if (this._activeFiles >= this.maxConcurrentFiles) {
        this._evictRetainedForBudget(head.neededBytes, headKey);
        break;
      }
      if (this._canAcquireBudget(head.neededBytes, headKey)) {
        const eligible = [];
        for (let i = 0; i < this._budgetWaiters.length; i += 1) {
          const w = this._budgetWaiters[i];
          const wKey = w.entry ? w.entry.canonicalKey : null;
          if (this._canAcquireBudget(w.neededBytes, wKey)) {
            eligible.push(i);
          }
        }
        const pickIdx = this._pickFairIndex(eligible, this._budgetWaiters, stagedByHoster, w => w.entry);
        const granted = this._grantBudgetWaiterAt(pickIdx === -1 ? 0 : pickIdx);
        this._incrementStagedCountForEntry(stagedByHoster, granted.entry);
        continue;
      }
      if (this._evictRetainedForBudget(head.neededBytes, headKey)) {
        break;
      }
      if (head.skippedCount >= MAX_DISK_HOL_SKIPS) break;
      const fitting = [];
      for (let i = 1; i < this._budgetWaiters.length; i += 1) {
        const waiterKey = this._budgetWaiters[i].entry ? this._budgetWaiters[i].entry.canonicalKey : null;
        if (this._canAcquireBudget(this._budgetWaiters[i].neededBytes, waiterKey)) {
          fitting.push(i);
        }
      }
      if (fitting.length === 0) break;
      const pickIdx = this._pickFairIndex(fitting, this._budgetWaiters, stagedByHoster, w => w.entry);
      head.skippedCount += 1;
      const granted = this._grantBudgetWaiterAt(pickIdx === -1 ? fitting[0] : pickIdx);
      this._incrementStagedCountForEntry(stagedByHoster, granted.entry);
    }
  }

  _grantDownloadWaiterAt(index) {
    const [waiter] = this._downloadWaiters.splice(index, 1);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    if (waiter.requireBudget) {
      this._activeFiles += 1;
      this._reservedDiskBytes += waiter.neededBytes;
      if (waiter.entry) {
        waiter.entry.slotHeld = true;
        waiter.entry.reservedBytes = waiter.neededBytes;
        waiter.entry.state = 'downloading';
        waiter.entry.waitReason = null;
      }
    }
    this._activeDownloads += 1;
    if (typeof waiter.onGranted === 'function') {
      waiter.onGranted();
    }
    waiter.resolve();
    return waiter;
  }

  _tryAcquireDownloadAdmissionNow(entry, neededBytes) {
    if (this._disposed) return false;
    if (this._activeDownloads >= this.maxActiveMegaDownloads) return false;
    if (this._downloadWaiters.length > 0 || this._budgetWaiters.length > 0) return false;
    const entryKey = entry ? entry.canonicalKey : null;
    if (!this._canAcquireBudget(neededBytes, entryKey)) return false;
    this._activeFiles += 1;
    this._reservedDiskBytes += neededBytes;
    this._activeDownloads += 1;
    if (entry) {
      entry.slotHeld = true;
      entry.reservedBytes = neededBytes;
      entry.state = 'downloading';
      entry.waitReason = null;
    }
    return true;
  }

  _waitForDownloadAdmission(entry, neededBytes, signal, onGranted = null) {
    if (this._disposed) return Promise.reject(createAbortError('Stage coordinator disposed'));
    if (signal && signal.aborted) return Promise.reject(createAbortError());

    return new Promise((resolve, reject) => {
      const waiter = {
        entry,
        neededBytes,
        requireBudget: true,
        skippedCount: 0,
        signal,
        resolve,
        reject,
        onGranted,
        onAbort: null
      };

      if (signal) {
        waiter.onAbort = () => {
          const idx = this._downloadWaiters.indexOf(waiter);
          if (idx !== -1) {
            this._downloadWaiters.splice(idx, 1);
            this._pumpDownloadWaiters();
            if (!this._disposed) {
              this._schedulePrefetch();
            }
          }
          reject(createAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this._downloadWaiters.push(waiter);
      this._pumpDownloadWaiters();
      this._schedulePrewarm();
    });
  }

  _acquireDownloadSlot(entry, signal) {
    if (this._disposed) return Promise.reject(createAbortError('Stage coordinator disposed'));
    if (signal && signal.aborted) return Promise.reject(createAbortError());

    const hasDemandWaiter = this._downloadWaiters.some(w => w.entry && w.entry.activeCallers > 0);
    const isDemand = Boolean(entry && entry.activeCallers > 0);
    if (this._activeDownloads < this.maxActiveMegaDownloads && (this._downloadWaiters.length === 0 || (isDemand && !hasDemandWaiter))) {
      this._activeDownloads += 1;
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        entry,
        neededBytes: 0,
        requireBudget: false,
        skippedCount: 0,
        signal,
        resolve,
        reject,
        onGranted: null,
        onAbort: null
      };

      if (signal) {
        waiter.onAbort = () => {
          const idx = this._downloadWaiters.indexOf(waiter);
          if (idx !== -1) {
            this._downloadWaiters.splice(idx, 1);
            this._pumpDownloadWaiters();
          }
          reject(createAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this._downloadWaiters.push(waiter);
      this._pumpDownloadWaiters();
      this._schedulePrewarm();
    });
  }

  _isDownloadWaiterAdmissible(waiter) {
    if (!waiter.requireBudget) return true;
    const key = waiter.entry ? waiter.entry.canonicalKey : null;
    return this._canAcquireBudget(waiter.neededBytes, key);
  }

  _pumpDownloadWaiters() {
    if (this._downloadWaiters.length === 0 || this._disposed) return;
    const stagedByHoster = this._getStagedCountByHoster();
    while (this._activeDownloads < this.maxActiveMegaDownloads && this._downloadWaiters.length > 0 && !this._disposed) {
      let cleanedRemoved = false;
      for (let i = this._downloadWaiters.length - 1; i >= 0; i -= 1) {
        const w = this._downloadWaiters[i];
        if (w.entry && (w.entry.state === 'cleaned' || w.entry.state === 'failed')) {
          this._downloadWaiters.splice(i, 1);
          if (w.signal && w.onAbort) {
            w.signal.removeEventListener('abort', w.onAbort);
          }
          w.reject(createAbortError('Stage entry cleaned up'));
          cleanedRemoved = true;
        }
      }
      if (cleanedRemoved && this._downloadWaiters.length === 0) break;

      const retryIndex = this._downloadWaiters.findIndex(waiter => !waiter.requireBudget && waiter.entry?.slotHeld);
      if (retryIndex !== -1) {
        const granted = this._grantDownloadWaiterAt(retryIndex);
        this._incrementStagedCountForEntry(stagedByHoster, granted.entry);
        continue;
      }

      const demandIndices = [];
      const allIndices = [];
      for (let i = 0; i < this._downloadWaiters.length; i += 1) {
        allIndices.push(i);
        const w = this._downloadWaiters[i];
        if (w.entry && w.entry.activeCallers > 0) {
          demandIndices.push(i);
        }
      }

      const groupIndices = demandIndices.length > 0 ? demandIndices : allIndices;
      const headIdx = groupIndices[0];
      const head = this._downloadWaiters[headIdx];
      const headKey = head.entry ? head.entry.canonicalKey : null;

      if (this._isDownloadWaiterAdmissible(head)) {
        const admissible = [];
        for (let i = 0; i < groupIndices.length; i += 1) {
          const idx = groupIndices[i];
          if (this._isDownloadWaiterAdmissible(this._downloadWaiters[idx])) {
            admissible.push(idx);
          }
        }
        const pickIdx = this._pickFairIndex(admissible, this._downloadWaiters, stagedByHoster, w => w.entry);
        const granted = this._grantDownloadWaiterAt(pickIdx === -1 ? headIdx : pickIdx);
        this._incrementStagedCountForEntry(stagedByHoster, granted.entry);
        continue;
      }

      if (head.entry && head.entry.state === 'waiting-download') {
        head.entry.state = 'waiting-budget';
        head.entry.waitReason = this._activeFiles >= this.maxConcurrentFiles ? 'stage-slot' : 'disk-budget';
        this._emitEntryState(head.entry);
      }

      if (this._activeFiles >= this.maxConcurrentFiles) {
        const freeSlots = Math.max(1, this.maxActiveMegaDownloads - this._activeDownloads);
        const slotsWanted = Math.min(freeSlots, groupIndices.length);
        this._evictRetainedForBudget(head.neededBytes, headKey, slotsWanted);
        break;
      }

      if (this._evictRetainedForBudget(head.neededBytes, headKey, 1)) {
        break;
      }

      if (head.skippedCount >= MAX_DISK_HOL_SKIPS) break;

      const fitting = [];
      for (let i = 1; i < groupIndices.length; i += 1) {
        const idx = groupIndices[i];
        if (this._isDownloadWaiterAdmissible(this._downloadWaiters[idx])) {
          fitting.push(idx);
        }
      }
      if (fitting.length === 0 && demandIndices.length > 0 && allIndices.length > demandIndices.length) {
        const demandSet = new Set(demandIndices);
        for (let i = 0; i < allIndices.length; i += 1) {
          const idx = allIndices[i];
          if (!demandSet.has(idx) && this._isDownloadWaiterAdmissible(this._downloadWaiters[idx])) {
            fitting.push(idx);
          }
        }
      }
      if (fitting.length === 0) break;
      const pickIdx = this._pickFairIndex(fitting, this._downloadWaiters, stagedByHoster, w => w.entry);
      head.skippedCount += 1;
      const granted = this._grantDownloadWaiterAt(pickIdx === -1 ? fitting[0] : pickIdx);
      this._incrementStagedCountForEntry(stagedByHoster, granted.entry);
    }
    this._schedulePrewarm();
  }

  _releaseDownloadSlot() {
    this._activeDownloads = Math.max(0, this._activeDownloads - 1);
    this._pumpDownloadWaiters();
    this._schedulePrefetch();
    this._schedulePrewarm();
  }

  _countInFlightDownloads() {
    let count = 0;
    for (const entry of this._plans.values()) {
      if (entry.state === 'downloading' && !entry._tailSlotReleased) {
        count += 1;
      }
    }
    return Math.max(count, this._activeDownloads);
  }

  _hasBlockingDemandWaiter() {
    for (let i = 0; i < this._downloadWaiters.length; i += 1) {
      const w = this._downloadWaiters[i];
      if (!w || !w.entry || w.entry.activeCallers <= 0) continue;
      if (this._isDownloadWaiterAdmissible(w)) return true;
      if (this._activeFiles >= this.maxConcurrentFiles) return true;
      if (w.skippedCount >= MAX_DISK_HOL_SKIPS) return true;
    }
    return false;
  }

  _canReleaseTailSlotEarly() {
    const maxOverlap = this._getMaxTailOverlap();
    if (maxOverlap <= 0 || this._tailOverlapCount >= maxOverlap) return false;
    if (this._activeFiles >= this.maxConcurrentFiles) return false;
    for (let i = 0; i < this._downloadWaiters.length; i += 1) {
      if (this._isDownloadWaiterAdmissible(this._downloadWaiters[i])) return true;
    }
    if (!this._downloadFactory || this._budgetWaiters.length > 0 || this._hasBlockingDemandWaiter()) return false;
    for (let i = 0; i < this._planOrder.length; i += 1) {
      const key = this._planOrder[i];
      const plan = this._plans.get(key);
      if (!plan || plan.state !== 'planned' || plan.downloadPromise || plan.remainingHosters.size === 0) continue;
      if (peekRetryCacheEntry(this.stageRoot, key, plan.meta)) continue;
      if (this._canAcquireBudget(plan.expectedBytes, key)) return true;
    }
    return false;
  }

  _promoteWaitingTailDrainers() {
    if (this._disposed) return 0;
    const maxOverlap = this._getMaxTailOverlap();
    if (maxOverlap <= 0 || this._tailOverlapCount >= maxOverlap) return 0;
    let promoted = 0;
    for (const entry of this._plans.values()) {
      if (this._tailOverlapCount >= maxOverlap) break;
      if (entry.state !== 'downloading' || !entry._tailDraining || entry._tailSlotReleased) continue;
      if (typeof entry._tryReleaseTailSlot === 'function' && entry._tryReleaseTailSlot()) {
        promoted += 1;
      }
    }
    return promoted;
  }

  _schedulePrefetch() {
    if (this._disposed || !this._downloadFactory) return 0;
    if (this._budgetWaiters.length > 0) return 0;
    if (this._hasBlockingDemandWaiter()) return 0;

    let started = 0;
    let inFlight = this._countInFlightDownloads();
    const stagedByHoster = this._getStagedCountByHoster();
    const maxIterations = this._planOrder.length;

    for (let iter = 0; iter < maxIterations && !this._disposed; iter += 1) {
      if (this._hasBlockingDemandWaiter()) break;
      const cachedCandidates = [];
      const downloadCandidates = [];
      let firstDiskBlocked = null;
      let hitActiveCap = false;
      let triggeredEviction = false;
      let plannedWaitingCount = 0;

      for (let i = 0; i < this._planOrder.length; i += 1) {
        const key = this._planOrder[i];
        const entry = this._plans.get(key);
        if (!entry || entry.state !== 'planned' || entry.downloadPromise) continue;
        if (entry.remainingHosters.size === 0) continue;
        plannedWaitingCount += 1;

        const cachedHit = peekRetryCacheEntry(this.stageRoot, key, entry.meta);
        if (cachedHit) {
          if (this._activeFiles >= this.maxConcurrentFiles) {
            this._evictRetainedForBudget(cachedHit.actualFileSize, entry.canonicalKey, 1);
            hitActiveCap = true;
            break;
          }
          if (!this._canAcquireBudget(cachedHit.actualFileSize, entry.canonicalKey)) {
            if (this._evictRetainedForBudget(cachedHit.actualFileSize, entry.canonicalKey, 1)) {
              triggeredEviction = true;
              break;
            }
            continue;
          }
          cachedCandidates.push({ entry, cachedHit });
          continue;
        }

        if (inFlight >= this.maxActiveMegaDownloads) continue;
        if (this._activeFiles >= this.maxConcurrentFiles) {
          let remainingPlanned = plannedWaitingCount;
          const freeSlots = Math.max(1, this.maxActiveMegaDownloads - inFlight);
          for (let j = i + 1; j < this._planOrder.length && remainingPlanned < freeSlots; j += 1) {
            const nextEntry = this._plans.get(this._planOrder[j]);
            if (nextEntry && nextEntry.state === 'planned' && !nextEntry.downloadPromise && nextEntry.remainingHosters.size > 0) {
              remainingPlanned += 1;
            }
          }
          this._evictRetainedForBudget(entry.expectedBytes, entry.canonicalKey, Math.min(freeSlots, remainingPlanned));
          hitActiveCap = true;
          break;
        }
        if (!this._canAcquireBudget(entry.expectedBytes, entry.canonicalKey)) {
          if (this._evictRetainedForBudget(entry.expectedBytes, entry.canonicalKey, 1)) {
            triggeredEviction = true;
            break;
          }
          if (!firstDiskBlocked) firstDiskBlocked = entry;
          if (entry.prefetchBypasses >= MAX_DISK_HOL_SKIPS) break;
          continue;
        }
        downloadCandidates.push({ entry, cachedHit: null, bypassed: firstDiskBlocked });
      }

      if (hitActiveCap || triggeredEviction) break;

      const pool = cachedCandidates.length > 0 ? cachedCandidates : downloadCandidates;
      if (pool.length === 0) break;

      const indices = pool.map((_, idx) => idx);
      const pickIdx = this._pickFairIndex(indices, pool, stagedByHoster, item => item.entry);
      const chosen = pool[pickIdx === -1 ? 0 : pickIdx];
      const entry = chosen.entry;
      const isCached = Boolean(chosen.cachedHit);
      const downloadFn = this._wrapDownloadFactory(entry);
      if (!downloadFn && !isCached) break;

      if (chosen.bypassed) chosen.bypassed.prefetchBypasses += 1;
      entry.wasPrefetched = !isCached;
      entry.downloadPromise = this._startDownload(entry, downloadFn);
      entry.downloadPromise.catch(() => {});
      this._incrementStagedCountForEntry(stagedByHoster, entry);
      started += 1;
      inFlight = this._countInFlightDownloads();
      if (!isCached && entry.state !== 'downloading' && entry.state !== 'ready') {
        break;
      }
    }

    this._schedulePrewarm();
    return started;
  }

  async _deleteEntryFiles(entry, options = {}) {
    const fileInsideNodeDir = Boolean(entry.nodeDir && entry.filePath && isStrictSubpath(entry.nodeDir, entry.filePath));
    if (fileInsideNodeDir) {
      await safeRemovePath(entry.nodeDir, this.stageRoot);
    } else {
      await safeRemovePath(entry.filePath, this.stageRoot);
      await safeRemovePath(`${entry.filePath}.part`, this.stageRoot);
      await safeRemovePath(`${entry.filePath}.rd.part`, this.stageRoot);
      await safeRemovePath(entry.nodeDir, this.stageRoot);
    }
    if (options.pruneEmptyParents !== false) {
      const parentDir = path.dirname(entry.nodeDir);
      if (parentDir && parentDir !== this.batchDir) {
        await tryRemoveEmptyDir(parentDir, this.stageRoot);
      }
      await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
    }
  }

  async _startDownload(entry, downloadFn) {
    const neededBytes = entry.expectedBytes;
    const internalController = new AbortController();
    entry.downloadAbortController = internalController;
    entry._tailSlotReleased = false;
    entry._tailDraining = false;
    entry._tryReleaseTailSlot = null;
    let downloadSlotHeld = false;
    let tailOverlapHeld = false;

    try {
      const hasRetryCacheHit = Boolean(peekRetryCacheEntry(this.stageRoot, entry.canonicalKey, entry.meta));
      if (hasRetryCacheHit) {
        entry.state = 'waiting-budget';
        entry.waitReason = this._activeFiles >= this.maxConcurrentFiles ? 'stage-slot' : 'disk-budget';
        this._emitEntryState(entry);

        await this._acquireBudget(neededBytes, internalController.signal, entry);
        entry.slotHeld = true;
        entry.reservedBytes = neededBytes;
        if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
          const releasedBytes = entry.reservedBytes;
          entry.slotHeld = false;
          entry.reservedBytes = 0;
          if (!this._disposed) {
            this._releaseBudget(releasedBytes);
          }
          throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
        }

        const claimedRetry = claimRetryCacheEntry(this.stageRoot, entry.canonicalKey, entry.meta);
        if (claimedRetry) {
          let verifiedSize = 0;
          let existsOnDisk = false;
          try {
            const st = await fsp.stat(claimedRetry.filePath);
            if (st.isFile() && (claimedRetry.actualFileSize <= 0 || st.size === claimedRetry.actualFileSize)) {
              verifiedSize = Math.max(0, Number(st.size) || 0);
              existsOnDisk = true;
            }
          } catch {}
          if (existsOnDisk && !this._disposed && !internalController.signal.aborted && entry.state !== 'cleaned') {
            const previousReserved = entry.reservedBytes;
            this._reservedDiskBytes = Math.max(0, this._reservedDiskBytes - previousReserved + verifiedSize);
            entry.reservedBytes = verifiedSize;
            entry.nodeDir = claimedRetry.nodeDir;
            entry.filePath = claimedRetry.filePath;
            entry.fileName = claimedRetry.fileName;
            entry.actualFileSize = verifiedSize;
            entry._fileVerifiedOnDisk = true;
            entry.result = {
              filePath: claimedRetry.filePath,
              fileSize: verifiedSize,
              fileName: claimedRetry.fileName
            };
            entry.state = 'ready';
            entry.lastSpeedBps = 0;
            entry.lastDirectSlots = 0;
            entry.lastProxySlots = 0;
            entry.lastPercent = 100;
            entry.waitReason = 'upload-slot';
            entry.downloadAbortController = null;
            if (verifiedSize < previousReserved) {
              this._pumpWaiters();
              this._pumpDownloadWaiters();
            }
            this._emitEntryState(entry);
            if (entry.remainingHosters.size === 0 && entry.activeLeases.size === 0 && entry._hadRegisteredHosters) {
              await this._finalizeCleanup(entry);
              throw createAbortError('Stage entry released before download completed');
            }
            return { ...entry.result };
          }
          await safeRemovePath(claimedRetry.nodeDir, this.stageRoot);
          await tryRemoveEmptyDir(path.join(this.stageRoot, RETRY_CACHE_DIR_NAME), this.stageRoot);
        }

        if (entry.slotHeld) {
          const releasedBytes = entry.reservedBytes;
          entry.slotHeld = false;
          entry.reservedBytes = 0;
          if (!this._disposed) {
            this._releaseBudget(releasedBytes);
          }
        }
      }

      if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
        throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
      }

      const canFitBudgetNow = this._canAcquireBudget(neededBytes, entry.canonicalKey);
      if (!canFitBudgetNow) {
        entry.state = 'waiting-budget';
        entry.waitReason = this._activeFiles >= this.maxConcurrentFiles ? 'stage-slot' : 'disk-budget';
      } else {
        entry.state = 'waiting-download';
        entry.waitReason = 'download-slot';
      }
      this._emitEntryState(entry);

      try {
        if (this._tryAcquireDownloadAdmissionNow(entry, neededBytes)) {
          downloadSlotHeld = true;
        } else {
          await this._waitForDownloadAdmission(entry, neededBytes, internalController.signal, () => {
            downloadSlotHeld = true;
          });
          downloadSlotHeld = true;
        }

        if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
          throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
        }

        entry.state = 'downloading';
        entry.waitReason = null;
        this._emitEntryState(entry);

        let initialPrefetchedGUrls = this._getFreshPrewarmedUrls(entry.canonicalKey, true);
        this._schedulePrewarm();
        if (!initialPrefetchedGUrls && this._prewarmInFlight.has(entry.canonicalKey)) {
          const [, awaitedUrls] = await Promise.all([
            fsp.mkdir(entry.nodeDir, { recursive: true }),
            this._awaitInFlightPrewarm(entry.canonicalKey, internalController.signal)
          ]);
          initialPrefetchedGUrls = awaitedUrls;
        } else {
          await fsp.mkdir(entry.nodeDir, { recursive: true });
        }

        if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
          throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
        }

        const tryReleaseTailSlot = () => {
          if (
            downloadSlotHeld
            && !tailOverlapHeld
            && !this._disposed
            && !internalController.signal.aborted
            && entry.state === 'downloading'
            && this._canReleaseTailSlotEarly()
          ) {
            downloadSlotHeld = false;
            tailOverlapHeld = true;
            entry._tailSlotReleased = true;
            entry._tryReleaseTailSlot = null;
            this._tailOverlapCount += 1;
            this._releaseDownloadSlot();
            return true;
          }
          return false;
        };
        entry._tryReleaseTailSlot = tryReleaseTailSlot;

        const fanOutProgress = info => {
          if (info && typeof info === 'object') {
            entry.lastProgress = info;
            const total = Number(info.totalBytes) || entry.actualFileSize || entry.expectedBytes || 0;
            const loaded = Number(info.bytesDownloaded ?? info.downloadedBytes) || 0;
            const rawPct = info.percent;
            entry.lastPercent = rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct))
              ? Math.max(0, Math.min(100, Math.round(Number(rawPct))))
              : (total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : 0);
            entry.lastSpeedBps = Math.max(0, Math.round(Number(info.speedBytesPerSec ?? info.speedBps) || 0));
            const rawMode = String(info.mode || info.stage || '').trim().toLowerCase();
            if (rawMode) {
              entry.lastMode = rawMode === 'smart-proxy' ? 'proxy-swarm' : rawMode;
            }
            entry.lastDirectSlots = Math.max(0, Math.round(Number(info.directSlots) || 0));
            entry.lastProxySlots = Math.max(0, Math.round(Number(info.activeProxySlots ?? info.proxySlots) || 0));
            entry.lastActiveProxies = Math.max(0, Math.round(Number(info.activeProxies) || 0));
            entry.lastPoolHealthy = Math.max(0, Math.round(Number(info.poolHealthy ?? info.proxyPoolReady ?? info.activeProxies) || 0));
            entry.lastAuthWarning = Boolean(info.proxyAuthWarning || info.authErrorDetected);
          }
          this._emitEntryState(entry, info);
          if (info && info.tailDraining === true) {
            entry._tailDraining = true;
            tryReleaseTailSlot();
          }
        };

        let downloadRes;
        const maxFileAttempts = 2;
        for (let attempt = 1; attempt <= maxFileAttempts; attempt += 1) {
          const attemptPrefetchedGUrls = attempt === 1 ? initialPrefetchedGUrls : null;
          if (attempt > 1) {
            this._clearPrewarmForKey(entry.canonicalKey);
          }
          try {
            downloadRes = await downloadFn(entry.filePath, {
              signal: internalController.signal,
              onProgress: fanOutProgress,
              meta: entry.meta,
              suggestedDirectConcurrency: this._getSuggestedDirectConcurrency(),
              ...(Array.isArray(attemptPrefetchedGUrls) && attemptPrefetchedGUrls.length > 0
                ? { prefetchedGUrls: attemptPrefetchedGUrls }
                : {})
            });
            break;
          } catch (err) {
            const canRetry = attempt < maxFileAttempts
              && !this._disposed
              && !internalController.signal.aborted
              && entry.state !== 'cleaned'
              && (entry.remainingHosters.size > 0 || entry.activeCallers > 0)
              && isTransientSocketError(err);
            if (!canRetry) throw err;
            entry.state = 'waiting-download';
            entry.waitReason = 'download-slot';
            entry.lastProgress = null;
            entry.lastSpeedBps = 0;
            entry.lastPercent = 0;
            entry.lastDirectSlots = 0;
            entry.lastProxySlots = 0;
            entry.lastActiveProxies = 0;
            if (tailOverlapHeld) {
              tailOverlapHeld = false;
              entry._tailSlotReleased = false;
              this._tailOverlapCount = Math.max(0, this._tailOverlapCount - 1);
            }
            entry._tailDraining = false;
            entry._tryReleaseTailSlot = null;
            if (downloadSlotHeld) {
              downloadSlotHeld = false;
              this._releaseDownloadSlot();
            }
            this._emitEntryState(entry);
            this._clearPrewarmForKey(entry.canonicalKey);
            await safeRemovePath(`${entry.filePath}.part`, this.stageRoot);
            await safeRemovePath(`${entry.filePath}.rd.part`, this.stageRoot);
            await safeRemovePath(entry.filePath, this.stageRoot);
            await sleepAbortable(this.fileRetryDelayMs, internalController.signal);
            await fsp.mkdir(entry.nodeDir, { recursive: true });
            await this._acquireDownloadSlot(entry, internalController.signal);
            downloadSlotHeld = true;
            entry._tryReleaseTailSlot = tryReleaseTailSlot;
            if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
              throw createAbortError('Stage entry cleaned up');
            }
            entry.state = 'downloading';
            entry.waitReason = null;
            this._emitEntryState(entry);
          }
        }

        const resolvedPath = (downloadRes && typeof downloadRes === 'object' && downloadRes.filePath)
          ? String(downloadRes.filePath)
          : entry.filePath;
        const rawActualSize = (downloadRes && typeof downloadRes === 'object' && Number.isFinite(Number(downloadRes.fileSize)))
          ? Number(downloadRes.fileSize)
          : entry.expectedBytes;
        let actualSize = Math.max(0, Number.isFinite(rawActualSize) ? rawActualSize : 0);

        const preVerified = Boolean(
          downloadRes
          && typeof downloadRes === 'object'
          && downloadRes.verifiedOnDisk === true
          && actualSize > 0
        );
        if (preVerified) {
          entry._fileVerifiedOnDisk = true;
        } else {
          try {
            const st = await fsp.stat(resolvedPath);
            if (st.isFile()) {
              actualSize = Math.max(0, Number(st.size) || 0);
              entry._fileVerifiedOnDisk = true;
            }
          } catch {}
        }

        if (this._disposed || internalController.signal.aborted || entry.state === 'cleaned') {
          throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
        }

        if (entry.slotHeld) {
          const previousReserved = entry.reservedBytes;
          this._reservedDiskBytes = Math.max(0, this._reservedDiskBytes - previousReserved + actualSize);
          entry.reservedBytes = actualSize;
          if (actualSize < previousReserved) {
            this._pumpWaiters();
            this._pumpDownloadWaiters();
          }
        }

        entry.filePath = resolvedPath;
        entry.actualFileSize = actualSize;
        entry.result = {
          filePath: resolvedPath,
          fileSize: actualSize,
          fileName: (downloadRes && typeof downloadRes === 'object' && downloadRes.fileName)
            ? String(downloadRes.fileName)
            : entry.fileName
        };
        entry.state = 'ready';
        entry.lastSpeedBps = 0;
        entry.lastDirectSlots = 0;
        entry.lastProxySlots = 0;
        entry.lastPercent = 100;
        entry.waitReason = 'upload-slot';
        entry.downloadAbortController = null;
        if (entry.wasPrefetched) {
          this._prefetchedFiles += 1;
        }
        this._emitEntryState(entry);
      } finally {
        entry._tailDraining = false;
        entry._tryReleaseTailSlot = null;
        if (tailOverlapHeld) {
          tailOverlapHeld = false;
          entry._tailSlotReleased = false;
          this._tailOverlapCount = Math.max(0, this._tailOverlapCount - 1);
          if (!this._disposed && (entry.state === 'ready' || entry.state === 'cleaned')) {
            this._pumpDownloadWaiters();
            this._schedulePrefetch();
            this._promoteWaitingTailDrainers();
          }
        }
        if (downloadSlotHeld) {
          downloadSlotHeld = false;
          if (entry.state === 'ready' || entry.state === 'cleaned') {
            if (!this._disposed) {
              this._releaseDownloadSlot();
            } else {
              this._activeDownloads = Math.max(0, this._activeDownloads - 1);
            }
          } else {
            this._activeDownloads = Math.max(0, this._activeDownloads - 1);
          }
        }
      }

      if (entry.remainingHosters.size === 0 && entry.activeLeases.size === 0 && entry._hadRegisteredHosters) {
        await this._finalizeCleanup(entry);
        throw createAbortError('Stage entry released before download completed');
      }

      if (!entry.result) {
        throw createAbortError('Stage entry cleaned up');
      }

      return { ...entry.result };
    } catch (err) {
      if (entry.state === 'cleaned') {
        throw err;
      }
      entry.state = 'failed';
      entry.downloadPromise = null;
      entry.downloadAbortController = null;
      entry.lastSpeedBps = 0;
      entry.lastDirectSlots = 0;
      entry.lastProxySlots = 0;
      if (this._plans.get(entry.canonicalKey) === entry) {
        this._plans.delete(entry.canonicalKey);
        this._removeFromPlanOrder(entry.canonicalKey);
      }
      const isAbortErr = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
      if (!this._disposed && !isAbortErr) {
        this._failedKeys.set(entry.canonicalKey, {
          error: err,
          failedAt: Date.now(),
          generation: entry.generation
        });
      }
      entry.remainingHosters.clear();
      entry.activeLeases.clear();
      this._clearPrewarmForKey(entry.canonicalKey);
      this._emitEntryState(entry);
      if (!this._disposed) {
        this._pumpDownloadWaiters();
        if (this._activeFiles < this.maxConcurrentFiles) {
          this._schedulePrefetch();
        }
      }
      await this._deleteEntryFiles(entry, { pruneEmptyParents: false });
      if (entry.slotHeld) {
        const releasedBytes = entry.reservedBytes;
        entry.slotHeld = false;
        entry.reservedBytes = 0;
        if (!this._disposed) {
          this._releaseBudget(releasedBytes);
        }
      } else if (!this._disposed) {
        this._schedulePrefetch();
      }
      if (this._plans.size === 0) {
        await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
      }
      throw err;
    }
  }

  async _recoverMissingOrStaleReadyEntry(entry, options = {}) {
    if (entry.verifyPromise) {
      return entry.verifyPromise;
    }
    const key = entry.canonicalKey;
    const failedFilePath = options && options.failedFilePath ? String(options.failedFilePath) : '';
    const forceRestage = Boolean(options.forceRestage && (!failedFilePath || (entry.result && entry.result.filePath === failedFilePath)));
    const verifyRun = (async () => {
      let stillExists = false;
      if (!forceRestage && entry.result && entry.result.filePath) {
        try {
          const st = await fsp.stat(entry.result.filePath);
          stillExists = st.isFile() && (entry.actualFileSize <= 0 || st.size === entry.actualFileSize);
        } catch {}
      }
      if (this._disposed) {
        throw createAbortError('Stage coordinator disposed');
      }
      if (stillExists && this._plans.get(key) === entry && entry.state === 'ready' && entry.result) {
        return { exists: true, entry };
      }
      if (this._plans.get(key) === entry && entry.state === 'ready') {
        const preservedHosters = new HosterRefCountMap(entry.remainingHosters.entries());
        const preservedMeta = { ...entry.meta, ...(options.meta || {}) };
        if (preservedHosters.size > 0) {
          let pending = this._pendingRecoveryHosters.get(key);
          if (!pending) {
            pending = new HosterRefCountMap();
            this._pendingRecoveryHosters.set(key, pending);
          }
          for (const [h, count] of preservedHosters.entries()) {
            incrementHosterCount(pending, h, count);
          }
        }
        await this._finalizeCleanup(entry, { force: true });
        if (this._disposed) {
          throw createAbortError('Stage coordinator disposed');
        }
        const existingNow = this._plans.get(key);
        if (!existingNow || existingNow.state === 'cleaned' || existingNow.state === 'failed') {
          this.registerFilePlan(key, preservedMeta, [], { autoPrefetch: false, allowRetry: true });
        } else if (preservedHosters.size > 0) {
          const pendingNow = this._pendingRecoveryHosters.get(key);
          if (pendingNow) {
            this._pendingRecoveryHosters.delete(key);
            for (const [h, count] of pendingNow.entries()) {
              incrementHosterCount(existingNow.remainingHosters, h, count);
            }
            existingNow._hadRegisteredHosters = true;
          }
        }
      }
      return { exists: false, entry: this._plans.get(key) || null };
    })();
    entry.verifyPromise = verifyRun;
    try {
      return await verifyRun;
    } finally {
      if (entry.verifyPromise === verifyRun) {
        entry.verifyPromise = null;
      }
    }
  }

  async acquireStagedFile(canonicalKey, downloadFn, options = {}) {
    if (this._disposed) throw createAbortError('Stage coordinator disposed');
    const key = String(canonicalKey || '').trim();
    if (!key) throw new Error('MegaStageCoordinator: canonicalKey erforderlich');

    const signal = options.signal || null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const hoster = options.hoster ? String(options.hoster).trim() : '';
    const leaseId = options.leaseId ? String(options.leaseId) : null;
    const allowRetry = Boolean(options.allowRetry || options.forceRestage);
    if (signal && signal.aborted) throw createAbortError();

    if (options.forceRestage) {
      this._failedKeys.delete(key);
      const currentEntry = this._plans.get(key);
      if (currentEntry && (currentEntry.state === 'ready' || currentEntry.state === 'retained')) {
        if (currentEntry.state === 'retained') {
          await this._finalizeCleanup(currentEntry, { force: true });
        } else {
          const failedFilePath = options.failedFilePath ? String(options.failedFilePath) : '';
          if (!failedFilePath || (currentEntry.result && currentEntry.result.filePath === failedFilePath)) {
            await this._recoverMissingOrStaleReadyEntry(currentEntry, options);
          }
        }
      }
      const cached = claimRetryCacheEntry(this.stageRoot, key, options.meta || null);
      if (cached) {
        await safeRemovePath(cached.nodeDir, this.stageRoot);
        await tryRemoveEmptyDir(path.join(this.stageRoot, RETRY_CACHE_DIR_NAME), this.stageRoot);
      }
    }

    let entry = this._plans.get(key);
    if (!entry || entry.state === 'cleaned' || entry.state === 'failed') {
      const latched = this._failedKeys.get(key);
      if (latched && !allowRetry) {
        throw latched.error;
      }
      this.registerFilePlan(key, options.meta || {}, hoster ? [hoster] : [], {
        autoPrefetch: false,
        allowRetry
      });
      entry = this._plans.get(key);
    } else if (entry.state === 'retained') {
      this._reviveRetainedEntry(entry, options.meta || {}, hoster ? [hoster] : []);
    } else if (entry.remainingHosters.size > 0) {
      entry._hadRegisteredHosters = true;
    }

    if (entry.state === 'ready' && entry.result && entry.result.filePath) {
      if (!entry._fileVerifiedOnDisk && !options.forceRestage) {
        if (leaseId) entry.activeLeases.add(leaseId);
        if (onProgress) {
          try {
            onProgress(this._buildEntrySnapshot(entry));
          } catch {}
        }
        return { ...entry.result };
      }
      const verified = await this._recoverMissingOrStaleReadyEntry(entry, options);
      if (verified.exists && verified.entry && verified.entry.state === 'ready' && verified.entry.result) {
        if (leaseId) verified.entry.activeLeases.add(leaseId);
        if (onProgress) {
          try {
            onProgress(this._buildEntrySnapshot(verified.entry));
          } catch {}
        }
        return { ...verified.entry.result };
      }
      entry = this._plans.get(key);
      if (!entry || entry.state === 'cleaned' || entry.state === 'failed') {
        const latched = this._failedKeys.get(key);
        if (latched && !allowRetry) {
          throw latched.error;
        }
        this.registerFilePlan(key, options.meta || {}, hoster ? [hoster] : [], {
          autoPrefetch: false,
          allowRetry
        });
        entry = this._plans.get(key);
      } else if (entry.state === 'ready' && entry.result && entry.result.filePath) {
        if (leaseId) entry.activeLeases.add(leaseId);
        if (onProgress) {
          try {
            onProgress(this._buildEntrySnapshot(entry));
          } catch {}
        }
        return { ...entry.result };
      }
    }

    entry.activeCallers += 1;
    if (onProgress) {
      entry.progressListeners.add(onProgress);
      try {
        onProgress(this._buildEntrySnapshot(entry));
      } catch {}
    }

    let onAbort = null;
    try {
      if (!entry.downloadPromise) {
        const effectiveDownloadFn = typeof downloadFn === 'function'
          ? downloadFn
          : this._wrapDownloadFactory(entry);
        if (typeof effectiveDownloadFn !== 'function') {
          throw new Error('MegaStageCoordinator: downloadFn erforderlich');
        }
        entry.downloadPromise = this._startDownload(entry, effectiveDownloadFn);
        entry.downloadPromise.catch(() => {});
      } else if (entry.state === 'waiting-download' || entry.state === 'waiting-budget') {
        this._pumpDownloadWaiters();
      }

      let resolved;
      if (!signal) {
        resolved = await entry.downloadPromise;
      } else {
        const abortPromise = new Promise((_, reject) => {
          onAbort = () => reject(createAbortError());
          signal.addEventListener('abort', onAbort, { once: true });
        });
        resolved = await Promise.race([entry.downloadPromise, abortPromise]);
      }

      if (leaseId && this._plans.get(key) === entry && entry.state === 'ready') {
        entry.activeLeases.add(leaseId);
      }
      return resolved;
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (onProgress) entry.progressListeners.delete(onProgress);
      const droppedToZero = entry.activeCallers === 1;
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
      if (
        entry.activeCallers === 0
        && entry.remainingHosters.size === 0
        && entry.activeLeases.size === 0
        && entry.downloadAbortController
        && entry.state !== 'ready'
      ) {
        entry.downloadAbortController.abort();
      } else if (
        droppedToZero
        && !this._disposed
        && (entry.state === 'waiting-download' || entry.state === 'waiting-budget')
      ) {
        this._pumpDownloadWaiters();
        this._schedulePrefetch();
      }
    }
  }

  async _finalizeCleanup(entry, options = {}) {
    if (entry.state === 'cleaned') return false;
    if (!options.force && entry.activeLeases && entry.activeLeases.size > 0) return false;
    const heldSlot = Boolean(entry.slotHeld);
    const heldBytes = heldSlot ? Math.max(0, Number(entry.reservedBytes) || 0) : 0;
    const prevController = entry.downloadAbortController;
    entry.state = 'cleaned';
    entry.result = null;
    entry.downloadPromise = null;
    entry.downloadAbortController = null;
    if (prevController && !prevController.signal.aborted) {
      prevController.abort(createAbortError('Stage entry cleaned up'));
    }
    entry.lastSpeedBps = 0;
    entry.lastDirectSlots = 0;
    entry.lastProxySlots = 0;
    entry.failedHosters.clear();
    entry.retainedAt = 0;
    entry.retainedSeq = 0;
    entry.remainingHosters.clear();
    entry.activeLeases.clear();
    this._removeFromRetainedOrder(entry.canonicalKey);
    if (this._plans.get(entry.canonicalKey) === entry) {
      this._plans.delete(entry.canonicalKey);
      this._removeFromPlanOrder(entry.canonicalKey);
    }
    this._clearPrewarmForKey(entry.canonicalKey);
    this._scheduleRetainedExpiryTimer();
    if (heldSlot) {
      this._evictingFiles += 1;
      this._evictingDiskBytes += heldBytes;
    }
    try {
      await this._deleteEntryFiles(entry, { pruneEmptyParents: false });
    } finally {
      if (heldSlot) {
        this._evictingFiles = Math.max(0, this._evictingFiles - 1);
        this._evictingDiskBytes = Math.max(0, this._evictingDiskBytes - heldBytes);
      }
    }
    if (entry.slotHeld) {
      const releasedBytes = entry.reservedBytes;
      entry.slotHeld = false;
      entry.reservedBytes = 0;
      if (!this._disposed) {
        this._releaseBudget(releasedBytes);
      }
    }
    const parentDir = path.dirname(entry.nodeDir);
    if (parentDir && parentDir !== this.batchDir) {
      await tryRemoveEmptyDir(parentDir, this.stageRoot);
    }
    if (this._plans.size === 0) {
      await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
    }
    return true;
  }

  async releaseHoster(canonicalKey, hoster, options = {}) {
    const key = String(canonicalKey || '').trim();
    const hosterKey = String(hoster || '').trim();
    const leaseId = options && options.leaseId ? String(options.leaseId) : null;
    const preserveOnError = Boolean(options && options.preserveOnError === true);
    const entry = this._plans.get(key);
    if (!entry) {
      const pending = this._pendingRecoveryHosters.get(key);
      if (pending && hosterKey) {
        const removed = decrementHosterCount(pending, hosterKey);
        if (pending.size === 0) this._pendingRecoveryHosters.delete(key);
        return { released: removed, deleted: false, remaining: pending.size };
      }
      return { released: false, deleted: false, remaining: 0 };
    }

    if (entry.state !== 'failed' && entry.state !== 'cleaned') {
      if (preserveOnError) {
        entry.failedHosters.add(hosterKey || '*');
      } else if (hosterKey) {
        entry.failedHosters.delete(hosterKey);
      }
    }

    const leaseReleased = leaseId ? entry.activeLeases.delete(leaseId) : false;
    const removed = hosterKey ? decrementHosterCount(entry.remainingHosters, hosterKey) : false;
    const remaining = entry.remainingHosters.size;

    if (remaining > 0 || entry.activeLeases.size > 0) {
      return { released: removed, deleted: false, remaining };
    }

    if (entry.state === 'retained' && !removed && !leaseReleased) {
      return { released: false, deleted: false, retained: true, remaining: 0 };
    }

    if (entry.state === 'downloading' || entry.state === 'waiting-budget' || entry.state === 'waiting-download') {
      if (entry.downloadAbortController && entry.activeCallers === 0 && entry.activeLeases.size === 0) {
        entry.downloadAbortController.abort();
      }
      return { released: removed, deleted: false, remaining: 0 };
    }

    if (entry.state === 'ready' && options && options.forShutdown === true && entry.result && entry.result.filePath) {
      return { released: removed || leaseReleased, deleted: false, retained: true, remaining: 0 };
    }

    if (entry.state === 'ready' && entry.failedHosters.size > 0) {
      if (this._canRetainEntry(entry)) {
        this._retainEntry(entry);
        return { released: removed || leaseReleased, deleted: false, retained: true, remaining: 0 };
      }
      if (this._canSpillToRetryCache(entry)) {
        const spilled = await this._spillEntryToRetryCache(entry);
        if (spilled) {
          return { released: removed || leaseReleased, deleted: false, retained: true, remaining: 0 };
        }
        return { released: removed || leaseReleased || true, deleted: true, remaining: 0 };
      }
    }

    const deleted = await this._finalizeCleanup(entry);
    return { released: removed || deleted, deleted, remaining: 0 };
  }

  getStats() {
    let readyFiles = 0;
    let retainedFiles = 0;
    let retainedDiskBytes = 0;
    let downloadingFiles = 0;
    let budgetWaitingFiles = 0;
    let downloadWaitingFiles = 0;
    let combinedDownloadSpeedBps = 0;
    let activeDirectSlots = 0;
    let activeProxySlots = 0;
    let proxyAuthWarning = false;
    let hasHybrid = false;
    let hasProxySwarm = false;
    let hasRealDebrid = false;
    let hasDirect = false;

    for (const entry of this._plans.values()) {
      if (entry.lastAuthWarning) proxyAuthWarning = true;
      if (entry.state === 'ready') {
        readyFiles += 1;
      } else if (entry.state === 'retained') {
        retainedFiles += 1;
        retainedDiskBytes += Math.max(0, Number(entry.reservedBytes || entry.actualFileSize) || 0);
      } else if (entry.state === 'downloading') {
        downloadingFiles += 1;
        combinedDownloadSpeedBps += Math.max(0, Number(entry.lastSpeedBps) || 0);
        activeDirectSlots += Math.max(0, Number(entry.lastDirectSlots) || 0);
        activeProxySlots += Math.max(0, Number(entry.lastProxySlots) || 0);
        if (entry.lastMode === 'hybrid') hasHybrid = true;
        else if (entry.lastMode === 'proxy-swarm') hasProxySwarm = true;
        else if (entry.lastMode === 'real-debrid') hasRealDebrid = true;
        else hasDirect = true;
      } else if (entry.state === 'waiting-budget') {
        budgetWaitingFiles += 1;
      } else if (entry.state === 'planned' || entry.state === 'waiting-download') {
        downloadWaitingFiles += 1;
      }
    }

    const waitingFiles = budgetWaitingFiles + downloadWaitingFiles;
    const dominantMode = hasHybrid
      ? 'hybrid'
      : hasProxySwarm
        ? 'proxy-swarm'
        : hasRealDebrid
          ? 'real-debrid'
          : (hasDirect ? 'direct' : null);

    return {
      batchId: this.batchId,
      stageRoot: this.stageRoot,
      batchDir: this.batchDir,
      activeFiles: this._activeFiles,
      queuedFiles: waitingFiles,
      waitingFiles,
      budgetWaitingFiles,
      downloadWaitingFiles,
      reservedDiskBytes: this._reservedDiskBytes,
      maxConcurrentFiles: this.maxConcurrentFiles,
      maxDiskBytes: this.maxDiskBytes,
      trackedPlans: this._plans.size,
      totalPlannedFiles: this._plans.size,
      stagedFiles: this._activeFiles,
      readyFiles,
      stagedReady: readyFiles,
      retainedFiles,
      retainedDiskBytes,
      downloadingFiles,
      activeDownloads: this._activeDownloads,
      maxActiveDownloads: this.maxActiveMegaDownloads,
      downloadQueuedFiles: this._downloadWaiters.length,
      tailOverlapCount: this._tailOverlapCount,
      maxTailOverlap: this._getMaxTailOverlap(),
      prewarmLookahead: this.prewarmLookahead,
      prewarmConcurrency: this.prewarmConcurrency,
      prewarmReadyCount: this._prewarmCache.size,
      prewarmInFlightCount: this._prewarmInFlight.size,
      stageFallbackUsed: this.stageFallbackUsed,
      prefetchedFiles: this._prefetchedFiles,
      combinedDownloadSpeedBps,
      activeDirectSlots,
      activeProxySlots,
      dominantMode,
      proxyAuthWarning,
      failedFiles: this._failedKeys.size
    };
  }

  async cleanupBatch(options = {}) {
    const preserveRetained = Boolean(options && options.preserveRetained === true);
    const clearRetryCache = Boolean(options && options.clearRetryCache === true);
    if (this._retainedExpiryTimer !== null) {
      clearTimeout(this._retainedExpiryTimer);
      this._retainedExpiryTimer = null;
    }
    this._disposed = true;
    this._downloadFactory = null;
    this._prewarmFactory = null;
    this._onEntryUpdate = null;
    this._abortAllPrewarms();
    this._pendingRecoveryHosters.clear();
    this._failedKeys.clear();

    const budgetWaiters = this._budgetWaiters.splice(0, this._budgetWaiters.length);
    for (const waiter of budgetWaiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(createAbortError('Stage batch cleaned up'));
    }

    const downloadWaiters = this._downloadWaiters.splice(0, this._downloadWaiters.length);
    for (const waiter of downloadWaiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(createAbortError('Stage batch cleaned up'));
    }

    const plansSnapshot = Array.from(this._plans.values());
    const pendingDownloads = [];
    for (const entry of plansSnapshot) {
      if (entry.downloadPromise) {
        pendingDownloads.push(entry.downloadPromise);
      }
      if (entry.downloadAbortController) {
        entry.downloadAbortController.abort();
      }
    }

    this._plans.clear();
    this._planOrder.length = 0;
    this._retainedOrder.length = 0;
    this._activeFiles = 0;
    this._activeDownloads = 0;
    this._tailOverlapCount = 0;
    this._reservedDiskBytes = 0;
    this._evictingFiles = 0;
    this._evictingDiskBytes = 0;

    const drainTimeoutMs = Math.max(10, Math.floor(this.cleanupTimeoutMs * 0.5));
    const retryCacheDir = path.join(this.stageRoot, RETRY_CACHE_DIR_NAME);
    const runTeardown = async () => {
      if (pendingDownloads.length > 0) {
        let drainTimer = null;
        await Promise.race([
          Promise.allSettled(pendingDownloads),
          new Promise(resolve => {
            drainTimer = setTimeout(resolve, drainTimeoutMs);
          })
        ]);
        if (drainTimer !== null) clearTimeout(drainTimer);
      }

      const preserveReady = options.preserveReady === true;
      const canPreserveAny = preserveRetained
        && !clearRetryCache
        && this.retainFailedMaxFiles > 0
        && this.retainFailedMaxDiskBytes > 0
        && this.retainFailedTtlMs > 0;
      const toPreserve = [];
      const extraDirsToRemove = [];
      for (const entry of plansSnapshot) {
        const isRetained = canPreserveAny
          && (entry.state === 'retained' || (preserveReady && entry.state === 'ready'))
          && entry.result
          && entry.result.filePath;
        if (isRetained) {
          toPreserve.push(entry);
        } else if (entry.nodeDir && !isStrictSubpath(this.batchDir, entry.nodeDir)) {
          extraDirsToRemove.push(entry.nodeDir);
        }
      }

      const retryEvictPromises = [];
      if (clearRetryCache) {
        await clearRetryCacheForStageRoot(this.stageRoot);
      } else if (toPreserve.length > 0) {
        toPreserve.sort((a, b) => (a.retainedSeq || 0) - (b.retainedSeq || 0));
        await fsp.mkdir(retryCacheDir, { recursive: true });
        const now = Date.now();
        for (const entry of toPreserve) {
          let fileSize = 0;
          let statOk = false;
          try {
            const st = await fsp.stat(entry.result.filePath);
            if (st.isFile()) {
              fileSize = Math.max(0, Number(st.size) || 0);
              statOk = true;
            }
          } catch {}
          if (!statOk || fileSize > this.retainFailedMaxDiskBytes) {
            if (!isStrictSubpath(this.batchDir, entry.nodeDir)) {
              extraDirsToRemove.push(entry.nodeDir);
            }
            continue;
          }
          let targetDir = entry.nodeDir;
          let targetFilePath = entry.result.filePath;
          if (!isStrictSubpath(retryCacheDir, entry.nodeDir)) {
            const hash = crypto.createHash('sha256')
              .update(`${entry.canonicalKey}:${now}:${entry.generation}:${crypto.randomBytes(4).toString('hex')}`)
              .digest('hex')
              .slice(0, 10);
            targetDir = path.join(retryCacheDir, `r${hash}`);
            try {
              await renameWithRetry(entry.nodeDir, targetDir);
              targetFilePath = path.join(targetDir, path.basename(entry.result.filePath));
            } catch {
              continue;
            }
          }
          const evictions = storeRetryCacheEntry(this.stageRoot, {
            canonicalKey: entry.canonicalKey,
            nodeId: entry.nodeId,
            fileName: entry.result.fileName || entry.fileName,
            nodeDir: targetDir,
            filePath: targetFilePath,
            actualFileSize: fileSize,
            expectedBytes: entry.expectedBytes || fileSize,
            meta: entry.meta,
            lastMode: entry.lastMode,
            lastPoolHealthy: entry.lastPoolHealthy || 0,
            retainedAt: now,
            expiresAt: now + this.retainFailedTtlMs
          }, {
            maxFiles: this.retainFailedMaxFiles,
            maxDiskBytes: this.retainFailedMaxDiskBytes
          });
          if (evictions.length > 0) retryEvictPromises.push(...evictions);
        }
      }

      if (retryEvictPromises.length > 0) {
        await Promise.allSettled(retryEvictPromises);
      }
      await flushRetryCacheManifest(this.stageRoot);
      for (const dir of extraDirsToRemove) {
        await safeRemovePath(dir, this.stageRoot);
      }
      await safeRemovePath(this.batchDir, this.stageRoot);
      await tryRemoveEmptyDir(retryCacheDir, this.stageRoot);
      await tryRemoveEmptyDir(this.stageRoot, this.tempRoot);
    };

    const teardownPromise = runTeardown().catch(() => {});
    let timeoutId = null;
    const timeoutPromise = new Promise(resolve => {
      timeoutId = setTimeout(resolve, this.cleanupTimeoutMs);
      if (typeof timeoutId.unref === 'function') timeoutId.unref();
    });
    await Promise.race([teardownPromise, timeoutPromise]);
    if (timeoutId !== null) clearTimeout(timeoutId);
  }

  static resolveStageTempRoot(rawPath, options = {}) {
    return resolveStageTempRoot(rawPath, options);
  }

  static extractOpenMegaQueueKeys(pendingQueue) {
    return extractOpenMegaQueueKeys(pendingQueue);
  }

  static async reconcileRetryCache(tempRoot, allowedKeys) {
    const resolved = resolveStageTempRoot(tempRoot, { checkWritable: false });
    return reconcileRetryCacheForStageRoot(resolved.stageRoot, allowedKeys);
  }

  static async clearRetryCache(tempRoot) {
    const resolved = resolveStageTempRoot(tempRoot, { checkWritable: false });
    await clearRetryCacheForStageRoot(resolved.stageRoot);
  }

  static async cleanupOrphanedStages(tempRoot, options = {}) {
    const resolved = resolveStageTempRoot(tempRoot, { checkWritable: false });
    const resolvedTemp = resolved.tempRoot;
    const stageRoot = resolved.stageRoot;
    if (path.basename(stageRoot) !== STAGE_DIR_NAME) {
      return { removedCount: 0, stageRoot, preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 0 };
    }

    const hasAllowedRetryKeys = Object.prototype.hasOwnProperty.call(options, 'allowedRetryKeys');
    const preserve = new Set(
      Array.isArray(options.preserveBatchIds)
        ? options.preserveBatchIds.map(id => String(id).trim()).filter(Boolean)
        : []
    );

    if (hasAllowedRetryKeys || !preserve.has(RETRY_CACHE_DIR_NAME)) {
      const bucket = getRetryCacheBucket(stageRoot, false);
      if (bucket) {
        if (bucket.timer !== null) {
          clearTimeout(bucket.timer);
          bucket.timer = null;
        }
        bucket.entries.clear();
        bucket.order.length = 0;
        bucket.totalBytes = 0;
        RETRY_CACHE_BUCKETS.delete(bucket.stageRoot);
      }
    }

    let rootStat;
    try {
      rootStat = await fsp.lstat(stageRoot);
    } catch {
      return { removedCount: 0, stageRoot, preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 0 };
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { removedCount: 0, stageRoot, preservedRetryCount: 0, preservedRetryBytes: 0, prunedRetryCount: 0 };
    }

    const entries = await fsp.readdir(stageRoot);
    let removedCount = 0;
    for (const name of entries) {
      if (preserve.has(name)) continue;
      if (hasAllowedRetryKeys && (name === RETRY_CACHE_DIR_NAME || name === RETRY_CACHE_MANIFEST_NAME)) continue;
      const childPath = path.join(stageRoot, name);
      if (!isStrictSubpath(stageRoot, childPath)) continue;
      try {
        await fsp.rm(childPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
        removedCount += 1;
      } catch {}
    }

    let preservedRetryCount = 0;
    let preservedRetryBytes = 0;
    let prunedRetryCount = 0;
    if (hasAllowedRetryKeys) {
      const hydrated = await hydrateAndPruneRetryCacheOnStartup(stageRoot, options);
      preservedRetryCount = hydrated.preservedRetryCount;
      preservedRetryBytes = hydrated.preservedRetryBytes;
      prunedRetryCount = hydrated.prunedRetryCount;
    }

    if (preserve.size === 0 && preservedRetryCount === 0) {
      await tryRemoveEmptyDir(stageRoot, resolvedTemp);
    }

    return { removedCount, stageRoot, preservedRetryCount, preservedRetryBytes, prunedRetryCount };
  }
}

module.exports = {
  MegaStageCoordinator,
  STAGE_DIR_NAME,
  RETRY_CACHE_DIR_NAME,
  RETRY_CACHE_MANIFEST_NAME,
  DEFAULT_MAX_CONCURRENT_FILES,
  DEFAULT_MAX_DISK_BYTES,
  DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS,
  MAX_ACTIVE_MEGA_DOWNLOADS,
  DEFAULT_RETAIN_FAILED_TTL_MS,
  MAX_RETAIN_FAILED_TTL_MS,
  resolveStageTempRoot,
  extractOpenMegaQueueKeys
};
