const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const { walkFolderAsync, isPartialTempFile } = require('./file-discovery');
const { normalizeAutomationSettings } = require('./automation-control');
const { isStagedSourceFile, isMegaStagePath } = require('./source-cleanup-policy');

const MAX_SEEN_FILES = 50000;
const BATCH_DEBOUNCE_MS = 200;
const BATCH_MAX_WAIT_MS = 1000;
const BATCH_MAX_SIZE = 100;
const STABILITY_POLL_MS = 500;
const STABILITY_MAX_ATTEMPTS = 7200;
const WATCHER_REBUILD_BASE_MS = 2000;
const WATCHER_REBUILD_MAX_MS = 60000;

class FolderMonitor extends EventEmitter {
  constructor({
    watch = chokidar.watch,
    walkFolder = walkFolderAsync,
    access = fs.promises.access,
    stat = fs.promises.stat,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    now = Date.now
  } = {}) {
    super();
    this._watch = watch;
    this._walkFolder = walkFolder;
    this._access = access;
    this._stat = stat;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._setInterval = setIntervalFn;
    this._clearInterval = clearIntervalFn;
    this._now = now;
    this._watcher = null;
    this._closingPromise = null;
    this._active = false;
    this._settings = null;
    this._seenFiles = new Set();
    this._batchBuffer = [];
    this._batchSeenReservations = new Set();
    this._batchTimer = null;
    this._batchFirstQueuedAt = null;
    this._stabilityWatchers = new Map();
    this._scanObservations = new Map();
    this._watcherHealthy = true;
    this._watcherRebuildTimer = null;
    this._watcherRebuildAttempts = 0;
    this._watchOptions = null;
    this._initialScopes = new Set();
    this._reconcileTimer = null;
    this._scanPromise = null;
    this._scanGeneration = null;
    this._followUpRequested = false;
    this._followUpOptions = null;
    this._paused = false;
    this._reachable = null;
    this._scanning = false;
    this._lastScanAt = null;
    this._lastScanTrigger = '';
    this._lastError = '';
    this._startedAt = null;
    this._nextReconcileAt = null;
    this._reconcileIntervalMs = 5 * 60 * 1000;
    this._generation = 0;
  }

  get running() {
    return !!(this._watcher || this._active);
  }

  start(settings) {
    return this._start(settings, false);
  }

  configure(settings) {
    const folderPath = String(settings?.folderPath || '').trim();
    if (!folderPath) throw new Error('Kein Ordnerpfad angegeben');
    const reconcileIntervalMinutes = normalizeAutomationSettings(settings).reconcileIntervalMinutes;
    const watcher = this._invalidateLifecycle(true);
    this._closeWatcher(watcher);
    this._seenFiles = new Set();
    this._settings = { ...settings, folderPath, reconcileIntervalMinutes };
    this._reachable = null;
    this._lastError = '';
    this._emitStatus(this._generation);
    return { includesExisting: false, paused: true };
  }

  stop() {
    return this._deactivate({ clearSeen: true, paused: false });
  }

  async testScan(settings) {
    if (!String(settings?.folderPath || '').trim()) {
      return this._result([], false, false, 'test', { error: 'Kein Ordnerpfad angegeben' });
    }
    const isolated = new FolderMonitor({
      access: this._access,
      stat: this._stat,
      walkFolder: this._walkFolder,
      now: this._now
    });
    isolated.configure({ ...settings });
    const result = await isolated.scan({ emitFiles: false, trigger: 'test' });
    if (!result.reachable) return { ...result, error: 'Ordner nicht erreichbar' };
    return result;
  }

  status() {
    return Object.freeze({
      running: this.running,
      paused: this._paused,
      reachable: this._reachable,
      scanning: this._scanning,
      folderPath: this._settings ? this._settings.folderPath : '',
      seenCount: this._seenFiles.size,
      startedAt: this._startedAt,
      lastScanAt: this._lastScanAt,
      nextReconcileAt: this._nextReconcileAt,
      lastScanTrigger: this._lastScanTrigger,
      error: this._lastError
    });
  }

