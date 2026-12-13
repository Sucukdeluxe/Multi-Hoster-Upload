'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const STAGE_DIR_NAME = '.mhu-mega-stage';
const DEFAULT_MAX_CONCURRENT_FILES = 12;
const MAX_CONCURRENT_FILES_CAP = 25;
const DEFAULT_MAX_DISK_BYTES = 80 * 1024 ** 3;
const MAX_DISK_BYTES_CAP = 250 * 1024 ** 3;
const DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS = 2;
const MIN_ACTIVE_MEGA_DOWNLOADS = 1;
const MAX_ACTIVE_MEGA_DOWNLOADS = 4;
const MAX_DISK_HOL_SKIPS = 2;
const DEFAULT_FILE_RETRY_DELAY_MS = 1500;
const DEFAULT_CLEANUP_BATCH_TIMEOUT_MS = 3000;
const MAX_STAGED_FILENAME_LEN = 180;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED'
]);

const TRANSIENT_SOCKET_SUBSTRINGS = [
  'econnreset',
  'und_err_socket',
  'etimedout',
  'other side closed',
  'socket hang up'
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
  let cursor = err;
  for (let depth = 0; depth < 6 && cursor && typeof cursor === 'object'; depth += 1) {
    if (cursor.name === 'AbortError') return false;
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

function sanitizeFileName(raw, fallback = 'mega-staged.bin') {
  const base = path.basename(String(raw || '').trim());
  let cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;

  const rawExt = path.extname(cleaned);
  const hasValidExt = rawExt.length > 1 && rawExt.length <= 24 && rawExt.length < cleaned.length;
  let stem = hasValidExt ? cleaned.slice(0, -rawExt.length) : cleaned;
  const ext = hasValidExt ? rawExt.replace(/[. ]+$/g, '') : '';

  stem = stem.replace(/[. ]+$/g, '').trim();
  if (!stem) return fallback;

  if (isWindowsReservedName(stem)) {
    stem = `_${stem}`;
  }

  const maxStemLen = Math.max(1, MAX_STAGED_FILENAME_LEN - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/g, '').trim();
    if (!stem) return fallback;
    if (isWindowsReservedName(stem)) {
      stem = `_${stem.slice(0, Math.max(1, maxStemLen - 1))}`.replace(/[. ]+$/g, '').trim();
    }
  }

  cleaned = `${stem}${ext}`.replace(/[. ]+$/g, '').trim();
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

class MegaStageCoordinator {
  constructor(options = {}) {
    const rawTempRoot = options.tempRoot ? String(options.tempRoot) : os.tmpdir();
    this.tempRoot = path.resolve(rawTempRoot);
    this.stageRoot = path.join(this.tempRoot, STAGE_DIR_NAME);
    this.batchId = sanitizeSegment(options.batchId, `batch-${crypto.randomBytes(6).toString('hex')}`);
    this.batchDir = path.join(this.stageRoot, this.batchId);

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

    this._plans = new Map();
    this._planOrder = [];
    this._pendingRecoveryHosters = new Map();
    this._entrySeq = 0;
    this._activeFiles = 0;
    this._reservedDiskBytes = 0;
    this._budgetWaiters = [];
    this._activeDownloads = 0;
    this._downloadWaiters = [];
    this._downloadFactory = null;
    this._prefetchedFiles = 0;
    this._disposed = false;
  }

  setDownloadFactory(fn) {
    this._downloadFactory = typeof fn === 'function' ? fn : null;
  }

  kickPrefetch() {
    return this._schedulePrefetch();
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
      suggestedDirectConcurrency: ctx.suggestedDirectConcurrency
    });
  }

  registerFilePlan(canonicalKey, meta = {}, hosterList = []) {
    if (this._disposed) throw createAbortError('Stage coordinator disposed');
    const key = String(canonicalKey || '').trim();
    if (!key) throw new Error('MegaStageCoordinator: canonicalKey erforderlich');
    const hosters = Array.isArray(hosterList)
      ? hosterList.map(h => String(h || '').trim()).filter(Boolean)
      : [];

    const existing = this._plans.get(key);
    if (existing && existing.state !== 'cleaned' && existing.state !== 'failed') {
      for (const h of hosters) {
        incrementHosterCount(existing.remainingHosters, h, 1);
      }
      if (hosters.length > 0) {
        existing._hadRegisteredHosters = true;
      }
      if (meta && typeof meta === 'object') {
        if (meta.fileName && !existing.fileName) existing.fileName = sanitizeFileName(meta.fileName);
        if (Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0 && !existing.expectedBytes) {
          existing.expectedBytes = Number(meta.fileSize);
        }
        existing.meta = { ...existing.meta, ...meta };
      }
      if (this._downloadFactory && existing.state === 'planned' && existing.remainingHosters.size > 0) {
        this._schedulePrefetch();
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
      nodeId,
      fileName,
      expectedBytes,
      reservedBytes: 0,
      actualFileSize: expectedBytes,
      nodeDir,
      filePath,
      meta: { ...(meta || {}) },
      remainingHosters,
      _hadRegisteredHosters: remainingHosters.size > 0,
      _fileVerifiedOnDisk: false,
      wasPrefetched: false,
      state: 'planned',
      slotHeld: false,
      downloadPromise: null,
      downloadAbortController: null,
      activeCallers: 0,
      progressListeners: new Set(),
      result: null
    };
    this._plans.set(key, entry);
    this._ensureInPlanOrder(key);
    if (this._downloadFactory && entry.remainingHosters.size > 0) {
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

  _canAcquireBudget(neededBytes) {
    if (this._activeFiles >= this.maxConcurrentFiles) return false;
    if (this._activeFiles === 0) return true;
    return this._reservedDiskBytes + neededBytes <= this.maxDiskBytes;
  }

  _grantBudgetWaiterAt(index) {
    const [waiter] = this._budgetWaiters.splice(index, 1);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    this._activeFiles += 1;
    this._reservedDiskBytes += waiter.neededBytes;
    waiter.resolve();
  }

  _acquireBudget(neededBytes, signal, entry = null) {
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
    this._schedulePrefetch();
  }

  _pumpWaiters() {
    while (this._budgetWaiters.length > 0 && !this._disposed) {
      if (this._activeFiles >= this.maxConcurrentFiles) break;
      const head = this._budgetWaiters[0];
      if (this._canAcquireBudget(head.neededBytes)) {
        this._grantBudgetWaiterAt(0);
        continue;
      }
      if (head.skippedCount >= MAX_DISK_HOL_SKIPS) break;
      let granted = false;
      for (let i = 1; i < this._budgetWaiters.length; i += 1) {
        if (this._canAcquireBudget(this._budgetWaiters[i].neededBytes)) {
          head.skippedCount += 1;
          this._grantBudgetWaiterAt(i);
          granted = true;
          break;
        }
      }
      if (!granted) break;
    }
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
        signal,
        resolve,
        reject,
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
    });
  }

  _pumpDownloadWaiters() {
    while (this._activeDownloads < this.maxActiveMegaDownloads && this._downloadWaiters.length > 0 && !this._disposed) {
      let pickIdx = this._downloadWaiters.findIndex(w => w.entry && w.entry.activeCallers > 0);
      if (pickIdx === -1) pickIdx = 0;
      const [waiter] = this._downloadWaiters.splice(pickIdx, 1);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      this._activeDownloads += 1;
      waiter.resolve();
    }
  }

  _releaseDownloadSlot() {
    this._activeDownloads = Math.max(0, this._activeDownloads - 1);
    this._pumpDownloadWaiters();
    this._schedulePrefetch();
  }

  _countInFlightDownloads() {
    let count = 0;
    for (const entry of this._plans.values()) {
      if (entry.state === 'waiting-budget' || entry.state === 'waiting-download' || entry.state === 'downloading') {
        count += 1;
      }
    }
    return Math.max(count, this._activeDownloads);
  }

  _schedulePrefetch() {
    if (this._disposed || !this._downloadFactory) return 0;
    if (this._budgetWaiters.length > 0) return 0;

    let started = 0;
    let inFlight = this._countInFlightDownloads();
    let diskSkips = 0;

    for (let i = 0; i < this._planOrder.length; i += 1) {
      if (this._activeFiles >= this.maxConcurrentFiles) break;
      if (inFlight >= this.maxActiveMegaDownloads) break;
      const key = this._planOrder[i];
      const entry = this._plans.get(key);
      if (!entry || entry.state !== 'planned' || entry.downloadPromise) continue;
      if (entry.remainingHosters.size === 0) continue;
      if (!this._canAcquireBudget(entry.expectedBytes)) {
        diskSkips += 1;
        if (diskSkips > MAX_DISK_HOL_SKIPS) break;
        continue;
      }
      entry.wasPrefetched = true;
      const downloadFn = this._wrapDownloadFactory(entry);
      if (!downloadFn) break;
      entry.downloadPromise = this._startDownload(entry, downloadFn);
      entry.downloadPromise.catch(() => {});
      inFlight += 1;
      started += 1;
    }

    return started;
  }

  async _deleteEntryFiles(entry) {
    await safeRemovePath(entry.filePath, this.stageRoot);
    await safeRemovePath(`${entry.filePath}.part`, this.stageRoot);
    await safeRemovePath(`${entry.filePath}.rd.part`, this.stageRoot);
    await safeRemovePath(entry.nodeDir, this.stageRoot);
    await tryRemoveEmptyDir(this.batchDir, this.stageRoot);
  }

  async _startDownload(entry, downloadFn) {
    const neededBytes = entry.expectedBytes;
    const internalController = new AbortController();
    entry.downloadAbortController = internalController;
    entry.state = 'waiting-budget';
    let downloadSlotHeld = false;

    try {
      await this._acquireBudget(neededBytes, internalController.signal, entry);
      entry.slotHeld = true;
      entry.reservedBytes = neededBytes;
      entry.state = 'waiting-download';

      await this._acquireDownloadSlot(entry, internalController.signal);
      downloadSlotHeld = true;
      entry.state = 'downloading';

      try {
        await fsp.mkdir(entry.nodeDir, { recursive: true });

        const fanOutProgress = info => {
          for (const listener of entry.progressListeners) {
            try {
              listener(info);
            } catch {}
          }
        };

        let downloadRes;
        const maxFileAttempts = 2;
        for (let attempt = 1; attempt <= maxFileAttempts; attempt += 1) {
          try {
            downloadRes = await downloadFn(entry.filePath, {
              signal: internalController.signal,
              onProgress: fanOutProgress,
              meta: entry.meta,
              suggestedDirectConcurrency: this._getSuggestedDirectConcurrency()
            });
            break;
          } catch (err) {
            const canRetry = attempt < maxFileAttempts
              && !this._disposed
              && !internalController.signal.aborted
              && (entry.remainingHosters.size > 0 || entry.activeCallers > 0)
              && isTransientSocketError(err);
            if (!canRetry) throw err;
            await safeRemovePath(`${entry.filePath}.part`, this.stageRoot);
            await safeRemovePath(`${entry.filePath}.rd.part`, this.stageRoot);
            await safeRemovePath(entry.filePath, this.stageRoot);
            await sleepAbortable(this.fileRetryDelayMs, internalController.signal);
            await fsp.mkdir(entry.nodeDir, { recursive: true });
          }
        }

        const resolvedPath = (downloadRes && typeof downloadRes === 'object' && downloadRes.filePath)
          ? String(downloadRes.filePath)
          : entry.filePath;
        const rawActualSize = (downloadRes && typeof downloadRes === 'object' && Number.isFinite(Number(downloadRes.fileSize)))
          ? Number(downloadRes.fileSize)
          : entry.expectedBytes;
        let actualSize = Math.max(0, Number.isFinite(rawActualSize) ? rawActualSize : 0);

        try {
          const st = await fsp.stat(resolvedPath);
          if (st.isFile()) {
            actualSize = Math.max(0, Number(st.size) || 0);
            entry._fileVerifiedOnDisk = true;
          }
        } catch {}

        if (this._disposed || internalController.signal.aborted) {
          throw createAbortError(this._disposed ? 'Stage coordinator disposed' : 'Aborted');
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
        if (entry.wasPrefetched) {
          this._prefetchedFiles += 1;
        }
      } finally {
        if (downloadSlotHeld) {
          downloadSlotHeld = false;
          if (entry.state === 'ready') {
            this._releaseDownloadSlot();
          } else {
            this._activeDownloads = Math.max(0, this._activeDownloads - 1);
          }
        }
      }

      if (entry.remainingHosters.size === 0 && entry._hadRegisteredHosters) {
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
      if (this._plans.get(entry.canonicalKey) === entry) {
        this._plans.delete(entry.canonicalKey);
        this._removeFromPlanOrder(entry.canonicalKey);
      }
      if (!this._disposed && entry.remainingHosters.size > 0) {
        let target = this._pendingRecoveryHosters.get(entry.canonicalKey);
        if (!target) {
          target = new HosterRefCountMap();
          this._pendingRecoveryHosters.set(entry.canonicalKey, target);
        }
        for (const [h, count] of entry.remainingHosters.entries()) {
          incrementHosterCount(target, h, count);
        }
        entry.remainingHosters.clear();
      }
      if (!this._disposed) {
        this._pumpDownloadWaiters();
      }
      await this._deleteEntryFiles(entry);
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
    if (!entry || entry.state === 'cleaned' || entry.state === 'failed') {
      this.registerFilePlan(key, options.meta || {}, []);
      entry = this._plans.get(key);
    } else if (entry.remainingHosters.size > 0) {
      entry._hadRegisteredHosters = true;
    }

    if (entry.state === 'ready' && entry.result && entry.result.filePath) {
      if (!entry._fileVerifiedOnDisk) {
        return { ...entry.result };
      }
      let stillExists = false;
      try {
        const st = await fsp.stat(entry.result.filePath);
        stillExists = st.isFile();
      } catch {}
      if (this._disposed) throw createAbortError('Stage coordinator disposed');
      if (stillExists) {
        if (this._plans.get(key) === entry && entry.state === 'ready' && entry.result) {
          return { ...entry.result };
        }
      } else if (this._plans.get(key) === entry && entry.state === 'ready') {
        const preservedHosters = new HosterRefCountMap(entry.remainingHosters.entries());
        const preservedMeta = { ...entry.meta, ...(options.meta || {}) };
        await this._finalizeCleanup(entry);
        if (this._disposed) throw createAbortError('Stage coordinator disposed');
        if (preservedHosters.size > 0) {
          const existingNow = this._plans.get(key);
          if (existingNow && existingNow.state !== 'cleaned' && existingNow.state !== 'failed') {
            for (const [h, count] of preservedHosters.entries()) {
              incrementHosterCount(existingNow.remainingHosters, h, count);
            }
          } else {
            let pending = this._pendingRecoveryHosters.get(key);
            if (!pending) {
              pending = new HosterRefCountMap();
              this._pendingRecoveryHosters.set(key, pending);
            }
            for (const [h, count] of preservedHosters.entries()) {
              incrementHosterCount(pending, h, count);
            }
          }
        }
        const currentAfterCleanup = this._plans.get(key);
        if (!currentAfterCleanup || currentAfterCleanup.state === 'cleaned' || currentAfterCleanup.state === 'failed') {
          this.registerFilePlan(key, preservedMeta, []);
        }
      }
      entry = this._plans.get(key);
      if (!entry || entry.state === 'cleaned' || entry.state === 'failed') {
        this.registerFilePlan(key, options.meta || {}, []);
        entry = this._plans.get(key);
      } else if (entry.state === 'ready' && entry.result && entry.result.filePath) {
        return { ...entry.result };
      }
    }

    entry.activeCallers += 1;
    if (onProgress) entry.progressListeners.add(onProgress);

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
      } else if (entry.state === 'waiting-download') {
        this._pumpDownloadWaiters();
      }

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
      if (entry.activeCallers === 0 && entry.remainingHosters.size === 0 && entry.downloadAbortController && entry.state !== 'ready') {
        entry.downloadAbortController.abort();
      }
    }
  }

  async _finalizeCleanup(entry) {
    if (entry.state === 'cleaned') return false;
    entry.state = 'cleaned';
    entry.result = null;
    entry.downloadPromise = null;
    entry.downloadAbortController = null;
    entry.remainingHosters.clear();
    if (this._plans.get(entry.canonicalKey) === entry) {
      this._plans.delete(entry.canonicalKey);
      this._removeFromPlanOrder(entry.canonicalKey);
    }
    await this._deleteEntryFiles(entry);
    if (entry.slotHeld) {
      const releasedBytes = entry.reservedBytes;
      entry.slotHeld = false;
      entry.reservedBytes = 0;
      if (!this._disposed) {
        this._releaseBudget(releasedBytes);
      }
    }
    return true;
  }

  async releaseHoster(canonicalKey, hoster) {
    const key = String(canonicalKey || '').trim();
    const hosterKey = String(hoster || '').trim();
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

    const removed = hosterKey ? decrementHosterCount(entry.remainingHosters, hosterKey) : false;
    const remaining = entry.remainingHosters.size;

    if (remaining > 0) {
      return { released: removed, deleted: false, remaining };
    }

    if (entry.state === 'downloading' || entry.state === 'waiting-budget' || entry.state === 'waiting-download') {
      if (entry.downloadAbortController && entry.activeCallers === 0) {
        entry.downloadAbortController.abort();
      }
      return { released: removed, deleted: false, remaining: 0 };
    }

    const deleted = await this._finalizeCleanup(entry);
    return { released: removed || deleted, deleted, remaining: 0 };
  }

  getStats() {
    let readyFiles = 0;
    for (const entry of this._plans.values()) {
      if (entry.state === 'ready') readyFiles += 1;
    }
    return {
      batchId: this.batchId,
      stageRoot: this.stageRoot,
      batchDir: this.batchDir,
      activeFiles: this._activeFiles,
      queuedFiles: this._budgetWaiters.length,
      reservedDiskBytes: this._reservedDiskBytes,
      maxConcurrentFiles: this.maxConcurrentFiles,
      maxDiskBytes: this.maxDiskBytes,
      trackedPlans: this._plans.size,
      stagedFiles: this._activeFiles,
      readyFiles,
      activeDownloads: this._activeDownloads,
      maxActiveDownloads: this.maxActiveMegaDownloads,
      downloadQueuedFiles: this._downloadWaiters.length,
      prefetchedFiles: this._prefetchedFiles
    };
  }

  async cleanupBatch() {
    this._disposed = true;
    this._downloadFactory = null;
    this._pendingRecoveryHosters.clear();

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

    const pendingDownloads = [];
    for (const entry of this._plans.values()) {
      if (entry.downloadPromise) {
        pendingDownloads.push(entry.downloadPromise);
      }
      if (entry.downloadAbortController) {
        entry.downloadAbortController.abort();
      }
    }

    this._plans.clear();
    this._planOrder.length = 0;
    this._activeFiles = 0;
    this._activeDownloads = 0;
    this._reservedDiskBytes = 0;

    const drainTimeoutMs = Math.max(10, Math.floor(this.cleanupTimeoutMs * 0.5));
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
      await safeRemovePath(this.batchDir, this.stageRoot);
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
  DEFAULT_MAX_DISK_BYTES,
  DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS
};
