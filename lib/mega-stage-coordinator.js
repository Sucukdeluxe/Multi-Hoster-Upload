'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const STAGE_DIR_NAME = '.mhu-mega-stage';
const DEFAULT_MAX_CONCURRENT_FILES = 6;
const DEFAULT_MAX_DISK_BYTES = 40 * 1024 ** 3;

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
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

function sanitizeFileName(raw, fallback = 'mega-staged.bin') {
  const base = path.basename(String(raw || '').trim());
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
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

async function safeRemovePath(targetPath, stageRoot) {
  if (!targetPath || !stageRoot) return false;
  if (!isStrictSubpath(stageRoot, targetPath)) return false;
  try {
    await fsp.rm(targetPath, { recursive: true, force: true });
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

class MegaStageCoordinator {
  constructor(options = {}) {
    const rawTempRoot = options.tempRoot ? String(options.tempRoot) : os.tmpdir();
    this.tempRoot = path.resolve(rawTempRoot);
    this.stageRoot = path.join(this.tempRoot, STAGE_DIR_NAME);
    this.batchId = sanitizeSegment(options.batchId, `batch-${crypto.randomBytes(6).toString('hex')}`);
    this.batchDir = path.join(this.stageRoot, this.batchId);
    this.maxConcurrentFiles = Math.max(1, Number(options.maxConcurrentFiles) || DEFAULT_MAX_CONCURRENT_FILES);
    this.maxDiskBytes = Math.max(1, Number(options.maxDiskBytes) || DEFAULT_MAX_DISK_BYTES);

    this._plans = new Map();
    this._entrySeq = 0;
    this._activeFiles = 0;
    this._reservedDiskBytes = 0;
    this._budgetWaiters = [];
    this._disposed = false;
  }

  registerFilePlan(canonicalKey, meta = {}, hosterList = []) {
    const key = String(canonicalKey || '').trim();
    if (!key) throw new Error('MegaStageCoordinator: canonicalKey erforderlich');
    const hosters = Array.isArray(hosterList)
      ? hosterList.map(h => String(h || '').trim()).filter(Boolean)
      : [];
    const existing = this._plans.get(key);
    if (existing && existing.state !== 'cleaned') {
      for (const h of hosters) existing.remainingHosters.add(h);
      if (meta && typeof meta === 'object') {
        if (meta.fileName && !existing.fileName) existing.fileName = sanitizeFileName(meta.fileName);
        if (Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0 && !existing.expectedBytes) {
          existing.expectedBytes = Number(meta.fileSize);
        }
        existing.meta = { ...existing.meta, ...meta };
      }
      return this._planSnapshot(existing);
    }

    const nodeId = deriveNodeId(key, meta);
    const fileName = sanitizeFileName(meta?.fileName || `${nodeId}.bin`, `${nodeId}.bin`);
    const expectedBytes = Number.isFinite(Number(meta?.fileSize)) && Number(meta.fileSize) > 0
      ? Number(meta.fileSize)
      : 0;
    this._entrySeq += 1;
    const nodeDir = path.join(this.batchDir, `${nodeId}-${this._entrySeq}`);
    const filePath = path.join(nodeDir, fileName);

    const entry = {
      canonicalKey: key,
      nodeId,
      fileName,
      expectedBytes,
      reservedBytes: 0,
      actualFileSize: expectedBytes,
      nodeDir,
      filePath,
      meta: { ...(meta || {}) },
      remainingHosters: new Set(hosters),
      state: 'planned',
      slotHeld: false,
      downloadPromise: null,
      downloadAbortController: null,
      activeCallers: 0,
      progressListeners: new Set(),
      result: null
    };
    this._plans.set(key, entry);
    return this._planSnapshot(entry);
  }

  _planSnapshot(entry) {
    return {
      canonicalKey: entry.canonicalKey,
      nodeId: entry.nodeId,
      fileName: entry.fileName,
      fileSize: entry.actualFileSize || entry.expectedBytes,
      remainingHosters: [...entry.remainingHosters]
    };
  }

  _canAcquireBudget(neededBytes) {
    if (this._activeFiles >= this.maxConcurrentFiles) return false;
    if (this._activeFiles === 0) return true;
    return this._reservedDiskBytes + neededBytes <= this.maxDiskBytes;
  }

  _acquireBudget(neededBytes, signal) {
    if (this._disposed) return Promise.reject(createAbortError('Stage coordinator disposed'));
    if (signal && signal.aborted) return Promise.reject(createAbortError());

    if (this._budgetWaiters.length === 0 && this._canAcquireBudget(neededBytes)) {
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
        onAbort: null
      };

      if (signal) {
        waiter.onAbort = () => {
          const idx = this._budgetWaiters.indexOf(waiter);
          if (idx !== -1) {
            this._budgetWaiters.splice(idx, 1);
            this._pumpWaiters();
          }
          reject(createAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this._budgetWaiters.push(waiter);
    });
  }

  _releaseBudget(reservedBytes) {
    this._activeFiles = Math.max(0, this._activeFiles - 1);
    this._reservedDiskBytes = Math.max(0, this._reservedDiskBytes - Math.max(0, reservedBytes));
    this._pumpWaiters();
  }

  _pumpWaiters() {
    while (this._budgetWaiters.length > 0 && !this._disposed) {
      const waiter = this._budgetWaiters[0];
      if (!this._canAcquireBudget(waiter.neededBytes)) break;
      this._budgetWaiters.shift();
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      this._activeFiles += 1;
      this._reservedDiskBytes += waiter.neededBytes;
      waiter.resolve();
    }
  }

  async _deleteEntryFiles(entry) {
    await safeRemovePath(entry.filePath, this.stageRoot);
    await safeRemovePath(`${entry.filePath}.part`, this.stageRoot);
    await safeRemovePath(entry.nodeDir, this.stageRoot);
    await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
  }

  async _startDownload(entry, downloadFn) {
    const neededBytes = entry.expectedBytes;
    const internalController = new AbortController();
    entry.downloadAbortController = internalController;
    entry.state = 'waiting-budget';

    try {
      await this._acquireBudget(neededBytes, internalController.signal);
      entry.slotHeld = true;
      entry.reservedBytes = neededBytes;
      entry.state = 'downloading';

      await fsp.mkdir(entry.nodeDir, { recursive: true });

      const fanOutProgress = info => {
        for (const listener of entry.progressListeners) {
          try {
            listener(info);
          } catch {}
        }
      };

      const downloadRes = await downloadFn(entry.filePath, {
        signal: internalController.signal,
        onProgress: fanOutProgress,
        meta: entry.meta
      });

      const resolvedPath = (downloadRes && typeof downloadRes === 'object' && downloadRes.filePath)
        ? String(downloadRes.filePath)
        : entry.filePath;
      let actualSize = (downloadRes && typeof downloadRes === 'object' && Number.isFinite(Number(downloadRes.fileSize)))
        ? Number(downloadRes.fileSize)
        : entry.expectedBytes;

      if (fs.existsSync(resolvedPath)) {
        const st = await fsp.stat(resolvedPath);
        actualSize = st.size;
      }

      if (entry.slotHeld) {
        const previousReserved = entry.reservedBytes;
        this._reservedDiskBytes = Math.max(0, this._reservedDiskBytes - previousReserved + actualSize);
        entry.reservedBytes = actualSize;
        if (actualSize < previousReserved) {
          this._pumpWaiters();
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
      entry.downloadAbortController = null;

      if (entry.remainingHosters.size === 0 && entry._hadRegisteredHosters) {
        await this._finalizeCleanup(entry);
      }

      return { ...entry.result };
    } catch (err) {
      entry.state = 'failed';
      entry.downloadPromise = null;
      entry.downloadAbortController = null;
      await this._deleteEntryFiles(entry);
      if (entry.slotHeld) {
        const releasedBytes = entry.reservedBytes;
        entry.slotHeld = false;
        entry.reservedBytes = 0;
        this._releaseBudget(releasedBytes);
      }
      throw err;
    }
  }

  async acquireStagedFile(canonicalKey, downloadFn, options = {}) {
    if (this._disposed) throw createAbortError('Stage coordinator disposed');
    const key = String(canonicalKey || '').trim();
    if (!key) throw new Error('MegaStageCoordinator: canonicalKey erforderlich');

    const signal = options.signal || null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    if (signal && signal.aborted) throw createAbortError();

    let entry = this._plans.get(key);
    if (!entry || entry.state === 'cleaned') {
      this.registerFilePlan(key, options.meta || {}, []);
      entry = this._plans.get(key);
      entry._hadRegisteredHosters = false;
    } else if (entry.remainingHosters.size > 0) {
      entry._hadRegisteredHosters = true;
    }

    if (entry.state === 'ready' && entry.result) {
      return { ...entry.result };
    }

    if (!entry.downloadPromise) {
      if (typeof downloadFn !== 'function') {
        throw new Error('MegaStageCoordinator: downloadFn erforderlich');
      }
      entry.downloadPromise = this._startDownload(entry, downloadFn);
      entry.downloadPromise.catch(() => {});
    }

    entry.activeCallers += 1;
    if (onProgress) entry.progressListeners.add(onProgress);

    let onAbort = null;
    try {
      if (!signal) {
        return await entry.downloadPromise;
      }

      const abortPromise = new Promise((_, reject) => {
        onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });

      return await Promise.race([entry.downloadPromise, abortPromise]);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (onProgress) entry.progressListeners.delete(onProgress);
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
      if (entry.activeCallers === 0 && entry.downloadAbortController && entry.state !== 'ready') {
        entry.downloadAbortController.abort();
      }
    }
  }

  async _finalizeCleanup(entry) {
    if (entry.state === 'cleaned') return false;
    entry.state = 'cleaned';
    entry.result = null;
    entry.downloadPromise = null;
    if (this._plans.get(entry.canonicalKey) === entry) {
      this._plans.delete(entry.canonicalKey);
    }
    await this._deleteEntryFiles(entry);
    if (entry.slotHeld) {
      const releasedBytes = entry.reservedBytes;
      entry.slotHeld = false;
      entry.reservedBytes = 0;
      this._releaseBudget(releasedBytes);
    }
    return true;
  }

  async releaseHoster(canonicalKey, hoster) {
    const key = String(canonicalKey || '').trim();
    const entry = this._plans.get(key);
    if (!entry) {
      return { released: false, deleted: false, remaining: 0 };
    }

    const hosterKey = String(hoster || '').trim();
    const removed = hosterKey ? entry.remainingHosters.delete(hosterKey) : false;
    const remaining = entry.remainingHosters.size;

    if (remaining > 0) {
      return { released: removed, deleted: false, remaining };
    }

    if (entry.state === 'downloading' || entry.state === 'waiting-budget') {
      if (entry.downloadAbortController && entry.activeCallers === 0) {
        entry.downloadAbortController.abort();
      }
      return { released: removed, deleted: false, remaining: 0 };
    }

    const deleted = await this._finalizeCleanup(entry);
    return { released: removed || deleted, deleted, remaining: 0 };
  }

  getStats() {
    return {
      batchId: this.batchId,
      stageRoot: this.stageRoot,
      batchDir: this.batchDir,
      activeFiles: this._activeFiles,
      queuedFiles: this._budgetWaiters.length,
      reservedDiskBytes: this._reservedDiskBytes,
      maxConcurrentFiles: this.maxConcurrentFiles,
      maxDiskBytes: this.maxDiskBytes,
      trackedPlans: this._plans.size
    };
  }

  async cleanupBatch() {
    this._disposed = true;
    const waiters = this._budgetWaiters.splice(0, this._budgetWaiters.length);
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(createAbortError('Stage batch cleaned up'));
    }

    const pendingDownloads = [];
    for (const entry of this._plans.values()) {
      if (entry.downloadPromise) {
        pendingDownloads.push(entry.downloadPromise);
      }
      if (entry.downloadAbortController) {
        entry.downloadAbortController.abort();
      }
    }

    if (pendingDownloads.length > 0) {
      await Promise.allSettled(pendingDownloads);
    }

    this._plans.clear();
    this._activeFiles = 0;
    this._reservedDiskBytes = 0;

    await safeRemovePath(this.batchDir, this.stageRoot);
    await tryRemoveEmptyDir(this.stageRoot, this.tempRoot);
  }

  static async cleanupOrphanedStages(tempRoot, options = {}) {
    const resolvedTemp = path.resolve(tempRoot ? String(tempRoot) : os.tmpdir());
    const stageRoot = path.join(resolvedTemp, STAGE_DIR_NAME);
    if (path.basename(stageRoot) !== STAGE_DIR_NAME) {
      return { removedCount: 0, stageRoot };
    }

    let rootStat;
    try {
      rootStat = await fsp.lstat(stageRoot);
    } catch {
      return { removedCount: 0, stageRoot };
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { removedCount: 0, stageRoot };
    }

    const preserve = new Set(
      Array.isArray(options.preserveBatchIds)
        ? options.preserveBatchIds.map(id => String(id).trim()).filter(Boolean)
        : []
    );

    const entries = await fsp.readdir(stageRoot);
    let removedCount = 0;
    for (const name of entries) {
      if (preserve.has(name)) continue;
      const childPath = path.join(stageRoot, name);
      if (!isStrictSubpath(stageRoot, childPath)) continue;
      try {
        await fsp.rm(childPath, { recursive: true, force: true });
        removedCount += 1;
      } catch {}
    }

    if (preserve.size === 0) {
      await tryRemoveEmptyDir(stageRoot, resolvedTemp);
    }

    return { removedCount, stageRoot };
  }
}

module.exports = {
  MegaStageCoordinator,
  STAGE_DIR_NAME,
  DEFAULT_MAX_CONCURRENT_FILES,
  DEFAULT_MAX_DISK_BYTES
};