  scan({ emitFiles = true, trigger = 'manual' } = {}) {
    const request = { emitFiles: !!emitFiles, trigger: String(trigger || 'manual') };
    const generation = this._generation;
    if (!request.emitFiles) return this._performDryScan(request, generation);
    if (this._paused) return Promise.resolve(this._cancelledResult(request.trigger));
    if (this._scanPromise && this._scanGeneration === generation) {
      this._followUpRequested = true;
      this._followUpOptions = { emitFiles: true, trigger: request.trigger };
      return this._scanPromise;
    }
    let promise;
    promise = this._runProductiveScans(request, generation).finally(() => {
      if (this._scanPromise === promise) {
        this._scanPromise = null;
        this._scanGeneration = null;
      }
    });
    this._scanPromise = promise;
    this._scanGeneration = generation;
    return promise;
  }

  async pause() {
    const changed = !!(this._active || this._watcher || this._reconcileTimer || this._batchTimer || this._scanPromise || !this._paused);
    const watcher = this._invalidateLifecycle(true);
    await this._closeWatcher(watcher);
    if (changed) this._emitStatus(this._generation);
  }

  async resume(settings = this._settings, options = {}) {
    if (!settings) throw new Error('Keine Ordnerkonfiguration vorhanden');
    this._start(settings, true);
    if (this._closingPromise) await this._closingPromise;
    if (options.reconcile === false) return { reconciled: false };
    return this.scan({ emitFiles: true, trigger: 'resume' });
  }

  _start(settings, preserveSeen) {
    this._deactivate({ clearSeen: !preserveSeen, paused: false });
    const folderPath = String(settings?.folderPath || '').trim();
    if (!folderPath) throw new Error('Kein Ordnerpfad angegeben');
    const reconcileIntervalMinutes = normalizeAutomationSettings(settings).reconcileIntervalMinutes;
    this._settings = { ...settings, folderPath, reconcileIntervalMinutes };
    this._paused = false;
    this._reachable = null;
    this._lastError = '';

    settings = this._settings;

    const scope = JSON.stringify([
      this._normalizePath(path.resolve(folderPath)),
      !!settings.recursive,
      String(settings.filterMode || 'include'),
      String(settings.extensions || '').trim().toLowerCase()
    ]);
    const includeInitial = !!settings.includeExisting && !this._initialScopes.has(scope);
    if (includeInitial) this._initialScopes.add(scope);

    const stabilityThreshold = this._stabilityThresholdMs(settings);
    const extensions = this._extensionSet(settings);
    const watchOptions = {
      persistent: true,
      ignoreInitial: !includeInitial,
      depth: settings.recursive ? undefined : 0,
      alwaysStat: true,
      ignorePermissionErrors: true,
      ignored: (targetPath, stats) => this._isIgnoredPath(targetPath)
        || (stats?.isFile?.() === true && !this._classifyPath(targetPath, settings, extensions).allowed),
      awaitWriteFinish: {
        stabilityThreshold,
        pollInterval: STABILITY_POLL_MS
      }
    };
    this._watchOptions = watchOptions;

    const generation = this._generation;
    const pendingClose = this._closingPromise;
    if (pendingClose) {
      this._active = true;
      pendingClose.then(() => {
        if (!this._acceptCallback(generation)) return;
        try {
          this._attachWatcher(folderPath, watchOptions, includeInitial, generation);
        } catch (error) {
          this._watcherHealthy = false;
          this._lastError = 'Ordnerüberwachung fehlgeschlagen';
          this._emitStatus(generation);
          this._emitEvent('error', [error], generation);
          this._scheduleWatcherRebuild(generation);
        }
      });
    } else {
      this._attachWatcher(folderPath, watchOptions, includeInitial, generation);
      this._active = true;
    }
    this._reconcileIntervalMs = reconcileIntervalMinutes * 60 * 1000;
    this._startedAt = this._now();
    this._nextReconcileAt = this._startedAt + this._reconcileIntervalMs;
    this._reconcileTimer = this._setInterval(
      () => this._reconcile(generation).catch((error) => this._publishBackgroundError(error, generation)),
      this._reconcileIntervalMs
    );
    this._emitStatus(generation);
    return { includesExisting: includeInitial };
  }

  _closeWatcher(watcher) {
    if (!watcher) return this._closingPromise || Promise.resolve();
    let closePromise;
    try {
      closePromise = Promise.resolve(watcher.close()).catch(() => {});
    } catch {
      closePromise = Promise.resolve();
    }
    const prior = this._closingPromise;
    const combined = (prior ? prior.then(() => closePromise) : closePromise).finally(() => {
      if (this._closingPromise === combined) this._closingPromise = null;
    });
    this._closingPromise = combined;
    return combined;
  }

  _attachWatcher(folderPath, watchOptions, includeInitial, generation) {
    const previousWatcher = this._watcher;
    if (previousWatcher) {
      this._watcher = null;
      this._closeWatcher(previousWatcher);
    }
    this._watcherHealthy = true;
    const watcher = this._watch(folderPath, watchOptions);
    this._watcher = watcher;
    watcher.once('ready', () => {
      if (!this._acceptCallback(generation) || this._watcher !== watcher) return;
      this._watcherHealthy = true;
      this._watcherRebuildAttempts = 0;
      if (includeInitial) this._emitEvent('initial-scan-complete', [], generation);
    });
    watcher.on('add', (filePath, stats) => {
      if (this._watcher === watcher) this._onNewFile(filePath, generation, stats);
    });
    watcher.on('change', (filePath, stats) => {
      if (!this._acceptCallback(generation) || this._watcher !== watcher) return;
      this._seenFiles.delete(this._normalizePath(filePath));
      this._onNewFile(filePath, generation, stats);
    });
    watcher.on('unlink', (filePath) => {
      if (!this._acceptCallback(generation) || this._watcher !== watcher) return;
      const normalized = this._normalizePath(filePath);
      this._seenFiles.delete(normalized);
      this._scanObservations.delete(normalized);
      this._cancelStabilityWatcher(normalized);
    });
    watcher.on('error', (error) => {
      if (!this._acceptCallback(generation) || this._watcher !== watcher) return;
      this._watcherHealthy = false;
      if (watcher._pendingWrites && typeof watcher._pendingWrites.clear === 'function') {
        try { watcher._pendingWrites.clear(); } catch {}
      }
      this._lastError = 'Ordnerüberwachung fehlgeschlagen';
      this._emitStatus(generation);
      this._emitEvent('error', [error], generation);
      this._scheduleWatcherRebuild(generation);
    });
  }

  _scheduleWatcherRebuild(generation) {
    if (!this._acceptCallback(generation) || !this._settings || this._watcherRebuildTimer) return;
    const delay = Math.min(WATCHER_REBUILD_MAX_MS, WATCHER_REBUILD_BASE_MS * (2 ** Math.min(5, this._watcherRebuildAttempts)));
    this._watcherRebuildAttempts += 1;
    this._watcherRebuildTimer = this._setTimeout(() => {
      this._watcherRebuildTimer = null;
      if (!this._acceptCallback(generation) || !this._settings) return;
      this._rebuildWatcher(generation);
    }, delay);
  }

  _rebuildWatcher(generation) {
    if (!this._acceptCallback(generation) || !this._settings || !this._watchOptions) return;
    if (this._watcherRebuildTimer) {
      this._clearTimeout(this._watcherRebuildTimer);
      this._watcherRebuildTimer = null;
    }
    const previousWatcher = this._watcher;
    if (previousWatcher) {
      this._watcher = null;
      this._closeWatcher(previousWatcher);
    }
    const pendingClose = this._closingPromise;
    const attach = () => {
      if (!this._acceptCallback(generation) || !this._settings || !this._watchOptions) return;
      try {
        this._attachWatcher(
          this._settings.folderPath,
          { ...this._watchOptions, ignoreInitial: true },
          false,
          generation
        );
      } catch {
        this._watcherHealthy = false;
        this._scheduleWatcherRebuild(generation);
      }
    };
    if (pendingClose) pendingClose.then(attach);
    else attach();
  }

  _deactivate({ clearSeen, paused }) {
    const changed = !!(
      this._active
      || this._watcher
      || this._reconcileTimer
      || this._batchTimer
      || this._batchBuffer.length
      || this._scanPromise
      || (clearSeen && this._seenFiles.size)
      || this._paused !== paused
    );
    const watcher = this._invalidateLifecycle(paused);
    const closePromise = this._closeWatcher(watcher);
    if (clearSeen) this._seenFiles = new Set();
    if (changed) this._emitStatus(this._generation);
    return closePromise;
  }

  _invalidateLifecycle(paused) {
    this._generation++;
    for (const normalized of this._batchSeenReservations) this._seenFiles.delete(normalized);
    this._batchSeenReservations.clear();
    this._paused = paused;
    this._startedAt = null;
    this._nextReconcileAt = null;
    this._scanning = false;
    this._followUpRequested = false;
    this._followUpOptions = null;
    this._scanPromise = null;
    this._scanGeneration = null;
    this._watcherHealthy = true;
    this._watcherRebuildAttempts = 0;
    if (this._watcherRebuildTimer) {
      this._clearTimeout(this._watcherRebuildTimer);
      this._watcherRebuildTimer = null;
    }
    for (const entry of this._stabilityWatchers.values()) {
      if (entry.timer) this._clearTimeout(entry.timer);
    }
    this._stabilityWatchers.clear();
    this._scanObservations.clear();
    const watcher = this._watcher;
    this._watcher = null;
    this._active = false;
    if (this._reconcileTimer) {
      this._clearInterval(this._reconcileTimer);
      this._reconcileTimer = null;
    }
    if (this._batchTimer) {
      this._clearTimeout(this._batchTimer);
      this._batchTimer = null;
    }
    this._batchFirstQueuedAt = null;
    this._batchBuffer = [];
    return watcher;
  }

  _cancelStabilityWatcher(normalized) {
    const existing = this._stabilityWatchers.get(normalized);
    if (!existing) return;
    if (existing.timer) this._clearTimeout(existing.timer);
    this._stabilityWatchers.delete(normalized);
  }

  _trackUnstableFile(filePath, generation, sample) {
    if (!this._acceptCallback(generation)) return;
    const normalized = this._normalizePath(filePath);
    this._cancelStabilityWatcher(normalized);
    const threshold = this._stabilityThresholdMs(this._settings);
    const pollMs = Math.min(STABILITY_POLL_MS, Math.max(100, Math.floor(threshold / 4)));
    const entry = {
      filePath,
      size: Number(sample?.size) || 0,
      mtimeMs: Number(sample?.mtimeMs) || 0,
      stableSince: this._now(),
      attempts: 0,
      timer: null
    };
    const scheduleNext = () => {
      entry.timer = this._setTimeout(async () => {
        entry.timer = null;
        if (!this._acceptCallback(generation) || this._stabilityWatchers.get(normalized) !== entry) return;
        entry.attempts += 1;
        if (entry.attempts > STABILITY_MAX_ATTEMPTS) {
          this._stabilityWatchers.delete(normalized);
          return;
        }
        let stat;
        try {
          stat = await this._stat(filePath);
        } catch (error) {
          if (!this._acceptCallback(generation) || this._stabilityWatchers.get(normalized) !== entry) return;
          if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            this._stabilityWatchers.delete(normalized);
            this._scanObservations.delete(normalized);
            return;
          }
          entry.stableSince = this._now();
          scheduleNext();
          return;
        }
        if (!this._acceptCallback(generation) || this._stabilityWatchers.get(normalized) !== entry) return;
        const curSize = Number(stat?.size) || 0;
        const curMtime = Number(stat?.mtimeMs) || 0;
        const now = this._now();
        if (curSize !== entry.size || curMtime !== entry.mtimeMs) {
          entry.size = curSize;
          entry.mtimeMs = curMtime;
          entry.stableSince = now;
          scheduleNext();
          return;
        }
        if ((now - entry.stableSince) < threshold || this._isRecentlyModified(curMtime, now, threshold)) {
          scheduleNext();
          return;
        }
        this._stabilityWatchers.delete(normalized);
        this._scanObservations.set(normalized, { size: curSize, mtimeMs: curMtime, observedAt: now });
        this._enqueueNewFile(filePath, generation);
      }, pollMs);
    };
    this._stabilityWatchers.set(normalized, entry);
    scheduleNext();
  }

  _onNewFile(filePath, generation, stats) {
    if (!this._acceptCallback(generation)) return;
    if (this._isIgnoredPath(filePath)) return;
    if (!this._classifyPath(filePath, this._settings).allowed) return;
    if (stats && typeof stats === 'object' && Number.isFinite(stats.mtimeMs)) {
      const threshold = this._stabilityThresholdMs(this._settings);
      const now = this._now();
      if (this._isRecentlyModified(stats.mtimeMs, now, threshold)) {
        this._trackUnstableFile(filePath, generation, { size: Number(stats.size) || 0, mtimeMs: stats.mtimeMs });
        return;
      }
    }
    this._enqueueNewFile(filePath, generation);
  }

  _enqueueNewFile(filePath, generation) {
    if (!this._acceptCallback(generation)) return;
    const normalized = this._normalizePath(filePath);
    const ownsSeenReservation = !!this._settings?.skipDuplicates && !this._seenFiles.has(normalized);
    if (!this._acceptPath(filePath)) return;
    if (ownsSeenReservation) this._batchSeenReservations.add(normalized);
    this._batchBuffer.push(filePath);
    const now = this._now();
    if (this._batchFirstQueuedAt === null) this._batchFirstQueuedAt = now;
    const elapsed = Math.max(0, now - this._batchFirstQueuedAt);
    if (this._batchBuffer.length >= BATCH_MAX_SIZE || elapsed >= BATCH_MAX_WAIT_MS) {
      if (this._batchTimer) {
        this._clearTimeout(this._batchTimer);
        this._batchTimer = null;
      }
      this._flushBatch(generation);
      return;
    }
    if (this._batchTimer) this._clearTimeout(this._batchTimer);
    const delay = Math.min(BATCH_DEBOUNCE_MS, Math.max(0, BATCH_MAX_WAIT_MS - elapsed));
    this._batchTimer = this._setTimeout(() => this._flushBatch(generation), delay);
  }

  _flushBatch(generation) {
    this._batchTimer = null;
    this._batchFirstQueuedAt = null;
    if (!this._acceptCallback(generation)) return;
    const files = this._batchBuffer.splice(0);
    if (files.length === 0) return;
    const dispatchSeenReservations = new Set();
    for (const emittedPath of files) {
      const emittedNormalized = this._normalizePath(emittedPath);
      if (this._batchSeenReservations.delete(emittedNormalized)) dispatchSeenReservations.add(emittedNormalized);
    }
    const listenerError = this._emitEvent('new-files', [files], generation);
    if (listenerError) {
      for (const emittedNormalized of dispatchSeenReservations) this._seenFiles.delete(emittedNormalized);
    }
    if (listenerError && this._acceptCallback(generation)) {
      this._lastError = 'Ordnerüberwachung fehlgeschlagen';
      this._emitStatus(generation);
    }
  }

  async _runProductiveScans(initialRequest, generation) {
    let request = initialRequest;
    let result = this._cancelledResult(request.trigger);
    do {
      this._followUpRequested = false;
      this._followUpOptions = null;
      result = await this._performProductiveScan(request, generation);
      if (!this._isCurrent(generation)) return this._cancelledResult(request.trigger);
      request = this._followUpOptions || request;
    } while (this._followUpRequested);
    return result;
  }

  async _performProductiveScan({ trigger }, generation) {
    if (!this._settings) throw new Error('Keine Ordnerkonfiguration vorhanden');
    if (!this._isCurrent(generation) || this._paused) return this._cancelledResult(trigger);
    const settings = this._settings;
    this._scanning = true;
    this._lastScanTrigger = trigger;
    const startListenerError = this._emitStatus(generation);
    if (startListenerError) return this._finishProductiveError(startListenerError, generation, trigger, this._reachable);
    const wasReachable = this._reachable;
    try {
      await this._access(settings.folderPath, fs.constants.R_OK);
    } catch {
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      this._reachable = false;
      this._lastScanAt = this._now();
      this._lastError = 'Ordner nicht erreichbar';
      this._scanning = false;
      this._emitStatus(generation);
      return this._result([], false, false, trigger, { error: this._lastError });
    }
    if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
    try {
      const { files, presentNormalized } = await this._discoverFiles(settings, generation, { productive: true });
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      if (trigger === 'interval' || trigger === 'reconnect') {
        this._pruneSeenFiles(presentNormalized);
      }
      if (files.length > 0) {
        const listenerError = this._emitEvent('new-files', [files], generation);
        if (listenerError) return this._finishProductiveError(listenerError, generation, trigger, true);
      }
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      if (wasReachable === false || !this._watcherHealthy) {
        this._rebuildWatcher(generation);
      }
      this._reachable = true;
      this._lastScanAt = this._now();
      this._lastError = '';
      this._scanning = false;
      const statusListenerError = this._emitStatus(generation);
      if (statusListenerError) return this._finishProductiveError(statusListenerError, generation, trigger, true);
      return this._result(files, true, wasReachable === false, trigger);
    } catch (error) {
      return this._finishProductiveError(error, generation, trigger, true);
    }
  }

  async _performDryScan({ trigger }, generation) {
    if (!this._settings) throw new Error('Keine Ordnerkonfiguration vorhanden');
    const settings = this._settings;
    try {
      await this._access(settings.folderPath, fs.constants.R_OK);
    } catch (error) {
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      return this._result([], false, false, trigger, { errorCode: this._scanErrorCode(error) });
    }
    if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
    try {
      const { files } = await this._discoverFiles(settings, generation, { productive: false });
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      return this._result(files, true, this._reachable === false, trigger);
    } catch (error) {
      if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
      return this._result([], true, false, trigger, { error: 'Ordnerscan fehlgeschlagen', errorCode: this._scanErrorCode(error) });
    }
  }

  _scanErrorCode(error) {
    const code = String(error?.code || '');
    return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE'].includes(code) ? code : '';
  }

  async _discoverFiles(settings, generation, { productive = false } = {}) {
    const discovered = await this._walkFolder(settings.folderPath, { recursive: !!settings.recursive });
    if (!this._isCurrent(generation)) return { files: [], presentNormalized: new Set() };
    const files = [];
    const presentNormalized = new Set();
    const threshold = this._stabilityThresholdMs(settings);
    for (const descriptor of discovered) {
      if (!this._isCurrent(generation)) return { files: [], presentNormalized: new Set() };
      if (!settings.recursive && this._isNestedPath(descriptor.path, settings.folderPath)) continue;
      if (this._isIgnoredPath(descriptor.path)) continue;
      const normalized = this._normalizePath(descriptor.path);
      presentNormalized.add(normalized);
      let size = Number(descriptor.size) || 0;
      let mtimeMs = 0;
      if (Number.isFinite(descriptor.mtimeMs)) {
        mtimeMs = descriptor.mtimeMs;
      } else {
        try {
          const st = await this._stat(descriptor.path);
          mtimeMs = Number(st?.mtimeMs) || 0;
          if (Number.isFinite(st?.size)) size = st.size;
        } catch (error) {
          if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            presentNormalized.delete(normalized);
            continue;
          }
        }
      }
      if (!this._isCurrent(generation)) return { files: [], presentNormalized: new Set() };
      const classification = this._classifyPath(descriptor.path, settings);
      if (productive) {
        if (this._hasPendingWatcherWrite(descriptor.path) || this._stabilityWatchers.has(normalized)) continue;
        const previous = this._scanObservations.get(normalized);
        const now = this._now();
        const changed = Boolean(previous && (previous.size !== size || previous.mtimeMs !== mtimeMs));
        const recent = this._isRecentlyModified(mtimeMs, now, threshold);
        this._scanObservations.set(normalized, { size, mtimeMs, observedAt: now });
        if (changed || recent) {
          if (classification.allowed) {
            this._trackUnstableFile(descriptor.path, generation, { size, mtimeMs });
          }
          continue;
        }
      }
      files.push(Object.freeze({
        path: descriptor.path,
        name: descriptor.name || path.basename(descriptor.path),
        size,
        mtimeMs,
        filterMatched: classification.allowed,
        filterReason: classification.reason
      }));
    }
    if (productive) {
      for (const key of this._scanObservations.keys()) {
        if (!presentNormalized.has(key)) this._scanObservations.delete(key);
      }
      while (this._scanObservations.size > MAX_SEEN_FILES) {
        const oldest = this._scanObservations.keys().next().value;
        if (oldest === undefined) break;
        this._scanObservations.delete(oldest);
      }
    }
    return { files, presentNormalized };
  }

  _pruneSeenFiles(presentNormalized) {
    for (const normalized of this._seenFiles) {
      if (presentNormalized.has(normalized)) continue;
      if (this._batchSeenReservations.has(normalized)) continue;
      if (this._stabilityWatchers.has(normalized)) continue;
      this._seenFiles.delete(normalized);
    }
  }

  _finishProductiveError(error, generation, trigger, reachable) {
    if (!this._isCurrent(generation)) return this._cancelledResult(trigger);
    this._reachable = reachable;
    this._lastScanAt = this._now();
    this._lastError = 'Ordnerscan fehlgeschlagen';
    this._scanning = false;
    this._emitStatus(generation);
    return this._result([], reachable === true, false, trigger, { error: this._lastError });
  }

  async _reconcile(generation) {
    if (!this._acceptCallback(generation)) return;
    this._nextReconcileAt = this._now() + this._reconcileIntervalMs;
    const trigger = this._reachable === false ? 'reconnect' : 'interval';
    await this.scan({ emitFiles: true, trigger });
  }

  _publishBackgroundError(error, generation) {
    if (!this._acceptCallback(generation)) return;
    this._lastScanAt = this._now();
    this._lastError = 'Ordnerscan fehlgeschlagen';
    this._scanning = false;
    this._emitStatus(generation);
  }

  _extensionSet(settings) {
    return new Set(String(settings?.extensions || '')
      .split(',')
      .map((extension) => extension.trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean));
  }

  _stabilityThresholdMs(settings) {
    const parsed = Number(settings?.delaySec);
    const delaySec = Number.isFinite(parsed) && parsed > 0 ? Math.min(3600, parsed) : 3;
    return Math.max(1000, Math.round(delaySec * 1000));
  }

  _isRecentlyModified(mtimeMs, now, threshold) {
    if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return false;
    const age = now - mtimeMs;
    return age >= -5000 && age < threshold;
  }

  _hasPendingWatcherWrite(filePath) {
    const pendingWrites = this._watcher?._pendingWrites;
    if (!(pendingWrites instanceof Map) || pendingWrites.size === 0) return false;
    if (pendingWrites.has(filePath)) return true;
    const normalized = this._normalizePath(filePath);
    for (const key of pendingWrites.keys()) {
      if (this._normalizePath(key) === normalized) return true;
    }
    return false;
  }

  _isIgnoredPath(filePath) {
    return isStagedSourceFile(filePath) || isMegaStagePath(filePath) || isPartialTempFile(filePath);
  }

  _classifyPath(filePath, settings, extensions = this._extensionSet(settings)) {
    if (extensions.size === 0) return Object.freeze({ allowed: true, reason: 'matched' });
    const extension = path.extname(filePath).replace(/^\./, '').toLowerCase();
    const matches = extensions.has(extension);
    const allowed = settings?.filterMode === 'exclude' ? !matches : matches;
    return Object.freeze({ allowed, reason: allowed ? 'matched' : 'extension' });
  }

  _acceptPath(filePath) {
    if (!this._settings?.skipDuplicates) return true;
    const normalized = this._normalizePath(filePath);
    if (this._seenFiles.has(normalized)) return false;
    this._seenFiles.add(normalized);
    while (this._seenFiles.size > MAX_SEEN_FILES) {
      const oldest = this._seenFiles.values().next().value;
      if (oldest === undefined) break;
      this._seenFiles.delete(oldest);
    }
    return true;
  }

  _stripExtendedPrefix(value) {
    const text = String(value || '').trim();
    const uncMatch = text.match(/^[\\/]{2}\?[\\/]UNC[\\/]/i);
    if (uncMatch) return `//${text.slice(uncMatch[0].length)}`;
    const driveMatch = text.match(/^[\\/]{2}\?[\\/](?=[A-Za-z]:[\\/])/);
    if (driveMatch) return text.slice(driveMatch[0].length);
    return text;
  }

  _normalizePath(filePath) {
    const stripped = this._stripExtendedPrefix(filePath);
    if (!stripped) return '';
    const converted = stripped.replace(/\\/g, '/');
    const isUnc = converted.startsWith('//');
    const body = (isUnc ? converted.slice(2) : converted).replace(/\/+/g, '/');
    let normalized = isUnc ? `//${body.replace(/^\/+/, '')}` : body;
    if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
      normalized = normalized.replace(/\/+$/, '');
    }
    return normalized.toLowerCase();
  }

  _isNestedPath(filePath, folderPath) {
    const cleanFile = this._normalizePath(filePath);
    const cleanFolder = this._normalizePath(folderPath);
    if (cleanFile && cleanFolder) {
      const prefix = cleanFolder.endsWith('/') ? cleanFolder : `${cleanFolder}/`;
      if (cleanFile.startsWith(prefix)) {
        return cleanFile.slice(prefix.length).includes('/');
      }
    }
    const relativePath = path.relative(this._stripExtendedPrefix(folderPath), this._stripExtendedPrefix(filePath));
    return relativePath.split(/[\\/]/).length > 1;
  }

  _acceptCallback(generation) {
    return this._isCurrent(generation) && !this._paused;
  }

  _isCurrent(generation) {
    return this._generation === generation;
  }

  _emitStatus(generation) {
    if (!this._isCurrent(generation)) return null;
    return this._emitEvent('status', [this.status()], generation);
  }

  _emitEvent(eventName, args, generation) {
    let firstError = null;
    for (const listener of this.rawListeners(eventName)) {
      if (!this._isCurrent(generation)) break;
      try {
        listener.apply(this, args);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
    return firstError;
  }

  _result(files, reachable, reconnected, trigger, extra = {}) {
    return Object.freeze({
      files: Object.freeze(files),
      reachable,
      reconnected,
      trigger,
      ...extra
    });
  }

  _cancelledResult(trigger) {
    return this._result([], this._reachable === true, false, trigger, { cancelled: true });
  }
}

module.exports = FolderMonitor;
