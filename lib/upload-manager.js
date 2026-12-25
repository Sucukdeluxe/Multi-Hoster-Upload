const { EventEmitter, setMaxListeners } = require('events');
const os = require('os');
const path = require('path');
const { assertUploadConfirmation } = require('./upload-confirmation');
const fs = require('fs');
const crypto = require('crypto');
const { uploadFile, prefetchBaseline } = require('./hosters');
const VidmolyUploader = require('./vidmoly-upload');
const VoeUploader = require('./voe-upload');
const DoodstreamUploader = require('./doodstream-upload');
const ClouddropUploader = require('./clouddrop-upload');
const Semaphore = require('./semaphore');
const Throttle = require('./throttle');
const { runtimePerformance } = require('./performance-monitor');
const { statUploadFile } = require('./upload-file-io');
const { getUploadDiskReads } = require('./upload-worker-host');
const { probeFileHead } = require('./file-probe');
const { normalizeFailureDetails } = require('./upload-diagnostics');
const { classifyAccountFailure, selectFallbackAccount, isStorageExhaustedMessage } = require('./account-rotation');
const { selectUploadAuth } = require('./account-auth');
const { redactMegaUrl } = require('./mega-metadata');
const { MegaSmartProxyManager } = require('./mega-smart-proxy');
const { downloadMegaFileToPath, prewarmMegaDownloadUrls } = require('./mega-downloader');
const { deriveVoeApiKey, submitVoeRemoteUpload, createVoeRemotePoller, waitForVoeEncodingReady } = require('./voe-remote-upload');
const { submitByseRemoteUpload, pollByseRemoteUpload } = require('./byse-remote-upload');
const { MegaStageCoordinator } = require('./mega-stage-coordinator');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('./http-error-utils');
const {
  collectSecretValues,
  compileRedactor,
  REDACTED,
  REDACTED_PROXY_URL
} = require('./support-bundle');

const DEFAULT_SETTINGS = {
  retries: 3,
  maxSpeedKbs: 0,
  parallelCount: 2,
  restartBelowKbs: 0,
  timeIntervalSec: 0,
  maxSizeMb: 0,
  sizeMemoEnabled: true
};
const VIDMOLY_SESSION_TTL_MS = 30 * 60 * 1000;
const VIDMOLY_SESSION_MAX_ENTRIES = 64;
const VOE_SESSION_TTL_MS = 20 * 60 * 1000;
const VOE_SESSION_MAX_ENTRIES = 64;
const LOGIN_TIMEOUT_MS = 45000;
const MAX_LOCAL_FILE_LEAD = 4;
const LOCAL_LEAD_RECHECK_MS = 250;
const LOCAL_LEAD_HANDOFF_GRACE_MS = 50;
const LOCAL_LEAD_PEER_STALL_MS = 30_000;
const MEGA_STAGE_GATE_MIN_LIMIT = 16;
const GIB = 1024 * 1024 * 1024;

function resolveMaxActiveLocalFiles(optionValue, configValue, envValue = process.env.MHU_MAX_ACTIVE_LOCAL_FILES, totalMemBytes = os.totalmem()) {
  if (optionValue === false || optionValue === null || optionValue === 0) return 0;
  if (optionValue !== undefined) {
    const numeric = Number(optionValue);
    if (Number.isFinite(numeric) && numeric >= 1) return Math.floor(numeric);
  }
  if (configValue !== undefined && configValue !== null && configValue !== '') {
    const numeric = Number(configValue);
    if (Number.isFinite(numeric) && numeric >= 1) return Math.floor(numeric);
  }
  if (envValue !== undefined && envValue !== null && envValue !== '') {
    const numeric = Number(envValue);
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return 0;
      return Math.floor(numeric);
    }
  }
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 16 * GIB) return 3;
  if (totalMemBytes <= 24 * GIB) return 4;
  if (totalMemBytes <= 48 * GIB) return 6;
  return 8;
}

function normalizePositiveLimit(value, fallback = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) return fallback;
  return Math.max(1, Math.floor(numeric));
}

const CANCEL_BATCH_SIZE = 64;
const pendingCancellations = [];
let cancellationCursor = 0;

function flushCancellations() {
  const end = Math.min(pendingCancellations.length, cancellationCursor + CANCEL_BATCH_SIZE);
  while (cancellationCursor < end) {
    const reject = pendingCancellations[cancellationCursor];
    pendingCancellations[cancellationCursor++] = null;
    reject(new Error('Aborted'));
  }
  if (cancellationCursor < pendingCancellations.length) {
    setImmediate(flushCancellations);
  } else {
    cancellationCursor = 0;
    pendingCancellations.length = 0;
  }
}

function cancelAdmission(reject) {
  if (pendingCancellations.push(reject) === 1) setImmediate(flushCancellations);
}

class PrioritySemaphore extends Semaphore {
  constructor(limit, options = {}) {
    super(limit);
    this._selectNext = typeof options.selectNext === 'function' ? options.selectNext : null;
    this._canAdmitNow = typeof options.canAdmitNow === 'function' ? options.canAdmitNow : null;
    this._onAdmit = typeof options.onAdmit === 'function' ? options.onAdmit : null;
    this._recheckMs = Number.isFinite(options.recheckMs) && options.recheckMs > 0
      ? options.recheckMs
      : LOCAL_LEAD_RECHECK_MS;
    this._recheckTimer = null;
  }

  acquire(signal, meta = null) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Aborted'));
        return;
      }

      if (this.active < this.limit && this.queue.size === 0 && (!this._canAdmitNow || this._canAdmitNow(meta))) {
        this.active++;
        if (this._onAdmit) this._onAdmit(meta);
        resolve();
        return;
      }

      const entry = { resolve, reject, meta };
      this.queue.add(entry);

      if (signal) {
        entry.signal = signal;
        entry.onAbort = () => {
          if (this.queue.delete(entry)) {
            if (this.queue.size === 0) this._clearRecheckTimer();
            cancelAdmission(reject);
          }
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }

      this.pump();
    });
  }

  _clearRecheckTimer() {
    if (this._recheckTimer !== null) {
      clearTimeout(this._recheckTimer);
      this._recheckTimer = null;
    }
  }

  _scheduleRecheck() {
    if (this._recheckTimer !== null || this.queue.size === 0 || this.active >= this.limit) return;
    this._recheckTimer = setTimeout(() => {
      this._recheckTimer = null;
      this.pump();
    }, this._recheckMs);
    if (typeof this._recheckTimer.unref === 'function') this._recheckTimer.unref();
  }

  _dequeue() {
    if (this.queue.size === 0) return null;
    const entry = this._selectNext ? this._selectNext(this.queue) : this.queue.values().next().value;
    if (!entry) return null;
    this.queue.delete(entry);
    return entry;
  }

  pump() {
    while (this.active < this.limit && this.queue.size > 0) {
      const entry = this._dequeue();
      if (!entry) {
        this._scheduleRecheck();
        return;
      }
      this._cleanupEntry(entry);
      this.active++;
      if (this._onAdmit) this._onAdmit(entry.meta);
      entry.resolve();
    }
    if (this.queue.size === 0 || this.active >= this.limit) {
      this._clearRecheckTimer();
    }
  }

  release() {
    if (this.active <= 0) return;
    this.active--;
    this.pump();
  }

  updateLimit(newLimit) {
    this.limit = normalizePositiveLimit(newLimit, 1);
    this.pump();
  }

  dispose() {
    this._clearRecheckTimer();
  }
}

class MegaStageGate {
  constructor(limit) {
    this.limit = normalizePositiveLimit(limit, MEGA_STAGE_GATE_MIN_LIMIT);
    this.active = 0;
    this.waiters = new Set();
  }

  get pending() {
    return this.waiters.size;
  }

  acquire(signal, canonicalKey = '', isReadyFn = null) {
    if (signal && signal.aborted) {
      return Promise.reject(new Error('Aborted'));
    }
    if (typeof isReadyFn === 'function' && isReadyFn()) {
      return Promise.resolve({ bypassed: true, release: () => {} });
    }
    if (this.active < this.limit && this.waiters.size === 0) {
      this.active += 1;
      return Promise.resolve({ bypassed: false, release: this._createReleaser() });
    }
    return new Promise((resolve, reject) => {
      const entry = {
        canonicalKey: String(canonicalKey || ''),
        isReadyFn,
        resolve,
        reject,
        signal: null,
        onAbort: null
      };
      this.waiters.add(entry);
      if (signal) {
        entry.signal = signal;
        entry.onAbort = () => {
          if (this.waiters.delete(entry)) cancelAdmission(reject);
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.pump();
    });
  }

  _cleanupEntry(entry) {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  _createReleaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.active > 0) this.active -= 1;
      this.pump();
    };
  }

  wakeReadyKey(canonicalKey) {
    if (!canonicalKey || this.waiters.size === 0) return;
    for (const entry of Array.from(this.waiters)) {
      if (entry.canonicalKey === canonicalKey) {
        this.waiters.delete(entry);
        this._cleanupEntry(entry);
        entry.resolve({ bypassed: true, release: () => {} });
      }
    }
  }

  pump() {
    if (this.waiters.size === 0) return;
    for (const entry of Array.from(this.waiters)) {
      if (typeof entry.isReadyFn === 'function' && entry.isReadyFn()) {
        this.waiters.delete(entry);
        this._cleanupEntry(entry);
        entry.resolve({ bypassed: true, release: () => {} });
      }
    }
    while (this.active < this.limit && this.waiters.size > 0) {
      const first = this.waiters.values().next();
      if (first.done) break;
      const entry = first.value;
      this.waiters.delete(entry);
      this._cleanupEntry(entry);
      this.active += 1;
      entry.resolve({ bypassed: false, release: this._createReleaser() });
    }
  }

  updateLimit(newLimit) {
    this.limit = normalizePositiveLimit(newLimit, MEGA_STAGE_GATE_MIN_LIMIT);
    this.pump();
  }
}

class UploadManager extends EventEmitter {
  constructor(hosterSettings, globalSettings, accountPools, options = {}) {
    super();
    this.acquireDoodstreamSession = options.acquireDoodstreamSession || null;
    this.invalidateDoodstreamSession = typeof options.invalidateDoodstreamSession === 'function'
      ? options.invalidateDoodstreamSession
      : null;
    this._uploadFile = typeof options.uploadFile === 'function' ? options.uploadFile : uploadFile;
    this._prefetchBaseline = typeof options.prefetchBaseline === 'function' ? options.prefetchBaseline : prefetchBaseline;
    this._VoeUploaderClass = typeof options.VoeUploader === 'function' ? options.VoeUploader : VoeUploader;
    this.checkByseStorage = typeof options.checkByseStorage === 'function' ? options.checkByseStorage : null;
    this.clearByseStorageCache = typeof options.clearByseStorageCache === 'function' ? options.clearByseStorageCache : null;
    this.checkVoeStorage = typeof options.checkVoeStorage === 'function' ? options.checkVoeStorage : null;
    this.clearVoeStorageCache = typeof options.clearVoeStorageCache === 'function' ? options.clearVoeStorageCache : null;
    const defaultPrewarmMega = !options.downloadMegaFileToPath && typeof prewarmMegaDownloadUrls === 'function'
      ? prewarmMegaDownloadUrls
      : null;
    this._megaOptions = {
      stageCoordinator: options.megaStageCoordinator || null,
      proxyManager: options.megaProxyManager || null,
      keepProxyWarm: options.keepMegaProxyWarm === true,
      downloadMegaFileToPath: options.downloadMegaFileToPath || downloadMegaFileToPath,
      prewarmMegaDownloadUrls: typeof options.prewarmMegaDownloadUrls === 'function'
        ? options.prewarmMegaDownloadUrls
        : defaultPrewarmMega,
      deriveVoeApiKey: options.deriveVoeApiKey || deriveVoeApiKey,
      submitVoeRemoteUpload: options.submitVoeRemoteUpload || submitVoeRemoteUpload,
      createVoeRemotePoller: options.createVoeRemotePoller || createVoeRemotePoller,
      waitForVoeEncodingReady: options.waitForVoeEncodingReady || waitForVoeEncodingReady,
      submitByseRemoteUpload: options.submitByseRemoteUpload || submitByseRemoteUpload,
      pollByseRemoteUpload: options.pollByseRemoteUpload || pollByseRemoteUpload
    };
    this._megaStageCoordinator = null;
    this._ownsMegaStageCoordinator = false;
    this._megaProxyManager = null;
    this._ownsMegaProxyManager = false;
    this._megaProxyConfigKey = '';
    this._megaStageTasks = new Map();
    this._megaStageLeaders = new Map();
    this._lastPoolHealthyDisplay = 0;
    this._lastPoolHealthyUpdateMs = 0;
    this._voeRemotePoller = null;
    this._voeChainMap = new Map();
    this._batchId = '';
    this.hosterSettings = hosterSettings || {};
    this.globalSettings = globalSettings || {};
    this.accountPools = accountPools || {};
    this._managedPoolHosters = new Set(
      Object.keys(this.accountPools).filter(h => Array.isArray(this.accountPools[h]))
    );
    this._proxyManagerUses = new Map();
    this._retiredProxyManagers = new Set();
    this.semaphores = {};
    this.globalSemaphore = null;
    this._megaStageGates = {};
    this._maxLocalFileLead = options.maxLocalFileLead === false || options.maxLocalFileLead === null
      ? 0
      : (Number.isFinite(Number(options.maxLocalFileLead)) && Number(options.maxLocalFileLead) >= 0
        ? Math.floor(Number(options.maxLocalFileLead))
        : MAX_LOCAL_FILE_LEAD);
    this._maxActiveLocalFilesOption = options.maxActiveLocalFiles;
    this._totalMemBytesOverride = Number.isFinite(Number(options.totalMemBytes)) && Number(options.totalMemBytes) > 0
      ? Number(options.totalMemBytes)
      : null;
    this._maxActiveLocalFiles = resolveMaxActiveLocalFiles(
      this._maxActiveLocalFilesOption,
      this.globalSettings?.maxActiveLocalFiles,
      process.env.MHU_MAX_ACTIVE_LOCAL_FILES,
      this._totalMemBytesOverride ?? os.totalmem()
    );
    this._localLeadRecheckMs = Number.isFinite(Number(options.localLeadRecheckMs)) && Number(options.localLeadRecheckMs) > 0
      ? Math.floor(Number(options.localLeadRecheckMs))
      : LOCAL_LEAD_RECHECK_MS;
    this._localLeadPeerStallMs = Number.isFinite(Number(options.localLeadPeerStallMs)) && Number(options.localLeadPeerStallMs) > 0
      ? Math.floor(Number(options.localLeadPeerStallMs))
      : LOCAL_LEAD_PEER_STALL_MS;
    this._megaStageGateLimitOverride = Number.isFinite(Number(options.megaStageConcurrencyLimit)) && Number(options.megaStageConcurrencyLimit) >= 1
      ? Math.floor(Number(options.megaStageConcurrencyLimit))
      : 0;
    this._activeLocalFileRefs = new Map();
    this._activeLocalUploadsByHoster = new Map();
    this._activeLocalTokens = new Set();
    this._activeLocalTokensByFile = new Map();
    this._activeLocalTokensByHoster = new Map();
    this._localHosterLastActivityAt = new Map();
    this._localHosterLastCompleteAt = new Map();
    this._localFileOrder = new Map();
    this._localFileOrderSeq = 0;
    this._localFileJobCounts = new Map();
    this._unfinishedLocalFilesByHoster = new Map();
    this._localTaskRegistrations = new WeakMap();
    this.abortController = new AbortController();
    this.queueAdmissionAbortController = new AbortController();
    this._unlimitSignalListeners(this.abortController.signal);
    this._unlimitSignalListeners(this.queueAdmissionAbortController.signal);
    this.queueAdmissionPending = 0;
    this.queueAdmissionWaiters = [];
    this.running = false;
    this._hasStartedBatch = false;
    this._acceptingAdditionalJobs = true;
    this.stopAfterActive = false;
    this.statsInterval = null;
    this.startTime = 0;
    this.activeJobs = new Map();
    this.jobAbortControllers = new Map();
    this._batchJobIds = new Set();
    this._activeJobPromises = new Set();
    this._jobPromisesById = new Map();
    this._pendingReplacements = new Map();
    this._plannedStagedTasks = new WeakSet();
    this.cancelledJobIds = new Set();
    this.pendingCancelledJobIds = new Set();
    this.pendingCancelAll = false;
    this._shutdownAbort = false;
    this.sessionBytes = 0;
    this.transferredBytes = 0;
    this._pendingStatTransferBytes = new Map();
    this._transientErrorTotal = 0;
    this.lastStartTime = {};
    this.intervalLocks = {};
    this.globalThrottle = new Throttle(Number(this.globalSettings.globalMaxSpeedKbs || 0) * 1000);
    this._speedLimitListeners = new Set();
    this._failedAccounts = new Map();
    this._accountOverrides = new Map();
    this._fallbackCursors = new Map();
    this._suspectSizeMemo = new Map();
    this._suspectGoodAccounts = new Map();
    this._doodDerivedApiKeys = new Map();
    this._doodDerivedApiKeyInFlight = new Map();
    this._vidmolySessionCache = new Map();
    this._vidmolyLoginInFlight = new Map();
    this._vidmolyClaimedCodes = new Map();
    this._vidmolyUnconfirmedStreaks = new Map();
    this._voeSessionCache = new Map();
    this._voeLoginInFlight = new Map();
    this._baselineCache = new Map();
    this._baselineSets = new Map();
    this._pendingBaselineCodes = new Map();
    this._debugLogRedactor = null;
    this._debugLogSecretRevision = 1;
    this._debugLogRedactorRevision = 0;
    this._debugLogRedactorGlobalRef = null;
    this._debugLogRedactorHosterRef = null;
    this._debugLogRedactorPoolsRef = null;
  }

  get _additionalPromises() {
    return Array.from(this._activeJobPromises);
  }

  set _additionalPromises(value) {
    if (Array.isArray(value) && value.length === 0) {
      this._activeJobPromises.clear();
    }
  }

  _unlimitSignalListeners(signal) {
    if (!signal || typeof setMaxListeners !== 'function') return;
    try { setMaxListeners(0, signal); } catch {}
  }

  _trackJobPromise(promise) {
    this._activeJobPromises.add(promise);
    promise.finally(() => {
      this._activeJobPromises.delete(promise);
    }).catch(() => {});
    return promise;
  }

  _raceWithSignal(promise, signal, timeoutMs = 0, timeoutMessage = 'Zeitüberschreitung') {
    const target = Promise.resolve(promise);
    if (!signal && !(timeoutMs > 0)) return target;
    if (signal && signal.aborted) {
      target.catch(() => {});
      return Promise.reject(new Error('Aborted'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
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
        target.catch(() => {});
        reject(new Error('Aborted'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          target.catch(() => {});
          const err = new Error(timeoutMessage);
          err.transientNetwork = true;
          reject(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      target.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  _isPoolManaged(hoster) {
    return Boolean(hoster && (Array.isArray(this.accountPools?.[hoster]) || this._managedPoolHosters.has(hoster)));
  }

  _getLiveAccount(hoster, accountId) {
    if (!hoster || !accountId) return null;
    const pool = this.accountPools && Array.isArray(this.accountPools[hoster]) ? this.accountPools[hoster] : [];
    return pool.find(acc => acc && acc.id === accountId && acc.enabled !== false) || null;
  }

  _accountCredSignature(account) {
    if (!account || typeof account !== 'object') return '';
    return `${account.authType || ''}\0${account.username || ''}\0${account.password || ''}\0${account.apiKey || ''}`;
  }

  _invalidateDoodstreamSession(task) {
    if (!this.invalidateDoodstreamSession || !task || !task.username) return;
    try { this.invalidateDoodstreamSession(task); } catch {}
  }

  _pruneAccountOverridesAgainstPools() {
    for (const [hoster, override] of Array.from(this._accountOverrides.entries())) {
      if (!this._isPoolManaged(hoster)) continue;
      const live = override && override.id ? this._getLiveAccount(hoster, override.id) : null;
      if (!live) {
        this._accountOverrides.delete(hoster);
      } else if (live !== override) {
        this._accountOverrides.set(hoster, live);
      }
    }
  }

  updateAccountPools(accountPools) {
    if (!accountPools || typeof accountPools !== 'object') return;
    const prevPools = this.accountPools || {};
    const hosters = new Set([...Object.keys(prevPools), ...Object.keys(accountPools)]);
    for (const hoster of hosters) {
      if (Array.isArray(prevPools[hoster]) || Array.isArray(accountPools[hoster])) {
        this._managedPoolHosters.add(hoster);
      }
      const prevList = Array.isArray(prevPools[hoster]) ? prevPools[hoster] : [];
      const nextList = Array.isArray(accountPools[hoster]) ? accountPools[hoster] : [];
      const nextById = new Map();
      for (const acc of nextList) {
        if (acc && acc.id) nextById.set(acc.id, acc);
      }
      for (const prevAcc of prevList) {
        if (!prevAcc || !prevAcc.id) continue;
        const nextAcc = nextById.get(prevAcc.id);
        const removedOrDisabled = !nextAcc || nextAcc.enabled === false;
        const credsChanged = !removedOrDisabled && this._accountCredSignature(prevAcc) !== this._accountCredSignature(nextAcc);
        if (removedOrDisabled || credsChanged) {
          this._clearStorageCacheForAccount(hoster, prevAcc.id);
          if (hoster === 'vidmoly.me') {
            this._clearVidmolySessionCache({ accountId: prevAcc.id, username: prevAcc.username });
          } else if (hoster === 'doodstream.com') {
            this._clearDoodDerivedApiKey({ accountId: prevAcc.id, username: prevAcc.username });
            this._invalidateDoodstreamSession(prevAcc);
          }
        }
        if (credsChanged) {
          this._failedAccounts.delete(`${hoster}:${prevAcc.id}`);
          this._suspectSizeMemo.delete(`${hoster}:${prevAcc.id}`);
        }
      }
    }
    this.accountPools = accountPools;
    this._pruneAccountOverridesAgainstPools();
    this._bumpDebugLogSecretRevision();
  }

  replaceAccountPools(accountPools) {
    this.accountPools = accountPools && typeof accountPools === 'object' ? accountPools : {};
    this._managedPoolHosters = new Set(
      Object.keys(this.accountPools).filter(h => Array.isArray(this.accountPools[h]))
    );
    this._failedAccounts.clear();
    this._accountOverrides.clear();
    this._suspectSizeMemo.clear();
    this._suspectGoodAccounts.clear();
    this._doodDerivedApiKeys.clear();
    this._doodDerivedApiKeyInFlight.clear();
    this._vidmolySessionCache.clear();
    this._vidmolyLoginInFlight.clear();
    this._vidmolyClaimedCodes.clear();
    this._vidmolyUnconfirmedStreaks.clear();
    if (typeof VoeUploader.invalidateSessionCaches === 'function') {
      for (const [key, entry] of this._voeSessionCache.entries()) {
        if (entry && entry.controlSessionKey) VoeUploader.invalidateSessionCaches(entry.controlSessionKey);
        VoeUploader.invalidateSessionCaches(`account:${key}`);
      }
    }
    this._voeSessionCache.clear();
    this._voeLoginInFlight.clear();
    this._baselineCache.clear();
    this._baselineSets.clear();
    this._pendingBaselineCodes.clear();
    this._bumpDebugLogSecretRevision();
  }

  switchAccount(hoster, fallbackAccount) {
    const prev = this._accountOverrides.get(hoster);
    let next = fallbackAccount || null;
    if (next && this._isPoolManaged(hoster)) {
      next = next.id ? this._getLiveAccount(hoster, next.id) : null;
    }
    if (next) {
      this._accountOverrides.set(hoster, next);
    } else {
      this._accountOverrides.delete(hoster);
    }
    this._bumpDebugLogSecretRevision();
    this._rotLog('switchAccount', {
      hoster,
      prevOverrideId: prev ? prev.id : null,
      toAccountId: next ? next.id : null
    });
  }

  // Introspection helpers used by main.js to re-resolve fallbacks when the
  // config changes mid-batch (e.g. user adds a new account after their only
  // one ran out of space). Without this, an account that got marked failed
  // before a fallback existed stays stuck until the app restarts.
  getFailedAccountKeys() {
    return Array.from(this._failedAccounts.keys());
  }

  getOverride(hoster) {
    return this._accountOverrides.get(hoster) || null;
  }

  _getFallbackAccount(hoster, currentAccountId, excludedIds) {
    const override = this.getOverride(hoster);
    const accounts = this._isPoolManaged(hoster)
      ? (Array.isArray(this.accountPools[hoster]) ? this.accountPools[hoster] : [])
      : (this.accountPools[hoster] || (override ? [override] : []));
    return selectFallbackAccount({
      accounts,
      hoster,
      currentAccountId,
      failedKeys: this._failedAccounts,
      preferredAccountId: override?.id,
      excludedIds,
      rotationIndex: this._rotatesAccounts(hoster) ? (this._fallbackCursors.get(hoster) || 0) : undefined
    });
  }

  _rotatesAccounts(hoster) {
    return this.hosterSettings?.[hoster]?.rotateAccounts === true;
  }

  _takeFallbackAccount(hoster, currentAccountId, excludedIds) {
    const account = this._getFallbackAccount(hoster, currentAccountId, excludedIds);
    if (account && this._rotatesAccounts(hoster)) {
      this._fallbackCursors.set(hoster, (this._fallbackCursors.get(hoster) || 0) + 1);
    }
    return account;
  }

  getActiveJobCount() {
    return this.activeJobs.size;
  }

  getDiagnostics() {
    const activeByHoster = {};
    const phases = {};
    let speedKbs = 0;
    for (const v of this.activeJobs.values()) {
      const h = v && v.hoster ? v.hoster : 'unknown';
      activeByHoster[h] = (activeByHoster[h] || 0) + 1;
      const phase = v.phase || 'getting-server';
      phases[phase] = (phases[phase] || 0) + 1;
      speedKbs += (v && v.speedKbs) || 0;
    }
    let pending = 0;
    const hosterSlots = {};
    for (const [hoster, sem] of Object.entries(this.semaphores)) {
      const gate = this._megaStageGates && this._megaStageGates[hoster];
      const gatePending = (gate && gate.pending) || 0;
      const totalHosterPending = ((sem && sem.pending) || 0) + gatePending;
      pending += totalHosterPending;
      hosterSlots[hoster] = {
        active: sem.active,
        pending: totalHosterPending,
        limit: sem.limit,
        ...(gate ? { megaStageActive: gate.active, megaStagePending: gate.pending, megaStageLimit: gate.limit } : {})
      };
    }
    return {
      activeByHoster,
      transientErrors: this._transientErrorTotal,
      pending,
      active: this.activeJobs.size,
      diskReads: getUploadDiskReads(),
      globalSlots: this.globalSemaphore ? { active: this.globalSemaphore.active, pending: this.globalSemaphore.pending, limit: this.globalSemaphore.limit } : null,
      hosterSlots,
      sessionBytes: this.sessionBytes,
      transferredBytes: this.transferredBytes,
      batchStartedAt: this.startTime,
      speedKbs,
      phases
    };
  }

  _recordTransferred(entry, bytes, total) {
    if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(total) || total < 0) return;
    const next = Math.max(entry.bytesUploaded || 0, Math.min(bytes, total));
    const delta = Math.max(0, next - entry.bytesUploaded);
    this.transferredBytes += delta;
    if (delta > 0 && entry.hoster) {
      const prev = this._pendingStatTransferBytes.get(entry.hoster) || 0;
      this._pendingStatTransferBytes.set(entry.hoster, prev + delta);
    }
    entry.bytesUploaded = next;
    entry.phase = next >= total ? 'awaiting-confirmation' : 'uploading';
  }

  _flushPendingStatisticsTransfers() {
    if (!this._pendingStatTransferBytes || this._pendingStatTransferBytes.size === 0) return;
    for (const [hoster, bytes] of this._pendingStatTransferBytes.entries()) {
      if (bytes > 0) {
        this.emit('statistics-transfer', { hoster, bytes });
      }
    }
    this._pendingStatTransferBytes.clear();
  }

  clearFailedAccount(hoster, accountId) {
    if (hoster === 'vidmoly.me' && accountId) {
      this._vidmolySessionCache.delete(accountId);
      this._vidmolyUnconfirmedStreaks.delete(`${hoster}:${accountId}`);
    } else if (hoster === 'voe.sx' && accountId) {
      this._invalidateVoeSessionEntry(accountId);
    }
    return this._failedAccounts.delete(`${hoster}:${accountId}`);
  }

  primeFailedAccount(hoster, accountId) {
    if (!hoster || !accountId) return false;
    const key = `${hoster}:${accountId}`;
    if (this._failedAccounts.has(key)) return false;
    this._failedAccounts.set(key, true);
    return true;
  }

  _applyAccountCredentials(task, account) {
    if (!task || !account) return;
    const auth = selectUploadAuth(task.hoster, account);
    task.accountId = account.id;
    task.accountLabel = account.label || '';
    task.authType = account.authType || (auth.apiKey && !auth.username ? 'api' : (auth.username ? 'login' : ''));
    task.username = auth.username;
    task.password = auth.password;
    task.apiKey = auth.apiKey;
  }

  _swapIfAccountFailed(task, reason = 'pre-job-swap', meta = {}) {
    if (!task || !task.hoster || !task.accountId) return false;
    const key = `${task.hoster}:${task.accountId}`;
    if (!this._failedAccounts.has(key)) return false;
    const override = this._takeFallbackAccount(task.hoster, task.accountId);
    if (override && !this._failedAccounts.has(`${task.hoster}:${override.id}`)) {
      this._rotLog(reason, {
        ...meta,
        hoster: task.hoster,
        fromAccountId: task.accountId,
        toAccountId: override.id
      });
      this._applyAccountCredentials(task, override);
      return true;
    }
    this._rotLog(`${reason}-blocked`, {
      ...meta,
      hoster: task.hoster,
      accountId: task.accountId,
      hasOverride: !!override,
      overrideAlsoFailed: override ? this._failedAccounts.has(`${task.hoster}:${override.id}`) : false
    });
    return false;
  }

  _clearStorageCacheForAccount(hoster, accountId) {
    if (!accountId) return;
    if (hoster === 'byse.sx' && this.clearByseStorageCache) {
      try { this.clearByseStorageCache(accountId); } catch {}
    } else if (hoster === 'voe.sx' && this.clearVoeStorageCache) {
      try { this.clearVoeStorageCache(accountId); } catch {}
    }
  }

  clearAllFailedAccounts() {
    const n = this._failedAccounts.size;
    this._failedAccounts.clear();
    return n;
  }

  _emitAccountSucceeded(task) {
    if (task?.hoster && task?.accountId) {
      this._vidmolyUnconfirmedStreaks.delete(`${task.hoster}:${task.accountId}`);
      if (!this._failedAccounts.has(`${task.hoster}:${task.accountId}`)) {
        this.emit('account-succeeded', { hoster: task.hoster, accountId: task.accountId });
      }
    }
  }

  _hasAlternateAccount(hoster, currentAccountId, excludedIds) {
    if (!hoster || !currentAccountId) return false;
    const fallback = this._getFallbackAccount(hoster, currentAccountId, excludedIds);
    return Boolean(
      fallback
      && fallback.id
      && fallback.id !== currentAccountId
      && !this._failedAccounts.has(`${hoster}:${fallback.id}`)
    );
  }

  _recordVidmolyUnconfirmedStreak(task) {
    if (!task || !task.hoster || !task.accountId) return 0;
    const key = `${task.hoster}:${task.accountId}`;
    const next = (this._vidmolyUnconfirmedStreaks.get(key) || 0) + 1;
    this._vidmolyUnconfirmedStreaks.set(key, next);
    return next;
  }

  _getVidmolyUnconfirmedStreak(task) {
    if (!task || !task.hoster || !task.accountId) return 0;
    return this._vidmolyUnconfirmedStreaks.get(`${task.hoster}:${task.accountId}`) || 0;
  }

  _isRetryablePostUploadHosterTransient(err) {
    if (!err) return false;
    if (err.uploadUnconfirmed === true) return true;
    const m = String(err.message || '');
    return /lieferte keine file_code-Antwort|Server gab leeren Link zurück|kein Filecode|wurde nicht bestätigt/i.test(m);
  }

  _hasPendingOverride(hoster, currentAccountId) {
    const override = this._accountOverrides.get(hoster);
    if (!override || !override.id) return false;
    if (override.id === currentAccountId) return false;
    if (this._failedAccounts.has(hoster + ':' + override.id)) return false;
    if (this._isPoolManaged(hoster) && !this._getLiveAccount(hoster, override.id)) return false;
    return true;
  }

  _rotLog(event, data) {
    this.emit('rot-log', { ts: Date.now(), event, ...data });
  }

  _getConfiguredProxyUrlsForLog() {
    const mega = this.globalSettings?.mega;
    if (!mega || typeof mega !== 'object') return [];
    const urls = [];
    if (typeof mega.customProxyUrlEnc === 'string' && mega.customProxyUrlEnc.trim()) {
      urls.push(mega.customProxyUrlEnc.trim());
    }
    return urls;
  }

  _bumpDebugLogSecretRevision() {
    this._debugLogSecretRevision += 1;
    this._debugLogRedactor = null;
    this._debugLogRedactorRevision = 0;
  }

  _isProxyHostPortTarget(value) {
    if (typeof value !== 'string' || !value) return false;
    let host = value;
    if (host.startsWith('[')) {
      const closeIdx = host.indexOf(']');
      if (closeIdx <= 1) return false;
      const tail = host.slice(closeIdx + 1);
      if (tail && !/^:\d{1,5}$/.test(tail)) return false;
      return /^[0-9a-fA-F:]+$/.test(host.slice(1, closeIdx));
    }
    const colonIdx = host.lastIndexOf(':');
    if (colonIdx > 0) {
      const portPart = host.slice(colonIdx + 1);
      if (!/^\d{1,5}$/.test(portPart)) return false;
      host = host.slice(0, colonIdx);
    }
    if (host === 'localhost') return true;
    const labels = host.split('.');
    return labels.length >= 2 && labels.every(label => /^[A-Za-z0-9-]+$/.test(label));
  }

  _addDebugSecret(out, value) {
    if (typeof value !== 'string' || value.length < 6) return;
    out.add(value);
    if (value.includes('"') || value.includes('\\')) {
      out.add(value.replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
    }
  }

  _extractDebugProxySecrets(rawText, out) {
    if (typeof rawText !== 'string' || !rawText) return;
    const lines = rawText.replace(/^\uFEFF/, '').split(/[\r\n]+/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (/^#\s*https?:\/\//i.test(trimmed)) {
        const stripped = trimmed.replace(/^#\s*/, '').trim();
        this._addDebugSecret(out, trimmed);
        this._addDebugSecret(out, stripped);
        try {
          const parsed = new URL(stripped);
          if (parsed.password) this._addDebugSecret(out, parsed.password);
          for (const [k, v] of parsed.searchParams.entries()) {
            if (/^(?:key|api_key|apikey|token|access_token|auth|password|pass|secret)$/i.test(k)) {
              this._addDebugSecret(out, v);
            }
          }
        } catch {}
        continue;
      }
      if (trimmed.startsWith('#')) continue;
      let rest = trimmed;
      if (rest.startsWith('*')) {
        rest = rest.slice(1);
      } else {
        const schemeIdx = rest.indexOf('://');
        if (schemeIdx > 0) {
          rest = rest.slice(schemeIdx + 3);
          if (rest.endsWith('/')) rest = rest.slice(0, -1);
        }
      }
      if (!rest) continue;
      if (rest.includes('@')) {
        const lastAt = rest.lastIndexOf('@');
        const leftOfLast = rest.slice(0, lastAt);
        const rightOfLast = rest.slice(lastAt + 1);
        if (this._isProxyHostPortTarget(rightOfLast)) {
          const colonIdx = leftOfLast.indexOf(':');
          if (colonIdx >= 0) {
            const rawPass = leftOfLast.slice(colonIdx + 1);
            this._addDebugSecret(out, rawPass);
            if (rawPass.includes('%')) {
              try { this._addDebugSecret(out, decodeURIComponent(rawPass)); } catch {}
            }
          }
        } else {
          const firstAt = rest.indexOf('@');
          const rightOfFirst = rest.slice(firstAt + 1);
          const authColonIdx = rightOfFirst.indexOf(':');
          if (authColonIdx >= 0) {
            const b64Pass = rightOfFirst.slice(authColonIdx + 1);
            this._addDebugSecret(out, b64Pass);
            if (b64Pass && /^[A-Za-z0-9+/=_-]+$/.test(b64Pass)) {
              try {
                const decoded = Buffer.from(b64Pass.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
                this._addDebugSecret(out, decoded);
              } catch {}
            }
          }
          if (!rest.startsWith('[')) {
            const parts = rest.split(':');
            if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1])) {
              this._addDebugSecret(out, parts.slice(3).join(':'));
            }
          }
        }
      } else if (!rest.startsWith('[')) {
        const parts = rest.split(':');
        if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1])) {
          const pass = parts.slice(3).join(':');
          this._addDebugSecret(out, pass);
        }
      }
    }
  }

  _buildDebugSecretSnapshot() {
    const globalSettings = this.globalSettings && typeof this.globalSettings === 'object'
      ? { ...this.globalSettings }
      : null;
    if (globalSettings) {
      delete globalSettings.pendingQueue;
      delete globalSettings.uploadRecovery;
      if (globalSettings.mega && typeof globalSettings.mega === 'object') {
        globalSettings.mega = { ...globalSettings.mega };
        delete globalSettings.mega.customProxiesEnc;
        delete globalSettings.mega.smartProxyConfig;
      }
    }
    return {
      globalSettings,
      hosterSettings: this.hosterSettings || null,
      accountPools: this.accountPools || null,
      accountOverrides: this._accountOverrides && this._accountOverrides.size > 0
        ? Array.from(this._accountOverrides.values())
        : null
    };
  }

  _computeDebugLogSecretFingerprint() {
    return String(this._debugLogSecretRevision);
  }

  _getDebugLogRedactor() {
    if (
      this._debugLogRedactor
      && this._debugLogRedactorRevision === this._debugLogSecretRevision
      && this._debugLogRedactorGlobalRef === this.globalSettings
      && this._debugLogRedactorHosterRef === this.hosterSettings
      && this._debugLogRedactorPoolsRef === this.accountPools
    ) {
      return this._debugLogRedactor;
    }
    const secretSet = new Set();
    const rawSecrets = collectSecretValues(this._buildDebugSecretSnapshot());
    for (const secret of rawSecrets) {
      this._addDebugSecret(secretSet, secret);
    }
    const mega = this.globalSettings && typeof this.globalSettings.mega === 'object' ? this.globalSettings.mega : null;
    if (mega) {
      this._extractDebugProxySecrets(mega.customProxiesEnc, secretSet);
      this._extractDebugProxySecrets(mega.smartProxyConfig, secretSet);
    }
    const redactor = compileRedactor(Array.from(secretSet), { keepUsername: false, redactPaths: false });
    this._debugLogRedactor = redactor;
    this._debugLogRedactorRevision = this._debugLogSecretRevision;
    this._debugLogRedactorGlobalRef = this.globalSettings;
    this._debugLogRedactorHosterRef = this.hosterSettings;
    this._debugLogRedactorPoolsRef = this.accountPools;
    return redactor;
  }

  _emitDebugLog(message) {
    const raw = String(message || '');
    if (!raw) return;
    let out = raw;
    for (const rawUrl of this._getConfiguredProxyUrlsForLog()) {
      const trimmed = rawUrl.trim();
      if (trimmed.length >= 8 && out.includes(trimmed)) {
        out = out.split(trimmed).join(REDACTED_PROXY_URL);
      }
      if (trimmed.startsWith('#')) {
        const stripped = trimmed.replace(/^#\s*/, '').trim();
        if (stripped.length >= 8 && out.includes(stripped)) {
          out = out.split(stripped).join(REDACTED_PROXY_URL);
        }
      }
    }
    const redactor = this._getDebugLogRedactor();
    out = redactor(out)
      .replace(/\bcd_[A-Za-z0-9_-]{12,}/gi, `cd_${REDACTED}`)
      .replace(/\bMHU[12][:-][A-Za-z0-9+/=_-]{8,}/g, REDACTED)
      .replace(/\benc:v1:[A-Za-z0-9+/=_-]{8,}/g, REDACTED)
      .replace(/https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/[^\s"'`<>]+/gi, (m) => redactMegaUrl(m));
    if (out) this.emit('debug-log', out);
  }

  _noteSuspectReject(hoster, accountId, fileSize) {
    if (!accountId || !Number.isFinite(fileSize) || fileSize <= 0) return;
    const key = hoster + ':' + accountId;
    const prev = this._suspectSizeMemo.get(key);
    if (prev === undefined) this._suspectSizeMemo.set(key, { size: fileSize, count: 1 });
    else this._suspectSizeMemo.set(key, { size: Math.min(prev.size, fileSize), count: prev.count + 1 });
  }

  _suspectMemoBlocks(hoster, accountId, fileSize) {
    if (this.hosterSettings[hoster] && this.hosterSettings[hoster].sizeMemoEnabled === false) return false;
    const memo = this._suspectSizeMemo.get(hoster + ':' + accountId);
    return !!memo && memo.count >= 2 && fileSize > memo.size;
  }

  // File-specific rejections from the hoster: the same file will get rejected
  // on any account, so rotation is pointless. Matches the `err.fileRejected`
  // flag set by parsers plus known rejection phrases.
  // NOTE: We deliberately do NOT match the generic "lehnte Datei ab" prefix
  // here — that phrase is used by the Byse parser for both file- AND
  // account-level errors. Account-level ones set err.accountError instead,
  // which takes priority in _shouldSkipRetryOnAccountError.
  _isFileRejectedError(err) {
    if (!err) return false;
    if (err.transientNetwork === true) return false;
    if (err.accountError === true) return false; // explicit account-level wins
    if (err.fileRejected === true) return true;
    if (!err.message) return false;
    const m = String(err.message);
    return /(Not video file format|File type not allowed|Unsupported file type|Duplicate|Datei zu (klein|gross|groß)|File too (small|large)|Invalid file|Unsupported format)/i.test(m);
  }

  // Hoster-side transient flake — the hoster's backend accepted the upload but
  // returned a malformed/empty result (e.g. doodstream CDN form with no fn/no
  // st). Same account + same file works on a later attempt; this is NOT an
  // account problem. Treated exactly like a transient network error: skip
  // remaining in-batch retries (the flake won't clear in 3s and a re-upload of
  // 95 MB is expensive), don't blacklist the account, fail this file cleanly.
  // The user's next manual retry — or a later batch — can use the same account.
  _isHosterTransientError(err) {
    if (!err) return false;
    if (err.hosterTransient === true) return true; // explicit flag — primary
    if (!err.message) return false;
    // Defensive fallback: catch the same class of error if it bubbles up
    // wrapped (e.g. through a different code path) without the flag set.
    return /Server gab leeren Link zurück|kein Filecode/i.test(String(err.message));
  }

  // Transient network errors — the account is fine, the network or the
  // hoster's own backend hiccuped. Retrying on the SAME account is the right
  // move; marking it failed would wrongly poison the fallback chain. If all
  // retries on the current account still hit this class of error, we bail
  // out for this file without blacklisting the account, so other jobs in the
  // batch still get a fresh chance on it.
  _isTransientNetworkError(err) {
    if (!err) return false;
    if (
      err.storageFull
      || err.storageExhausted
      || err.accountError
      || err.fileRejected
      || err.httpStatus === 507
    ) {
      return false;
    }
    if (err.name === 'TimeoutError') return true;
    if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
    if (err.transientNetwork === true) return true;
    if (isHttpParserError(err) || isContentLengthMismatchError(err) || isPrematureCloseError(err)) {
      return true;
    }
    const messages = [];
    const seen = new Set();
    for (let current = err; current && !seen.has(current) && seen.size < 8; current = current.cause) {
      seen.add(current);
      if (current.name === 'TimeoutError') return true;
      if (current.name === 'AbortError' || current.code === 'ABORT_ERR') return false;
      if (/^(?:UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|HEADERS_OVERFLOW|RES_CONTENT_LENGTH_MISMATCH)|ERR_STREAM_PREMATURE_CLOSE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(current.code || '')) return true;
      messages.push(String(current.message || ''));
    }
    const m = messages.join(' ');
    const TRANSIENT = [
      /ENOTFOUND/i,
      /ECONNRESET/i,
      /ECONNREFUSED/i,
      /ETIMEDOUT/i,
      /EAI_AGAIN/i,
      /EHOSTUNREACH/i,
      /ENETUNREACH/i,
      /EPIPE/i,
      /socket hang up/i,
      /other side closed/i,
      /premature close/i,
      /aborted due to timeout/i,
      /response does not match the http\/1(?:\.1)? protocol/i,
      /response body length does not match content-length header/i,
      /missing expected cr/i,
      /network (error|failure|problem)/i,
      /dns (lookup|error|failed)/i,
      /getaddrinfo/i,
      /fetch failed/i,
      /\bconnect (ETIMEDOUT|ECONN)/i,
      /HTTP 5(?!07\b)\d\d\b/i,
      /Bad Gateway/i,
      /Service Unavailable/i,
      /Gateway Time-?out/i
    ];
    return TRANSIENT.some(p => p.test(m));
  }

  // Error classes that mean "this account is the problem, retrying on it won't
  // help" — we skip the remaining retries and go straight to the fallback
  // account. Keeps single runs fast when an account is rate-limited, banned,
  // or out of quota.
  _shouldSkipRetryOnAccountError(err) {
    if (!err) return false;
    if (
      err.transientNetwork === true
      || err.hosterTransient === true
      || err.megaQuota === true
      || err.isMegaStageError === true
      || err.remoteErrorCode === 'megaQuota'
      || err.code === 'MEGA_BANDWIDTH_EXCEEDED'
      || err.code === 'MEGA_NO_HEALTHY_PROXIES'
      || err.code === 'MEGA_PROXY_AUTH_REQUIRED'
      || err.code === 'MEGA_PROXY_RETRIES_EXHAUSTED'
      || err.code === 'FILE_CHANGED_MID_UPLOAD'
      || err.code === 'ENOENT'
    ) return false;
    if (err.accountError === true) return true;
    const rawMsg = err.message ? String(err.message) : '';
    if (/VOE Login:\s*CSRF[- ]?Token nicht gefunden/i.test(rawMsg)) return false;
    if (err.httpStatus === 401 || err.httpStatus === 403 || err.httpStatus === 429 || err.status === 401 || err.status === 403 || err.status === 429) return true;
    if (classifyAccountFailure(err) !== 'none') return true;
    if (!rawMsg) return false;
    const m = rawMsg;
    const PATTERNS = [
      /Kein Upload-Server/i,
      /No upload server/i,
      /kein server/i,
      /quota/i,
      /limit (reached|exceeded|überschritten)/i,
      /rate[- ]?limit/i,
      /too many requests/i,
      /(?:\b(?:http|status|code|fehler|error)\s*[:/-]?\s*|\()(?:401|403|429)\b|\b(?:401|403)\s+(?:unauthori[sz]ed|forbidden|wrong auth|invalid|denied)|\b429\s+(?:too many|rate)/i,
      /Falscher (User|Username|Passwort)/i,
      /Incorrect (Login|Password)/i,
      /invalid (credentials|api[- ]?key|token|session)/i,
      /(account|user) (banned|suspended|disabled|gesperrt)/i,
      /not authorized/i,
      /forbidden/i,
      /session (expired|abgelaufen)/i,
      /CSRF[- ]?Token nicht gefunden/i,
      /CSRF[- ]?token not found/i,
      /Bist du eingeloggt/i,
      /not logged in/i,
      /not enough (disk )?(space|storage)/i,
      /insufficient (disk )?space/i,
      /disk (space )?full/i,
      /storage (exhausted|full|voll|limit)/i,
      /account (full|voll)/i
    ];
    return PATTERNS.some(p => p.test(m));
  }

  updateSettings(hosterSettings, globalSettings) {
    this.hosterSettings = hosterSettings || this.hosterSettings;
    this.globalSettings = globalSettings || this.globalSettings;
    this._bumpDebugLogSecretRevision();
    for (const [hoster, sem] of Object.entries(this.semaphores)) {
      const settings = this._getSettings(hoster);
      sem.updateLimit(settings.parallelCount);
    }
    for (const [hoster, gate] of Object.entries(this._megaStageGates)) {
      gate.updateLimit(this._getMegaStageLimit(hoster));
    }
    this._syncSpeedLimits();
    const globalLimit = this._getGlobalParallelLimit();
    if (this.globalSemaphore) {
      this.globalSemaphore.updateLimit(globalLimit > 0 ? globalLimit : Number.MAX_SAFE_INTEGER);
    }
    if (globalSettings) {
      this._maxActiveLocalFiles = resolveMaxActiveLocalFiles(
        this._maxActiveLocalFilesOption,
        this.globalSettings?.maxActiveLocalFiles,
        process.env.MHU_MAX_ACTIVE_LOCAL_FILES,
        this._totalMemBytesOverride ?? os.totalmem()
      );
      this._notifyLocalScheduleChanged();
      const megaCfg = this._getMegaConfig();
      if (this._megaStageCoordinator && !this._megaStageCoordinator._disposed && typeof this._megaStageCoordinator.updateLimits === 'function') {
        if (Object.prototype.hasOwnProperty.call(this._megaStageCoordinator, 'prewarmUrlCount')) {
          this._megaStageCoordinator.prewarmUrlCount = this._getMegaPrewarmUrlCount(megaCfg);
        }
        this._megaStageCoordinator.updateLimits({
          maxDiskBytes: megaCfg.maxDiskGb * 1024 * 1024 * 1024,
          maxConcurrentFiles: megaCfg.maxConcurrentFiles,
          maxActiveMegaDownloads: megaCfg.maxActiveMegaDownloads
        });
      }
      if (this._ownsMegaProxyManager && this._megaProxyManager) {
        const nextFingerprint = this._computeMegaProxyConfigFingerprint(megaCfg);
        if (!megaCfg.smartProxyEnabled || nextFingerprint !== this._megaProxyConfigKey) {
          this.invalidateMegaProxyManager();
        }
      }
    }
  }

  _getSettings(hoster) {
    const settings = { ...DEFAULT_SETTINGS, ...(this.hosterSettings[hoster] || {}) };
    const globalLimit = this._getGlobalParallelLimit();
    if (this.globalSettings.scaleParallelUploads && globalLimit > 0) {
      settings.parallelCount = Math.min(settings.parallelCount || 1, globalLimit);
    }
    return settings;
  }

  _getGlobalParallelLimit() {
    const raw = Number(this.globalSettings.parallelUploadCount || 0);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.max(1, Math.min(100, Math.round(raw)));
  }

  _getGlobalSemaphore() {
    const limit = this._getGlobalParallelLimit();
    if (limit <= 0) return null;
    if (!this.globalSemaphore) {
      this.globalSemaphore = new Semaphore(limit);
    } else {
      this.globalSemaphore.updateLimit(limit);
    }
    return this.globalSemaphore;
  }

  _syncSpeedLimits() {
    this.globalThrottle.updateRate(Number(this.globalSettings.globalMaxSpeedKbs || 0) * 1000);
    for (const listener of Array.from(this._speedLimitListeners)) listener();
  }

  _createUploadThrottle(hoster) {
    const { globalThrottle } = this;
    const hosterThrottle = new Throttle(0);
    const syncHosterLimit = () => hosterThrottle.updateRate(Number(this._getSettings(hoster).maxSpeedKbs || 0) * 1000);
    syncHosterLimit();
    return {
      get maxBps() {
        syncHosterLimit();
        const limits = [hosterThrottle.maxBps, globalThrottle.maxBps].filter(limit => limit > 0);
        return limits.length > 0 ? Math.min(...limits) : 0;
      },
      consume: async (bytes, sig) => {
        syncHosterLimit();
        await hosterThrottle.consume(bytes, sig);
        if (sig && sig.aborted) return;
        await globalThrottle.consume(bytes, sig);
      },
      onLimitChange: (listener) => {
        const onChange = () => {
          syncHosterLimit();
          listener();
        };
        this._speedLimitListeners.add(onChange);
        return () => this._speedLimitListeners.delete(onChange);
      }
    };
  }

  _canonicalLocalFileKey(filePath) {
    if (!filePath || typeof filePath !== 'string') return '';
    const normalized = path.normalize(filePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }

  _registerLocalTaskForScheduling(task) {
    if (!task || this._isMegaTask(task) || !task.hoster || !task.file) return null;
    const existing = this._localTaskRegistrations.get(task);
    if (existing && existing.active) return existing;
    const key = this._canonicalLocalFileKey(task.file);
    if (!key) return null;
    let seq = this._localFileOrder.get(key);
    if (!Number.isFinite(seq)) {
      this._localFileOrderSeq += 1;
      seq = this._localFileOrderSeq;
      this._localFileOrder.set(key, seq);
    }
    this._localFileJobCounts.set(key, (this._localFileJobCounts.get(key) || 0) + 1);
    let hosterMeta = this._unfinishedLocalFilesByHoster.get(task.hoster);
    if (!hosterMeta) {
      hosterMeta = { files: new Map(), sortedDirty: false, lastInsertedSeq: 0 };
      this._unfinishedLocalFilesByHoster.set(task.hoster, hosterMeta);
    }
    const fileEntry = hosterMeta.files.get(key);
    if (fileEntry) {
      fileEntry.count += 1;
    } else {
      hosterMeta.files.set(key, { count: 1, seq });
      if (seq < hosterMeta.lastInsertedSeq) {
        hosterMeta.sortedDirty = true;
      } else {
        hosterMeta.lastInsertedSeq = seq;
      }
    }
    const reg = { key, seq, hoster: task.hoster, active: true };
    this._localTaskRegistrations.set(task, reg);
    return reg;
  }

  _unregisterLocalTaskForScheduling(task) {
    if (!task) return;
    const reg = this._localTaskRegistrations.get(task);
    if (!reg || !reg.active) return;
    reg.active = false;
    const remainingTotal = (this._localFileJobCounts.get(reg.key) || 0) - 1;
    if (remainingTotal <= 0) {
      this._localFileJobCounts.delete(reg.key);
      this._localFileOrder.delete(reg.key);
    } else {
      this._localFileJobCounts.set(reg.key, remainingTotal);
    }
    const hosterMeta = this._unfinishedLocalFilesByHoster.get(reg.hoster);
    if (hosterMeta) {
      const fileEntry = hosterMeta.files.get(reg.key);
      if (fileEntry) {
        fileEntry.count -= 1;
        if (fileEntry.count <= 0) {
          hosterMeta.files.delete(reg.key);
        }
      }
      if (hosterMeta.files.size === 0) {
        this._unfinishedLocalFilesByHoster.delete(reg.hoster);
      }
    }
    this._notifyLocalScheduleChanged();
  }

  _enterLocalFileRead(hoster, localFileKey) {
    if (!hoster || !localFileKey) return () => {};
    let held = true;
    const now = Date.now();
    this._activeLocalFileRefs.set(localFileKey, (this._activeLocalFileRefs.get(localFileKey) || 0) + 1);
    this._activeLocalUploadsByHoster.set(hoster, (this._activeLocalUploadsByHoster.get(hoster) || 0) + 1);
    this._localHosterLastActivityAt.set(hoster, now);
    this._notifyLocalScheduleChanged();
    return (completed = false) => {
      if (!held) return;
      held = false;
      const nextFileRefs = (this._activeLocalFileRefs.get(localFileKey) || 0) - 1;
      if (nextFileRefs <= 0) {
        this._activeLocalFileRefs.delete(localFileKey);
      } else {
        this._activeLocalFileRefs.set(localFileKey, nextFileRefs);
      }
      const nextHosterReads = (this._activeLocalUploadsByHoster.get(hoster) || 0) - 1;
      if (nextHosterReads <= 0) {
        this._activeLocalUploadsByHoster.delete(hoster);
      } else {
        this._activeLocalUploadsByHoster.set(hoster, nextHosterReads);
      }
      if (completed) {
        const doneAt = Date.now();
        this._localHosterLastCompleteAt.set(hoster, doneAt);
        this._localHosterLastActivityAt.set(hoster, doneAt);
      }
      this._notifyLocalScheduleChanged();
    };
  }

  _touchLocalHosterActivity(hoster) {
    if (!hoster) return;
    const now = Date.now();
    const prev = this._localHosterLastActivityAt.get(hoster) || 0;
    if (now - prev >= 500) {
      this._localHosterLastActivityAt.set(hoster, now);
    }
  }

  _getPeerLeadThresholdSeq(otherHoster, now) {
    const maxLead = this._maxLocalFileLead;
    if (maxLead <= 0) return Infinity;
    const hosterMeta = this._unfinishedLocalFilesByHoster.get(otherHoster);
    if (!hosterMeta || hosterMeta.files.size <= maxLead) return Infinity;
    const activeReads = this._activeLocalUploadsByHoster.get(otherHoster) || 0;
    const otherSem = this.semaphores[otherHoster];
    const lastDoneAt = this._localHosterLastCompleteAt.get(otherHoster) || 0;
    const inFastHandoff = activeReads === 0
      && Boolean(otherSem && otherSem.active > 0)
      && lastDoneAt > 0
      && (now - lastDoneAt) < LOCAL_LEAD_HANDOFF_GRACE_MS;
    if (activeReads <= 0 && !inFastHandoff) return Infinity;
    const lastActivityAt = this._localHosterLastActivityAt.get(otherHoster) || 0;
    if (activeReads > 0 && lastActivityAt > 0 && (now - lastActivityAt) >= this._localLeadPeerStallMs) {
      return Infinity;
    }
    if (hosterMeta.sortedDirty) {
      const sorted = Array.from(hosterMeta.files.entries()).sort((a, b) => a[1].seq - b[1].seq);
      hosterMeta.files = new Map(sorted);
      hosterMeta.sortedDirty = false;
      hosterMeta.lastInsertedSeq = sorted.length > 0 ? sorted[sorted.length - 1][1].seq : 0;
    }
    let idx = 0;
    for (const fileEntry of hosterMeta.files.values()) {
      if (idx === maxLead) return fileEntry.seq;
      idx += 1;
    }
    return Infinity;
  }

  _computeLocalLeadPeerThresholds(hoster) {
    const thresholds = new Map();
    if (this._maxLocalFileLead <= 0 || this._unfinishedLocalFilesByHoster.size <= 1) return thresholds;
    const now = Date.now();
    for (const otherHoster of this._unfinishedLocalFilesByHoster.keys()) {
      if (otherHoster === hoster) continue;
      const threshold = this._getPeerLeadThresholdSeq(otherHoster, now);
      if (Number.isFinite(threshold)) {
        thresholds.set(otherHoster, threshold);
      }
    }
    return thresholds;
  }

  _isLocalEntryLeadThrottled(hoster, meta, peerThresholds) {
    if (!meta || !meta.isLocal || !meta.localFileKey) return false;
    if ((this._activeLocalFileRefs.get(meta.localFileKey) || 0) > 0) return false;
    if (!peerThresholds || peerThresholds.size === 0) return false;
    for (const [otherHoster, thresholdSeq] of peerThresholds.entries()) {
      if (meta.localFileSeq <= thresholdSeq) continue;
      const hosterMeta = this._unfinishedLocalFilesByHoster.get(otherHoster);
      if (hosterMeta && hosterMeta.files.has(meta.localFileKey)) {
        return true;
      }
    }
    return false;
  }

  _isMegaKeyReady(coordinator, canonicalKey) {
    if (!coordinator || !canonicalKey) return false;
    if (coordinator._plans && typeof coordinator._plans.get === 'function') {
      const plan = coordinator._plans.get(canonicalKey);
      if (plan && plan.state === 'ready') return true;
    }
    return typeof coordinator.getStagedIfReady === 'function' && Boolean(coordinator.getStagedIfReady(canonicalKey));
  }

  _activateLocalSlotToken(token) {
    if (!token || !token.hoster || !token.localFileKey) return;
    const now = Date.now();
    token.active = true;
    token.suspended = false;
    token.lastActivityAt = now;
    this._activeLocalTokens.add(token);
    let byFile = this._activeLocalTokensByFile.get(token.localFileKey);
    if (!byFile) {
      byFile = new Set();
      this._activeLocalTokensByFile.set(token.localFileKey, byFile);
    }
    byFile.add(token);
    let byHoster = this._activeLocalTokensByHoster.get(token.hoster);
    if (!byHoster) {
      byHoster = new Set();
      this._activeLocalTokensByHoster.set(token.hoster, byHoster);
    }
    byHoster.add(token);
    this._localHosterLastActivityAt.set(token.hoster, now);
  }

  _deactivateLocalSlotToken(token) {
    if (!token || !token.active) return;
    token.active = false;
    token.suspended = false;
    this._activeLocalTokens.delete(token);
    const byFile = this._activeLocalTokensByFile.get(token.localFileKey);
    if (byFile) {
      byFile.delete(token);
      if (byFile.size === 0) this._activeLocalTokensByFile.delete(token.localFileKey);
    }
    const byHoster = this._activeLocalTokensByHoster.get(token.hoster);
    if (byHoster) {
      byHoster.delete(token);
      if (byHoster.size === 0) this._activeLocalTokensByHoster.delete(token.hoster);
    }
    this._notifyLocalScheduleChanged();
  }

  _setLocalSlotTokenSuspended(token, suspended) {
    if (!token || !token.active) return;
    const next = Boolean(suspended);
    if (token.suspended === next) return;
    token.suspended = next;
    if (!next) {
      const now = Date.now();
      token.lastActivityAt = now;
      this._localHosterLastActivityAt.set(token.hoster, now);
    }
    this._notifyLocalScheduleChanged();
  }

  _touchLocalTokenActivity(token) {
    if (!token || !token.active) return;
    const now = Date.now();
    if (now - token.lastActivityAt >= 250) {
      token.lastActivityAt = now;
    }
  }

  _isLocalTokenProgressing(token, now) {
    return Boolean(
      token
      && token.active
      && !token.suspended
      && !this.stopAfterActive
      && (now - token.lastActivityAt) < this._localLeadPeerStallMs
    );
  }

  _countProgressingTokensForFile(localFileKey, now) {
    const byFile = this._activeLocalTokensByFile.get(localFileKey);
    if (!byFile || byFile.size === 0) return 0;
    let count = 0;
    for (const token of byFile) {
      if (this._isLocalTokenProgressing(token, now)) count += 1;
    }
    return count;
  }

  _getLocalWorkingSetSnapshot(hoster, now) {
    const activeFiles = new Set();
    let hosterActiveCount = 0;
    for (const token of this._activeLocalTokens) {
      if (!this._isLocalTokenProgressing(token, now)) continue;
      activeFiles.add(token.localFileKey);
      if (token.hoster === hoster) hosterActiveCount += 1;
    }
    return { activeFiles, hosterActiveCount };
  }

  _isLocalEntryWorkingSetThrottled(hoster, meta, workingSet) {
    if (this._maxActiveLocalFiles <= 0) return false;
    if (!meta || !meta.isLocal || !meta.localFileKey) return false;
    if ((this._activeLocalFileRefs.get(meta.localFileKey) || 0) > 0) return false;
    if (workingSet.activeFiles.has(meta.localFileKey)) return false;
    if (workingSet.hosterActiveCount === 0) return false;
    return workingSet.activeFiles.size >= this._maxActiveLocalFiles;
  }

  _selectNextHosterSlot(hoster, queue) {
    const now = Date.now();
    const peerThresholds = this._computeLocalLeadPeerThresholds(hoster);
    const workingSet = this._getLocalWorkingSetSnapshot(hoster, now);
    let bestEntry = null;
    let bestRank = Infinity;
    let bestActiveRefs = -1;
    let bestFileSeq = Infinity;

    for (const entry of queue) {
      const meta = entry && entry.meta;
      let rank = 1;
      let activeRefs = 0;
      let fileSeq = Infinity;

      if (meta && meta.isLocal) {
        activeRefs = Math.max(
          this._activeLocalFileRefs.get(meta.localFileKey) || 0,
          this._countProgressingTokensForFile(meta.localFileKey, now)
        );
        fileSeq = Number.isFinite(meta.localFileSeq) ? meta.localFileSeq : Infinity;
        if (activeRefs > 0) {
          rank = 0;
        } else {
          if (this._isLocalEntryLeadThrottled(hoster, meta, peerThresholds)) {
            continue;
          }
          if (this._isLocalEntryWorkingSetThrottled(hoster, meta, workingSet)) {
            continue;
          }
          rank = 1;
        }
      } else if (meta && meta.isMega) {
        const readyNow = meta.isReadyMega === true
          || this._isMegaKeyReady(this._megaStageCoordinator, meta.canonicalMegaKey);
        rank = readyNow ? 0 : 2;
      }

      if (
        !bestEntry
        || rank < bestRank
        || (rank === bestRank && rank === 0 && activeRefs > bestActiveRefs)
        || (rank === bestRank && activeRefs === bestActiveRefs && fileSeq < bestFileSeq)
      ) {
        bestEntry = entry;
        bestRank = rank;
        bestActiveRefs = activeRefs;
        bestFileSeq = fileSeq;
      }
    }

    return bestEntry;
  }

  _notifyLocalScheduleChanged() {
    for (const sem of Object.values(this.semaphores)) {
      if (sem && typeof sem.pump === 'function' && sem.queue.size > 0 && sem.active < sem.limit) {
        sem.pump();
      }
    }
  }

  _getMegaStageLimit(hoster) {
    if (this._megaStageGateLimitOverride >= 1) return this._megaStageGateLimitOverride;
    const settings = this._getSettings(hoster);
    const parallel = normalizePositiveLimit(settings.parallelCount, 1);
    const megaCfg = this._getMegaConfig();
    return Math.max(parallel * 2, MEGA_STAGE_GATE_MIN_LIMIT, (megaCfg.maxActiveMegaDownloads || 2) * 2);
  }

  _getMegaStageGate(hoster) {
    const limit = this._getMegaStageLimit(hoster);
    if (!this._megaStageGates[hoster]) {
      this._megaStageGates[hoster] = new MegaStageGate(limit);
    } else {
      this._megaStageGates[hoster].updateLimit(limit);
    }
    return this._megaStageGates[hoster];
  }

  _wakeMegaStageGatesForKey(canonicalKey) {
    if (!canonicalKey) return;
    for (const gate of Object.values(this._megaStageGates)) {
      if (gate && typeof gate.wakeReadyKey === 'function') {
        gate.wakeReadyKey(canonicalKey);
      }
    }
    for (const sem of Object.values(this.semaphores)) {
      if (sem && typeof sem.pump === 'function' && sem.queue.size > 0 && sem.active < sem.limit) {
        sem.pump();
      }
    }
  }

  _disposeSemaphoreTimers() {
    for (const sem of Object.values(this.semaphores)) {
      if (sem && typeof sem.dispose === 'function') sem.dispose();
    }
  }

  _getSemaphore(hoster) {
    if (!this.semaphores[hoster]) {
      const settings = this._getSettings(hoster);
      this.semaphores[hoster] = new PrioritySemaphore(settings.parallelCount, {
        recheckMs: this._localLeadRecheckMs,
        selectNext: (queue) => this._selectNextHosterSlot(hoster, queue),
        canAdmitNow: (meta) => {
          if (!meta || !meta.isLocal) return true;
          const now = Date.now();
          const peerThresholds = this._computeLocalLeadPeerThresholds(hoster);
          if (this._isLocalEntryLeadThrottled(hoster, meta, peerThresholds)) return false;
          const workingSet = this._getLocalWorkingSetSnapshot(hoster, now);
          return !this._isLocalEntryWorkingSetThrottled(hoster, meta, workingSet);
        },
        onAdmit: (meta) => {
          if (meta && meta.isLocal && meta.slotToken) {
            this._activateLocalSlotToken(meta.slotToken);
          }
        }
      });
    } else {
      this.semaphores[hoster].updateLimit(this._getSettings(hoster).parallelCount);
    }
    return this.semaphores[hoster];
  }

  async startBatch(tasks, opts = {}) {
    const pendingCancelledJobIds = new Set(this.pendingCancelledJobIds);
    const pendingCancelAll = this.pendingCancelAll;
    this.pendingCancelledJobIds.clear();
    this.pendingCancelAll = false;
    this._shutdownAbort = false;
    this._hasStartedBatch = true;
    this.running = true;
    this._acceptingAdditionalJobs = !pendingCancelAll;
    this.stopAfterActive = pendingCancelAll;
    this.abortController = new AbortController();
    this.queueAdmissionAbortController = new AbortController();
    this._unlimitSignalListeners(this.abortController.signal);
    this._unlimitSignalListeners(this.queueAdmissionAbortController.signal);
    this.queueAdmissionPending = 0;
    this.queueAdmissionWaiters = [];
    if (pendingCancelAll) this.abortController.abort();
    this.startTime = Date.now();
    this.sessionBytes = 0;
    this.transferredBytes = 0;
    this._pendingStatTransferBytes.clear();
    this.activeJobs.clear();
    this.jobAbortControllers.clear();
    this._batchJobIds = new Set();
    for (const task of tasks) {
      if (task && task.jobId) this._batchJobIds.add(task.jobId);
    }
    this._activeJobPromises = new Set();
    this._jobPromisesById.clear();
    this._pendingReplacements.clear();
    this._plannedStagedTasks = new WeakSet();
    this.cancelledJobIds.clear();
    for (const jobId of pendingCancelledJobIds) this.cancelledJobIds.add(jobId);
    this._doodDerivedApiKeys.clear();
    this._doodDerivedApiKeyInFlight.clear();
    this._vidmolyLoginInFlight.clear();
    this._vidmolyClaimedCodes.clear();
    this._vidmolyUnconfirmedStreaks.clear();
    this._voeLoginInFlight.clear();
    this._baselineCache.clear();
    this._baselineSets.clear();
    this._pendingBaselineCodes.clear();
    this._disposeSemaphoreTimers();
    this.semaphores = {};
    this._megaStageGates = {};
    this.globalSemaphore = null;
    this._syncSpeedLimits();
    this._activeLocalFileRefs.clear();
    this._activeLocalUploadsByHoster.clear();
    this._activeLocalTokens.clear();
    this._activeLocalTokensByFile.clear();
    this._activeLocalTokensByHoster.clear();
    this._localHosterLastActivityAt.clear();
    this._localHosterLastCompleteAt.clear();
    this._localFileOrder.clear();
    this._localFileOrderSeq = 0;
    this._localFileJobCounts.clear();
    this._unfinishedLocalFilesByHoster.clear();
    this._localTaskRegistrations = new WeakMap();
    this.lastStartTime = {};
    this.intervalLocks = {};
    this._failedAccounts.clear();
    this._accountOverrides.clear();
    this._suspectSizeMemo.clear();
    this._suspectGoodAccounts.clear();
    if (Array.isArray(opts.primeFailedAccounts)) {
      for (const key of opts.primeFailedAccounts) this._failedAccounts.set(key, true);
    }
    if (Array.isArray(opts.primeOverrides)) {
      for (const entry of opts.primeOverrides) {
        if (Array.isArray(entry) && entry.length === 2) {
          const [hoster, override] = entry;
          if (!override || !override.id) continue;
          if (this._isPoolManaged(hoster)) {
            const live = this._getLiveAccount(hoster, override.id);
            if (live) this._accountOverrides.set(hoster, live);
          } else {
            this._accountOverrides.set(hoster, override);
          }
        }
      }
      if (this._accountOverrides.size > 0) this._bumpDebugLogSecretRevision();
    }
    this._rotLog('batch-start', {
      taskCount: tasks.length,
      primedFailed: this._failedAccounts.size,
      primedOverrides: this._accountOverrides.size
    });

    const { signal } = this.abortController;
    const batchId = `batch-${Date.now()}`;
    this._batchId = batchId;
    const results = new Map();
    this._batchResults = results;
    this._batchTaskCount = tasks.length;
    this._voeChainMap = new Map();
    this._megaStageCoordinator = null;
    this._ownsMegaStageCoordinator = false;
    if (this._megaOptions.keepProxyWarm && this._ownsMegaProxyManager && this._megaProxyManager) {
      const megaCfg = this._getMegaConfig();
      const nextFingerprint = this._computeMegaProxyConfigFingerprint(megaCfg);
      if (!megaCfg.smartProxyEnabled || nextFingerprint !== this._megaProxyConfigKey) {
        this.invalidateMegaProxyManager();
      }
    } else {
      this._megaProxyManager = null;
      this._ownsMegaProxyManager = false;
      this._megaProxyConfigKey = '';
    }
    this._voeRemotePoller = null;

    this._getGlobalSemaphore();
    for (const task of tasks) {
      if (task && task.hoster) this._getSemaphore(task.hoster);
    }

    if (!pendingCancelAll && !signal.aborted) {
      this._planMegaTasks(tasks, batchId);
      for (const task of tasks) {
        if (task && !this._isMegaTask(task)) {
          this._registerLocalTaskForScheduling(task);
        }
      }
    }

    const settleAbortedTask = (task) => {
      if (task && !this._isMegaTask(task)) {
        this._unregisterLocalTaskForScheduling(task);
      }
      const fileName = this._getTaskDisplayName(task);
      const isMega = this._isMegaTask(task);
      const jobId = task.jobId || crypto.randomBytes(8).toString('hex');
      if (!results.has(task.file)) {
        results.set(task.file, {
          name: fileName,
          size: isMega ? (Number(task.megaMeta.fileSize) || 0) : 0,
          results: []
        });
      }
      const settings = this._getSettings(task.hoster);
      const maxAttempts = Math.max(1, (settings.retries || 0) + 1);
      results.get(task.file).results.push({
        jobId,
        hoster: task.hoster,
        status: 'aborted',
        error: 'Abgebrochen',
        accountId: task.accountId || null,
        attempt: 0,
        maxAttempts,
        durationSec: 0,
        failureDetails: null,
        download_url: null,
        embed_url: null,
        file_code: null
      });
      this.emit('statistics-outcome', { id: jobId, hoster: task.hoster, status: 'aborted' });
      this._batchJobIds.delete(jobId);
      this.cancelledJobIds.delete(jobId);
      this.emit('job-settled', {
        jobId,
        sourceCleanupToken: isMega ? null : (task.sourceCleanupToken || null),
        file: task.file,
        hoster: task.hoster,
        status: 'aborted'
      });
    };

    const leaveBatchSpawnAdmission = this._enterQueueAdmission();
    try {
      const DEDUP_CHUNK = 200;
      for (let i = 0; i < tasks.length; i += DEDUP_CHUNK) {
        if (signal.aborted) break;
        const end = Math.min(i + DEDUP_CHUNK, tasks.length);
        const toStat = [];
        for (let j = i; j < end; j++) {
          const task = tasks[j];
          if (!results.has(task.file)) {
            if (this._isMegaTask(task)) {
              results.set(task.file, {
                name: this._getTaskDisplayName(task),
                size: Number(task.megaMeta.fileSize) || 0,
                results: []
              });
            } else {
              results.set(task.file, { name: this._getTaskDisplayName(task), size: 0, results: [] });
              toStat.push(task.file);
            }
          }
        }
        await Promise.all(toStat.map(async (f) => {
          try { const st = await fs.promises.stat(f); const e = results.get(f); if (e) e.size = st.size; } catch {}
        }));
      }

      this._startStatsTimer();

      const SPAWN_CHUNK = 100;
      try {
        for (let i = 0; i < tasks.length; i += SPAWN_CHUNK) {
          if (signal.aborted) {
            for (let k = i; k < tasks.length; k++) settleAbortedTask(tasks[k]);
            break;
          }
          const end = Math.min(i + SPAWN_CHUNK, tasks.length);
          let abortedMidChunk = false;
          for (let j = i; j < end; j++) {
            if (signal.aborted) {
              for (let k = j; k < tasks.length; k++) settleAbortedTask(tasks[k]);
              abortedMidChunk = true;
              break;
            }
            const task = tasks[j];
            if (!results.has(task.file)) {
              results.set(task.file, {
                name: this._getTaskDisplayName(task),
                size: this._isMegaTask(task) ? (Number(task.megaMeta.fileSize) || 0) : 0,
                results: []
              });
            }
            const jobPromise = this._trackJobPromise(this._runJob(task, results, signal));
            if (task && task.jobId) {
              this._jobPromisesById.set(task.jobId, jobPromise);
              jobPromise.finally(() => {
                if (this._jobPromisesById.get(task.jobId) === jobPromise) {
                  this._jobPromisesById.delete(task.jobId);
                }
              }).catch(() => {});
            }
          }
          if (abortedMidChunk) break;
          if (end < tasks.length) await new Promise(setImmediate);
        }
      } finally {
        leaveBatchSpawnAdmission();
      }
      while (this._activeJobPromises.size > 0) {
        await Promise.allSettled(Array.from(this._activeJobPromises));
      }
      this._acceptingAdditionalJobs = false;
    } finally {
      leaveBatchSpawnAdmission();
      this._acceptingAdditionalJobs = false;
      const cleanupBoundMs = Math.max(
        3500,
        ((this._megaStageCoordinator && Number(this._megaStageCoordinator.cleanupTimeoutMs)) || 3000) + 500
      );
      await this._cleanupMegaBatchResourcesBounded(cleanupBoundMs);
      this._disposeSemaphoreTimers();
      this._activeLocalFileRefs.clear();
      this._activeLocalUploadsByHoster.clear();
      this._localHosterLastActivityAt.clear();
      this._localHosterLastCompleteAt.clear();
      this._localFileOrder.clear();
      this._localFileJobCounts.clear();
      this._unfinishedLocalFilesByHoster.clear();
      this.running = false;
      this._batchResults = null;
      this._batchJobIds.clear();
      this._stopStatsTimer();
      this._emitStats();
    }

    const files = Array.from(results.values());
    const total = this._batchTaskCount;
    const succeeded = files.reduce((count, file) => count + file.results.filter((result) => result.status === 'done').length, 0);
    const skipped = files.reduce((count, file) => count + file.results.filter((result) => result.status === 'skipped').length, 0);

    const summary = {
      id: batchId,
      timestamp: new Date().toISOString(),
      total,
      succeeded,
      failed: total - succeeded - skipped,
      skipped,
      files
    };

    this.emit('batch-done', summary);
  }

  async _runJob(task, results, batchSignal) {
    const settings = this._getSettings(task.hoster);
    const hosterSemaphore = this._getSemaphore(task.hoster);
    const globalSemaphore = this._getGlobalSemaphore();
    const uploadId = crypto.randomBytes(8).toString('hex');
    const jobId = task.jobId || uploadId;
    const isMega = this._isMegaTask(task);
    const canonicalMegaKey = isMega ? this._getCanonicalMegaKey(task) : '';
    const fileName = this._getTaskDisplayName(task);
    const jobStartedAt = Date.now();
    const cachedResult = results && results.get(task.file);
    let fileSize = isMega
      ? (Number(task.megaMeta.fileSize) || (cachedResult && typeof cachedResult.size === 'number' ? cachedResult.size : 0))
      : (cachedResult && typeof cachedResult.size === 'number' && cachedResult.size > 0 ? cachedResult.size : 0);
    let fileNotFound = false;

    const maxAttempts = Math.max(1, (settings.retries || 0) + 1);
    const jobAbortController = new AbortController();
    if (this.cancelledJobIds.has(jobId)) jobAbortController.abort();
    const signal = AbortSignal.any([batchSignal, jobAbortController.signal]);
    const admissionSignal = AbortSignal.any([signal, this.queueAdmissionAbortController.signal]);
    const leaveQueueAdmission = this._enterQueueAdmission();
    this._batchJobIds.add(jobId);
    this.jobAbortControllers.set(jobId, jobAbortController);

    let hosterSlotAcquired = false;
    let globalSlotAcquired = false;
    let finalResultRecorded = false;
    let finalStatus = 'error';
    let lastError = null;
    let lastFailureDetails = null;
    let finalAttempt = 0;
    let deferredUpload = null;
    let useVoeNative = false;
    let useByseChain = false;
    let stageRegistered = false;
    let stageCoordinator = null;
    const stageLeaseId = isMega ? `lease-${jobId}-${uploadId}` : null;
    let megaEnoentRecovered = false;
    let megaTaskCtx = null;
    let stagedFilePath = null;
    let voeChainHandled = false;
    let byseChainConsumed = false;
    const vidmolyJobBaselines = new Map();
    const buildExecTask = () => (stagedFilePath ? { ...task, file: stagedFilePath, displayName: fileName } : task);
    const localScheduleReg = !isMega ? this._registerLocalTaskForScheduling(task) : null;
    const localSlotToken = localScheduleReg
      ? {
        hoster: task.hoster,
        localFileKey: localScheduleReg.key,
        active: false,
        suspended: false,
        lastActivityAt: 0
      }
      : null;
    const localSlotMeta = localScheduleReg
      ? {
        isLocal: true,
        localFileKey: localScheduleReg.key,
        localFileSeq: localScheduleReg.seq,
        slotToken: localSlotToken
      }
      : null;
    let releaseLocalRead = () => {};
    let stageGateHeld = false;
    let releaseStageGate = () => {};

    const enterLocalRead = () => {
      if (isMega || !localScheduleReg) return;
      if (localSlotToken) {
        localSlotToken.suspended = false;
        localSlotToken.lastActivityAt = Date.now();
      }
      releaseLocalRead();
      releaseLocalRead = this._enterLocalFileRead(task.hoster, localScheduleReg.key);
    };

    const leaveLocalRead = (completed = false) => {
      const fn = releaseLocalRead;
      releaseLocalRead = () => {};
      fn(completed);
    };

    const enterMegaStageGate = async (waitSignal) => {
      if (!isMega || useVoeNative || useByseChain || stageGateHeld) return;
      const gate = this._getMegaStageGate(task.hoster);
      const checkReady = () => this._isMegaKeyReady(stageCoordinator || this._megaStageCoordinator, canonicalMegaKey);
      const permit = await gate.acquire(waitSignal, canonicalMegaKey, checkReady);
      if (!permit.bypassed) {
        stageGateHeld = true;
        releaseStageGate = () => {
          if (!stageGateHeld) return;
          stageGateHeld = false;
          permit.release();
        };
      }
    };

    const recordFinalResult = (status, payload = {}) => {
      if (status === 'aborted' && this._pausedByAutomation(jobAbortController) && !this.cancelledJobIds.has(jobId) && !batchSignal.aborted) payload = { ...payload, error: 'Warteschlange angehalten' };
      if (finalResultRecorded) return;
      finalResultRecorded = true;
      finalStatus = status;
      if (status === 'error') runtimePerformance.event('upload-error', { hoster: task.hoster });

      const result = {
        jobId,
        hoster: task.hoster,
        status,
        error: payload.error || null,
        accountId: task.accountId || null,
        attempt: payload.attempt ?? finalAttempt,
        maxAttempts,
        durationSec: Number.isFinite(payload.elapsed) ? payload.elapsed : Math.round((Date.now() - jobStartedAt) / 1000),
        failureDetails: payload.failureDetails || lastFailureDetails,
        download_url: payload.result ? payload.result.download_url || null : null,
        embed_url: payload.result ? payload.result.embed_url || null : null,
        file_code: payload.result ? payload.result.file_code || null : null
      };

      let fileEntry = results && results.get(task.file);
      if (!fileEntry && results) {
        fileEntry = { name: fileName, size: fileSize, results: [] };
        results.set(task.file, fileEntry);
      }
      if (fileEntry) {
        const existingIdx = jobId ? fileEntry.results.findIndex(r => r && r.jobId === jobId) : -1;
        if (existingIdx !== -1) {
          fileEntry.results[existingIdx] = result;
        } else {
          fileEntry.results.push(result);
        }
      }
      this.emit('statistics-outcome', { id: uploadId, hoster: task.hoster, status });
    };

    const emitFinalStatus = (status, payload = {}) => {
      if (status === 'aborted' && this._pausedByAutomation(jobAbortController) && !this.cancelledJobIds.has(jobId) && !batchSignal.aborted) payload = { ...payload, error: 'Warteschlange angehalten' };
      if (status === 'aborted' && this.abortController.signal.aborted) return;
      this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
        jobId,
        status,
        progress: status === 'done' ? 1 : 0,
        bytesUploaded: status === 'done' ? fileSize : 0,
        bytesTotal: fileSize,
        speedKbs: payload.speedKbs || 0,
        elapsed: payload.elapsed || 0,
        remaining: 0,
        error: payload.error || null,
        failureDetails: payload.failureDetails || lastFailureDetails,
        result: payload.result || null,
        attempt: payload.attempt ?? maxAttempts,
        maxAttempts,
        ...(isMega ? {
          statusDetail: null,
          megaPhase: null,
          megaStage: null,
          megaMode: null,
          megaPct: null,
          megaDirectSlots: null,
          megaProxySlots: null,
          megaPoolHealthy: null,
          megaSpeedBps: null,
          megaSpeedBytesPerSec: null,
          megaWaitReason: null,
          megaStageLeader: false,
          directSlots: null,
          proxySlots: null,
          activeProxies: null
        } : {}),
        ...(status === 'error' ? { isMegaStageError: Boolean(payload.isMegaStageError) } : {}),
        ...(status === 'error' && payload.proxyAuthWarning ? { proxyAuthWarning: true } : {}),
        ...(Object.prototype.hasOwnProperty.call(payload, 'remoteJobMeta') ? { remoteJobMeta: payload.remoteJobMeta } : {})
      });
    };

    const releaseSlots = () => {
      if (localSlotToken) this._deactivateLocalSlotToken(localSlotToken);
      if (globalSlotAcquired && globalSemaphore) globalSemaphore.release();
      if (hosterSlotAcquired) hosterSemaphore.release();
      globalSlotAcquired = false;
      hosterSlotAcquired = false;
    };

    const acquireSlots = async (waitSignal = signal) => {
      if (!hosterSlotAcquired) {
        const meta = isMega
          ? { isMega: true, isReadyMega: Boolean(stagedFilePath), canonicalMegaKey }
          : localSlotMeta;
        await hosterSemaphore.acquire(waitSignal, meta);
        hosterSlotAcquired = true;
      }
      if (globalSemaphore && !globalSlotAcquired) {
        await globalSemaphore.acquire(waitSignal);
        globalSlotAcquired = true;
      }
    };

    const failIfAccountUnavailable = (reason, meta = {}) => {
      if (task.hoster && task.accountId && this._isPoolManaged(task.hoster)) {
        const liveAccount = this._getLiveAccount(task.hoster, task.accountId);
        if (liveAccount) {
          this._applyAccountCredentials(task, liveAccount);
        } else {
          const replacement = this._takeFallbackAccount(task.hoster, task.accountId);
          if (replacement && !this._failedAccounts.has(`${task.hoster}:${replacement.id}`)) {
            this._rotLog(`${reason}-removed-swap`, {
              ...meta,
              hoster: task.hoster,
              fromAccountId: task.accountId,
              toAccountId: replacement.id
            });
            this._applyAccountCredentials(task, replacement);
          } else {
            const error = `Alle Accounts für ${task.hoster} sind pausiert oder nicht verfügbar`;
            lastError = new Error(error);
            emitFinalStatus('error', { error, attempt: 0 });
            recordFinalResult('error', { error, attempt: 0 });
            return true;
          }
        }
      }
      this._swapIfAccountFailed(task, reason, meta);
      if (task.accountId && this._failedAccounts.has(`${task.hoster}:${task.accountId}`)) {
        const error = `Alle Accounts für ${task.hoster} sind pausiert oder nicht verfügbar`;
        lastError = new Error(error);
        emitFinalStatus('error', { error, attempt: 0 });
        recordFinalResult('error', { error, attempt: 0 });
        return true;
      }
      return false;
    };

    const refreshLocalFile = async (checkSignal) => {
      if (isMega) return true;
      try {
        const st = await statUploadFile(task.file, checkSignal);
        fileSize = st.size;
        if (cachedResult) cachedResult.size = fileSize;
      } catch (statErr) {
        if (signal.aborted || this.cancelledJobIds.has(jobId) || this.stopAfterActive || (checkSignal && checkSignal.aborted)) {
          throw statErr;
        }
        if (statErr && statErr.code === 'ENOENT') {
          const error = 'Datei nicht gefunden';
          emitFinalStatus('skipped', { error, attempt: 0 });
          recordFinalResult('skipped', { error, attempt: 0 });
          return false;
        }
        throw statErr;
      }
      if (fileSize <= 0) {
        const error = 'Datei ist leer (0 Bytes)';
        emitFinalStatus('skipped', { error, attempt: 0 });
        recordFinalResult('skipped', { error, attempt: 0 });
        return false;
      }
      if (settings.maxSizeMb > 0 && fileSize > settings.maxSizeMb * 1024 * 1024) {
        const error = `Datei zu groß (Max: ${settings.maxSizeMb} MB)`;
        emitFinalStatus('skipped', { error, attempt: 0 });
        recordFinalResult('skipped', { error, attempt: 0 });
        return false;
      }
      return true;
    };

    const buildVoeChainAccount = (accountObj, apiKey) => (
      apiKey
        ? { id: (accountObj && accountObj.id) || task.accountId }
        : {
          id: (accountObj && accountObj.id) || task.accountId,
          username: accountObj ? accountObj.username : task.username,
          password: accountObj ? accountObj.password : task.password
        }
    );

    const finishDeferredUpload = async (deferred) => {
      try {
        const result = await this._awaitDeferredUpload(task, deferred, {
          uploadId, jobId, fileName, fileSize, signal, fileProbe: deferred.fileProbe, maxAttempts, releaseSlots, acquireSlots
        });
        if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
        this.sessionBytes += fileSize;
        emitFinalStatus('done', {
          result,
          speedKbs: deferred.speedKbs,
          elapsed: Math.round((Date.now() - deferred.startedAt) / 1000),
          attempt: deferred.attempt
        });
        recordFinalResult('done', { result, attempt: deferred.attempt });
        this._emitAccountSucceeded(task);
      } catch (err) {
        const wasStopped = this.stopAfterActive && !signal.aborted;
        if (wasStopped || signal.aborted || this.cancelledJobIds.has(jobId)) {
          const error = wasStopped ? 'Warteschlange angehalten' : 'Abgebrochen';
          emitFinalStatus('aborted', { error, attempt: deferred.attempt });
          recordFinalResult('aborted', { error, attempt: deferred.attempt });
          return;
        }
        const error = err && err.message ? err.message : 'Unbekannter Fehler';
        this._rotLog('deferred-upload-failure', {
          jobId, hoster: task.hoster, accountId: task.accountId, fileName, error,
          code: err && err.code ? err.code : null
        });
        const pauseMode = classifyAccountFailure(err);
        if (pauseMode === 'storage-exhausted' || (err && (err.storageFull === true || err.storageExhausted === true))) {
          this._clearStorageCacheForAccount(task.hoster, task.accountId);
        }
        if (
          task.accountId
          && pauseMode !== 'none'
          && !this._isFileRejectedError(err)
          && !this._isHosterTransientError(err)
          && !this._isTransientNetworkError(err)
          && !this._failedAccounts.has(`${task.hoster}:${task.accountId}`)
        ) {
          this._failedAccounts.set(`${task.hoster}:${task.accountId}`, true);
          this._rotLog('mark-failed', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId,
            lastError: error, deferred: true
          });
          this.emit('account-paused', {
            hoster: task.hoster,
            accountId: task.accountId,
            mode: pauseMode
          });
          this.emit('account-failed', { hoster: task.hoster, accountId: task.accountId });
        }
        emitFinalStatus('error', { error, attempt: deferred.attempt });
        recordFinalResult('error', { error, attempt: deferred.attempt });
      } finally {
        this.activeJobs.delete(uploadId);
      }
    };

    try {
      useVoeNative = this._shouldUseVoeNativeRemote(task);
      useByseChain = this._shouldUseByseViaVoeChain(task);
      stageRegistered = isMega && this._plannedStagedTasks.has(task);
      if (stageRegistered) {
        stageCoordinator = this._megaStageCoordinator || null;
      }

      if (signal.aborted || this.cancelledJobIds.has(jobId)) {
        const error = 'Abgebrochen';
        emitFinalStatus('aborted', { error, attempt: 0 });
        recordFinalResult('aborted', { error });
        return;
      }
      if (this.stopAfterActive) {
        const error = 'Warteschlange angehalten';
        emitFinalStatus('aborted', { error, attempt: 0 });
        recordFinalResult('aborted', { error });
        return;
      }
      if (!isMega && fileSize <= 0) {
        try {
          fileSize = (await statUploadFile(task.file, admissionSignal)).size;
          if (cachedResult && fileSize > 0) cachedResult.size = fileSize;
        } catch (statErr) {
          if (signal.aborted || this.cancelledJobIds.has(jobId) || this.stopAfterActive || admissionSignal.aborted) {
            throw statErr;
          }
          fileNotFound = true;
        }
      }
      if (fileNotFound) {
        const error = 'Datei nicht gefunden';
        emitFinalStatus('skipped', { error, attempt: 0 });
        recordFinalResult('skipped', { error });
        return;
      }
      if (fileSize <= 0) {
        const error = 'Datei ist leer (0 Bytes)';
        emitFinalStatus('skipped', { error, attempt: 0 });
        recordFinalResult('skipped', { error });
        return;
      }
      if (settings.maxSizeMb > 0 && fileSize > settings.maxSizeMb * 1024 * 1024) {
        const error = `Datei zu groß (Max: ${settings.maxSizeMb} MB)`;
        emitFinalStatus('skipped', { error, attempt: 0 });
        recordFinalResult('skipped', { error });
        return;
      }

      if (isMega && !useVoeNative && !useByseChain && canonicalMegaKey) {
        megaTaskCtx = this._registerMegaStageTask(canonicalMegaKey, {
          task,
          uploadId,
          jobId,
          fileName,
          fileSize,
          maxAttempts,
          enteredHosterUpload: false,
          settled: false,
          lastEmit: 0,
          lastPhase: '',
          lastMode: '',
          lastPct: -1,
          lastSpeedKbs: -1,
          lastAuthWarning: false
        });
        const initialCoord = stageCoordinator || this._megaStageCoordinator;
        if (initialCoord && typeof initialCoord._buildEntrySnapshot === 'function') {
          const currentEntry = initialCoord._plans && initialCoord._plans.get(canonicalMegaKey);
          if (currentEntry) {
            this._emitMegaStageProgress(megaTaskCtx, initialCoord._buildEntrySnapshot(currentEntry));
          }
        }
      }

      if (isMega && !useVoeNative && !useByseChain) {
        await enterMegaStageGate(admissionSignal);
      }

      const initialSlotMeta = isMega
        ? {
          isMega: true,
          isReadyMega: this._isMegaKeyReady(stageCoordinator || this._megaStageCoordinator, canonicalMegaKey),
          canonicalMegaKey
        }
        : localSlotMeta;
      await runtimePerformance.measure('slots.hoster', () => hosterSemaphore.acquire(admissionSignal, initialSlotMeta));
      hosterSlotAcquired = true;

      if (this.stopAfterActive) {
        const error = 'Warteschlange angehalten';
        emitFinalStatus('aborted', { error, attempt: 0 });
        recordFinalResult('aborted', { error });
        return;
      }

      if (!isMega) {
        const ok = await refreshLocalFile(admissionSignal);
        if (!ok) return;
      }

      let fileProbe = null;
      if (!isMega) {
        try {
          fileProbe = await runtimePerformance.measure('file.probe', () => probeFileHead(task.file, 512));
        } catch (err) {
          fileProbe = { ok: false, error: err && err.message, kind: 'unreadable' };
        }
      }
      this._rotLog('upload-start', {
        jobId, hoster: task.hoster, accountId: task.accountId, fileName,
        fileSize,
        sourceType: isMega ? 'mega' : 'local',
        detectedKind: fileProbe && fileProbe.kind ? fileProbe.kind : (isMega ? 'mega-remote' : 'unknown'),
        isVideoLike: !!(fileProbe && fileProbe.isVideoLike),
        headHex: fileProbe && fileProbe.headHex ? fileProbe.headHex.slice(0, 32) : null
      });

      const acquireGlobal = async () => {
        if (globalSemaphore && !globalSlotAcquired) {
          await runtimePerformance.measure('slots.global', () => globalSemaphore.acquire(admissionSignal));
          globalSlotAcquired = true;
        }
      };
      if (!isMega || useVoeNative || useByseChain) {
        if (settings.timeIntervalSec > 0) {
          if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, true);
          try {
            await runtimePerformance.measure('slots.interval', () => this._waitForInterval(task.hoster, settings.timeIntervalSec * 1000, admissionSignal, acquireGlobal));
          } finally {
            if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, false);
          }
        } else {
          await acquireGlobal();
        }
      }

      if (this.stopAfterActive) throw new Error('Warteschlange angehalten');

      leaveQueueAdmission();

      if (failIfAccountUnavailable('pre-job-swap', { jobId, fileName })) return;

      if (useVoeNative) {
        const remoteOutcome = await this._runMegaVoeNativeRemote(task, {
          uploadId, jobId, fileName, fileSize, maxAttempts, signal, releaseSlots, acquireSlots, jobStartedAt
        });
        if (remoteOutcome.outcome === 'done') {
          this._resolveVoeChain(canonicalMegaKey, {
            fileCode: remoteOutcome.result.file_code,
            account: buildVoeChainAccount(remoteOutcome.account, remoteOutcome.apiKey),
            apiKey: remoteOutcome.apiKey
          });
          voeChainHandled = true;
          emitFinalStatus('done', {
            result: remoteOutcome.result,
            elapsed: Math.round((Date.now() - jobStartedAt) / 1000),
            attempt: 1,
            remoteJobMeta: null
          });
          recordFinalResult('done', { result: remoteOutcome.result, attempt: 1 });
          this._emitAccountSucceeded(task);
          return;
        }
        if (remoteOutcome.outcome === 'aborted') {
          const isAutomationPause = !this.cancelledJobIds.has(jobId)
            && !batchSignal.aborted
            && (this._pausedByAutomation(jobAbortController) || (this.stopAfterActive && !signal.aborted));
          const error = isAutomationPause ? 'Warteschlange angehalten' : 'Abgebrochen';
          this._rejectVoeChain(canonicalMegaKey, new Error(error));
          voeChainHandled = true;
          const abortPayload = isAutomationPause ? { error, attempt: 1 } : { error, attempt: 1, remoteJobMeta: null };
          emitFinalStatus('aborted', abortPayload);
          recordFinalResult('aborted', { error, attempt: 1 });
          return;
        }
        if (remoteOutcome.outcome === 'failed') {
          const error = remoteOutcome.error || 'VOE Remote Upload fehlgeschlagen';
          this._rejectVoeChain(canonicalMegaKey, new Error(error));
          voeChainHandled = true;
          emitFinalStatus('error', { error, attempt: 1, remoteJobMeta: null });
          recordFinalResult('error', { error, attempt: 1 });
          return;
        }
        task.remoteResume = null;
        this._emitProgress(uploadId, fileName, task.hoster, {
          accountId: task.accountId,
          jobId,
          status: 'getting-server',
          progress: 0,
          bytesUploaded: 0,
          bytesTotal: fileSize,
          speedKbs: 0,
          elapsed: 0,
          remaining: 0,
          error: null,
          result: null,
          remoteJobMeta: null,
          attempt: 1,
          maxAttempts
        });
        if (failIfAccountUnavailable('pre-job-swap', { jobId, fileName, stage: 'mega-voe-fallback' })) return;
        if (!stageRegistered) {
          stageCoordinator = this._ensureMegaStageCoordinator(this._batchId);
          stageCoordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster], { allowRetry: false });
          stageRegistered = true;
        }
        if (!megaTaskCtx && canonicalMegaKey) {
          megaTaskCtx = this._registerMegaStageTask(canonicalMegaKey, {
            task,
            uploadId,
            jobId,
            fileName,
            fileSize,
            maxAttempts,
            enteredHosterUpload: false,
            settled: false,
            lastEmit: 0,
            lastPhase: '',
            lastMode: '',
            lastPct: -1,
            lastSpeedKbs: -1,
            lastAuthWarning: false
          });
        }
      }

      if (useByseChain) {
        byseChainConsumed = true;
        const chainOutcome = await this._runMegaByseViaVoeChain(task, {
          uploadId, jobId, fileName, fileSize, maxAttempts, signal, releaseSlots, jobStartedAt
        });
        if (chainOutcome.outcome === 'done') {
          emitFinalStatus('done', {
            result: chainOutcome.result,
            elapsed: Math.round((Date.now() - jobStartedAt) / 1000),
            attempt: 1,
            remoteJobMeta: null
          });
          recordFinalResult('done', { result: chainOutcome.result, attempt: 1 });
          this._emitAccountSucceeded(task);
          return;
        }
        if (chainOutcome.outcome === 'aborted') {
          const isAutomationPause = !this.cancelledJobIds.has(jobId)
            && !batchSignal.aborted
            && (this._pausedByAutomation(jobAbortController) || (this.stopAfterActive && !signal.aborted));
          const error = isAutomationPause ? 'Warteschlange angehalten' : 'Abgebrochen';
          const abortPayload = isAutomationPause ? { error, attempt: 1 } : { error, attempt: 1, remoteJobMeta: null };
          emitFinalStatus('aborted', abortPayload);
          recordFinalResult('aborted', { error, attempt: 1 });
          return;
        }
        if (chainOutcome.outcome === 'failed') {
          const error = chainOutcome.error || 'BYSE Remote Upload fehlgeschlagen';
          emitFinalStatus('error', { error, attempt: 1, remoteJobMeta: null });
          recordFinalResult('error', { error, attempt: 1 });
          return;
        }
        task.remoteResume = null;
        this._emitProgress(uploadId, fileName, task.hoster, {
          accountId: task.accountId,
          jobId,
          status: 'getting-server',
          progress: 0,
          bytesUploaded: 0,
          bytesTotal: fileSize,
          speedKbs: 0,
          elapsed: 0,
          remaining: 0,
          error: null,
          result: null,
          remoteJobMeta: null,
          attempt: 1,
          maxAttempts
        });
        if (failIfAccountUnavailable('pre-job-swap', { jobId, fileName, stage: 'mega-byse-fallback' })) return;
        if (!stageRegistered) {
          stageCoordinator = this._ensureMegaStageCoordinator(this._batchId);
          stageCoordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster], { allowRetry: false });
          stageRegistered = true;
        }
        if (!megaTaskCtx && canonicalMegaKey) {
          megaTaskCtx = this._registerMegaStageTask(canonicalMegaKey, {
            task,
            uploadId,
            jobId,
            fileName,
            fileSize,
            maxAttempts,
            enteredHosterUpload: false,
            settled: false,
            lastEmit: 0,
            lastPhase: '',
            lastMode: '',
            lastPct: -1,
            lastSpeedKbs: -1,
            lastAuthWarning: false
          });
        }
      }

      if (isMega) {
        stageCoordinator = stageCoordinator || this._ensureMegaStageCoordinator(this._batchId);
        const coordinator = stageCoordinator;
        if (!stageRegistered) {
          coordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster], { allowRetry: false });
          stageRegistered = true;
        }
        if (!megaTaskCtx && canonicalMegaKey) {
          megaTaskCtx = this._registerMegaStageTask(canonicalMegaKey, {
            task,
            uploadId,
            jobId,
            fileName,
            fileSize,
            maxAttempts,
            enteredHosterUpload: false,
            settled: false,
            lastEmit: 0,
            lastPhase: '',
            lastMode: '',
            lastPct: -1,
            lastSpeedKbs: -1,
            lastAuthWarning: false
          });
        }
        const readyStaged = typeof coordinator.acquireReadyIfVerified === 'function'
          ? await coordinator.acquireReadyIfVerified(canonicalMegaKey, { leaseId: stageLeaseId })
          : (typeof coordinator.getStagedIfReady === 'function'
            ? coordinator.getStagedIfReady(canonicalMegaKey)
            : null);
        let staged;
        if (readyStaged && readyStaged.filePath) {
          releaseStageGate();
          staged = readyStaged;
        } else {
          releaseSlots();
          if (!stageGateHeld) {
            await enterMegaStageGate(signal);
          }
          try {
            staged = await this._acquireMegaStagedFile(task, coordinator, {
              uploadId,
              jobId,
              fileName,
              fileSize,
              maxAttempts,
              signal,
              leaseId: stageLeaseId,
              taskCtx: megaTaskCtx
            });
          } finally {
            releaseStageGate();
          }
        }
        stagedFilePath = staged.filePath;
        if (Number.isFinite(staged.fileSize) && staged.fileSize > 0) {
          fileSize = staged.fileSize;
          if (megaTaskCtx) megaTaskCtx.fileSize = fileSize;
          if (cachedResult) cachedResult.size = fileSize;
        }
        try {
          fileProbe = await runtimePerformance.measure('file.probe', () => probeFileHead(stagedFilePath, 512));
        } catch (err) {
          fileProbe = { ok: false, error: err && err.message, kind: 'unreadable' };
        }
        if (signal.aborted || this.cancelledJobIds.has(jobId)) {
          throw new Error('Aborted');
        }
        if (this.stopAfterActive) {
          throw new Error('Warteschlange angehalten');
        }
        const needSlots = !hosterSlotAcquired || (globalSemaphore && !globalSlotAcquired);
        if (needSlots || settings.timeIntervalSec > 0) {
          this._emitMegaStagedReady(megaTaskCtx, coordinator, canonicalMegaKey);
          const reacquireBundle = this._combineSignals(signal, this.queueAdmissionAbortController.signal);
          try {
            if (!hosterSlotAcquired) {
              const meta = { isMega: true, isReadyMega: Boolean(stagedFilePath), canonicalMegaKey };
              await runtimePerformance.measure('slots.hoster', () => hosterSemaphore.acquire(reacquireBundle.signal, meta));
              hosterSlotAcquired = true;
            }
            if (settings.timeIntervalSec > 0) {
              if (globalSlotAcquired && globalSemaphore) {
                globalSemaphore.release();
                globalSlotAcquired = false;
              }
              const acquireGlobalReacquire = async () => {
                if (globalSemaphore && !globalSlotAcquired) {
                  await runtimePerformance.measure('slots.global', () => globalSemaphore.acquire(reacquireBundle.signal));
                  globalSlotAcquired = true;
                }
              };
              await runtimePerformance.measure('slots.interval', () => this._waitForInterval(task.hoster, settings.timeIntervalSec * 1000, reacquireBundle.signal, acquireGlobalReacquire));
            } else if (globalSemaphore && !globalSlotAcquired) {
              await runtimePerformance.measure('slots.global', () => globalSemaphore.acquire(reacquireBundle.signal));
              globalSlotAcquired = true;
            }
          } finally {
            reacquireBundle.cleanup();
          }
        }
        if (signal.aborted || this.cancelledJobIds.has(jobId)) {
          throw new Error('Aborted');
        }
        if (this.stopAfterActive) {
          throw new Error('Warteschlange angehalten');
        }
        if (failIfAccountUnavailable('pre-job-swap', { jobId, fileName, stage: 'mega-staged' })) return;
      }

      const tryRecoverMegaEnoent = async () => {
        if (!isMega || megaEnoentRecovered || signal.aborted || this.cancelledJobIds.has(jobId) || this.stopAfterActive) {
          return false;
        }
        megaEnoentRecovered = true;
        const coord = stageCoordinator || this._ensureMegaStageCoordinator(this._batchId);
        stageCoordinator = coord;
        if (megaTaskCtx) {
          megaTaskCtx.enteredHosterUpload = false;
          megaTaskCtx.lastPhase = '';
        }
        releaseSlots();
        const restaged = await this._acquireMegaStagedFile(task, coord, {
          uploadId,
          jobId,
          fileName,
          fileSize,
          maxAttempts,
          signal,
          leaseId: stageLeaseId,
          taskCtx: megaTaskCtx,
          forceRestage: true,
          failedFilePath: stagedFilePath
        });
        stagedFilePath = restaged.filePath;
        if (Number.isFinite(restaged.fileSize) && restaged.fileSize > 0) {
          fileSize = restaged.fileSize;
          if (megaTaskCtx) megaTaskCtx.fileSize = fileSize;
          if (cachedResult) cachedResult.size = fileSize;
        }
        this._emitMegaStagedReady(megaTaskCtx, coord, canonicalMegaKey);
        await acquireSlots(signal);
        if (megaTaskCtx) {
          megaTaskCtx.enteredHosterUpload = true;
          this._promoteNextMegaStageLeader(canonicalMegaKey, jobId);
        }
        return true;
      };

      let memoSuspect = null;
      if (fileProbe && fileProbe.isVideoLike === true && task.accountId
          && this._suspectMemoBlocks(task.hoster, task.accountId, fileSize)) {
        memoSuspect = new Error('Bekanntes Größen-Limit auf diesem Account (frühere verdächtige Ablehnung)');
        memoSuspect.fileRejected = true;
        memoSuspect.suspectReject = true;
        lastError = memoSuspect;
        this._rotLog('suspect-memo-skip', {
          jobId, hoster: task.hoster, fileName, accountId: task.accountId, fileSize
        });
      }

      const attemptsAllowed = memoSuspect ? 0 : maxAttempts;
      for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
        finalAttempt = attempt;
        if (signal.aborted || this.stopAfterActive) break;

        if (attempt > 1) {
          this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
            jobId,
            status: 'retrying',
            progress: 0,
            bytesUploaded: 0,
            bytesTotal: fileSize,
            speedKbs: 0,
            elapsed: 0,
            remaining: 0,
            error: lastError ? lastError.message : null,
            result: null,
            attempt,
            maxAttempts
          });
          if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, true);
          try {
            await this._sleepUntilAbortOrStop(3000, signal);
          } finally {
            if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, false);
          }
          if (signal.aborted || this.stopAfterActive) break;
          if (failIfAccountUnavailable('retry-swap', { jobId, fileName, attempt })) return;
        }

        const jobStart = Date.now();
        let lastBytes = 0;
        let lastSpeedTime = jobStart;
        let currentSpeedKbs = 0;
        let lastProgressAt = 0;
        let lastProgressBytes = 0;
        let speedMeasured = false;
        let transferComplete = false;
        let lowSpeedSince = 0;
        let speedAbort = null;
        let speedMonitor = null;
        let uploadSignalBundle = { signal, cleanup() {} };

        try {
          if (!isMega && (attempt > 1 || settings.timeIntervalSec > 0)) {
            const ok = await refreshLocalFile(signal);
            if (!ok) return;
          }

          if (megaTaskCtx && !megaTaskCtx.enteredHosterUpload) {
            megaTaskCtx.enteredHosterUpload = true;
            this._promoteNextMegaStageLeader(canonicalMegaKey, jobId);
          }

          this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
            jobId,
            status: 'getting-server',
            progress: 0,
            bytesUploaded: 0,
            bytesTotal: fileSize,
            speedKbs: 0,
            elapsed: 0,
            remaining: 0,
            error: null,
            result: null,
            ...(isMega ? {
              statusDetail: null,
              megaPhase: null,
              megaStage: null,
              megaMode: null,
              megaPct: null,
              megaDirectSlots: null,
              megaProxySlots: null,
              megaPoolHealthy: null,
              megaSpeedBps: null,
              megaSpeedBytesPerSec: null,
              megaWaitReason: null,
              megaStageLeader: false,
              directSlots: null,
              proxySlots: null,
              activeProxies: null,
              proxyAuthWarning: false
            } : {}),
            attempt,
            maxAttempts
          });

          const throttle = this._createUploadThrottle(task.hoster);

          const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster };
          this.activeJobs.set(uploadId, activeEntry);

          if (settings.restartBelowKbs > 0) {
            speedAbort = new AbortController();
            uploadSignalBundle = this._combineManySignals([signal, speedAbort.signal]);
            speedMonitor = setInterval(() => {
              try {
                if (transferComplete || activeEntry.phase === 'awaiting-confirmation') {
                  if (speedMonitor) {
                    clearInterval(speedMonitor);
                    speedMonitor = null;
                  }
                  return;
                }
                if (lastProgressAt === 0) {
                  lowSpeedSince = 0;
                  return;
                }
                const now = Date.now();
                const stalled = now - lastProgressAt >= 2000;
                const effectiveSpeedKbs = stalled ? 0 : currentSpeedKbs;
                if ((stalled || speedMeasured) && effectiveSpeedKbs < settings.restartBelowKbs) {
                  if (!lowSpeedSince) lowSpeedSince = now;
                  if (now - lowSpeedSince > 6000) {
                    speedAbort.abort();
                  }
                } else {
                  lowSpeedSince = 0;
                }
              } catch (e) { this._rotLog('speed-monitor-error', { jobId, error: e && e.message }); }
            }, 2000);
          }

          let lastEmitTime = 0;
          let emittedFinalTransfer = false;
          const PROGRESS_EMIT_INTERVAL = 250;

          const progressCb = (bytesUploaded, bytesTotal) => {
            if (!isMega) {
              this._touchLocalHosterActivity(task.hoster);
              this._touchLocalTokenActivity(localSlotToken);
            }
            try {
              const now = Date.now();
              if (bytesUploaded > lastProgressBytes) {
                lastProgressBytes = bytesUploaded;
                lastProgressAt = now;
              } else if (lastProgressAt === 0 && bytesUploaded >= 0) {
                lastProgressAt = now;
              }
              const elapsed = Math.round((now - jobStart) / 1000);
              const timeDelta = (now - lastSpeedTime) / 1000;
              if (Number.isFinite(timeDelta) && timeDelta >= 1) {
                const bytesDelta = Math.max(0, bytesUploaded - lastBytes);
                currentSpeedKbs = Math.round(bytesDelta / timeDelta / 1000);
                lastBytes = bytesUploaded;
                lastSpeedTime = now;
                speedMeasured = true;
              }

              activeEntry.speedKbs = currentSpeedKbs;
              this._recordTransferred(activeEntry, bytesUploaded, fileSize);

              const isFinalTransfer = bytesTotal > 0 && bytesUploaded >= bytesTotal;
              if (isFinalTransfer || activeEntry.phase === 'awaiting-confirmation') {
                transferComplete = true;
                if (speedMonitor) {
                  clearInterval(speedMonitor);
                  speedMonitor = null;
                }
              }
              if (isFinalTransfer && emittedFinalTransfer) return;
              if (!isFinalTransfer && now - lastEmitTime < PROGRESS_EMIT_INTERVAL) return;
              lastEmitTime = now;
              if (isFinalTransfer) emittedFinalTransfer = true;

              const emittedBytes = isFinalTransfer ? bytesTotal : bytesUploaded;
              const remaining = isFinalTransfer
                ? 0
                : (currentSpeedKbs > 0 ? Math.round((bytesTotal - bytesUploaded) / (currentSpeedKbs * 1000)) : 0);

              this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
                jobId,
                status: 'uploading',
                progress: isFinalTransfer ? 1 : (bytesTotal > 0 ? Math.min(1, bytesUploaded / bytesTotal) : 0),
                bytesUploaded: emittedBytes,
                bytesTotal,
                speedKbs: currentSpeedKbs,
                elapsed,
                remaining,
                statusDetail: isFinalTransfer ? 'Wird bestätigt…' : null,
                error: null,
                result: null,
                attempt,
                maxAttempts
              });
            } catch {}
          };

          let result;
          enterLocalRead();
          try {
            await this._checkBysePreUploadStorage(task, fileSize, uploadSignalBundle.signal);
            result = await this._executeUpload(buildExecTask(), progressCb, uploadSignalBundle.signal, throttle, fileProbe, { vidmolyJobBaselines });
            leaveLocalRead(true);
          } catch (uploadErr) {
            leaveLocalRead(false);
            throw uploadErr;
          }

          if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');

          if (result.clouddropJob) {
            activeEntry.speedKbs = 0;
            activeEntry.phase = 'awaiting-confirmation';
            deferredUpload = { result, speedKbs: currentSpeedKbs, startedAt: jobStart, attempt, throttle, fileProbe, activeEntry };
            break;
          }

          const elapsed = Math.round((Date.now() - jobStart) / 1000);
          this.sessionBytes += fileSize;
          this.activeJobs.delete(uploadId);

          if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
            this._resolveVoeChain(canonicalMegaKey, {
              fileCode: result.file_code,
              account: buildVoeChainAccount(null, task.apiKey),
              apiKey: task.apiKey || null
            });
            voeChainHandled = true;
          }

          emitFinalStatus('done', {
            result,
            speedKbs: currentSpeedKbs,
            elapsed,
            attempt
          });
          recordFinalResult('done', { result });
          this._emitAccountSucceeded(task);
          return;
        } catch (err) {
          this.activeJobs.delete(uploadId);
          if (!isMega && err && err.code === 'ENOENT' && !signal.aborted && !this.cancelledJobIds.has(jobId)) {
            const error = 'Datei nicht gefunden';
            emitFinalStatus('skipped', { error, attempt });
            recordFinalResult('skipped', { error, attempt });
            return;
          }
          if (isMega && err && err.code === 'ENOENT' && !signal.aborted && !this.cancelledJobIds.has(jobId) && !this.stopAfterActive) {
            if (await tryRecoverMegaEnoent()) {
              attempt -= 1;
              continue;
            }
            lastError = err;
            break;
          }
          if (this._isTransientNetworkError(err)) this._transientErrorTotal++;
          if (err && (err.storageFull === true || err.storageExhausted === true || classifyAccountFailure(err) === 'storage-exhausted')) {
            this._clearStorageCacheForAccount(task.hoster, task.accountId);
          }

          const isSpeedRestart = speedAbort && speedAbort.signal.aborted && !signal.aborted;
          if (!signal.aborted && !isSpeedRestart) {
            const diag = (err && typeof err === 'object' && err.diagnostic) || {};
            lastFailureDetails = normalizeFailureDetails(diag);
            this._rotLog('upload-failure', {
              jobId, hoster: task.hoster, accountId: task.accountId, fileName,
              attempt,
              error: err && err.message ? err.message : String(err),
              fileRejected: !!(err && err.fileRejected),
              accountError: !!(err && err.accountError),
              hosterTransient: !!(err && err.hosterTransient),
              http: diag.http || null,
              contentType: diag.contentType || null,
              detectedKind: (typeof fileProbe !== 'undefined' && fileProbe && fileProbe.kind) ? fileProbe.kind : null,
              isVideoLike: !!(typeof fileProbe !== 'undefined' && fileProbe && fileProbe.isVideoLike),
              headHex: (typeof fileProbe !== 'undefined' && fileProbe && fileProbe.headHex) ? fileProbe.headHex.slice(0, 32) : null,
              payloadSnippet: lastFailureDetails ? lastFailureDetails.responseSnippet || null : null
            });
          }
          if (signal.aborted) {
            lastError = new Error('Abgebrochen');
            break;
          }

          if (this.stopAfterActive) {
            lastError = new Error('Angehalten');
            break;
          }

          if (isSpeedRestart) {
            lastError = new Error('Geschwindigkeit zu niedrig - Neustart');
            if (attempt < maxAttempts) continue;
            break;
          }

          lastError = err;
          if (this._isFileRejectedError(err)) break;
          if (err && err.vidmolyUnconfirmedCode === true) {
            const streak = this._recordVidmolyUnconfirmedStreak(task);
            const hasFallback = this._hasAlternateAccount(task.hoster, task.accountId, new Set([task.accountId]));
            this._rotLog('vidmoly-unconfirmed-code', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, streak, hasFallback, error: err && err.message ? err.message : String(err)
            });
            if (hasFallback || attempt >= Math.min(maxAttempts, 2)) break;
            continue;
          }
          if (this._isHosterTransientError(err)) {
            this._rotLog('hoster-transient', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            if (this._isRetryablePostUploadHosterTransient(err) && attempt < Math.min(maxAttempts, 2)) {
              continue;
            }
            break;
          }
          if (this._shouldSkipRetryOnAccountError(err)) {
            this._rotLog('fast-fail', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            break;
          }
          if (err && err.code === 'FILE_CHANGED_MID_UPLOAD') {
            if (attempt >= maxAttempts) break;
            continue;
          }
          if (!this._isTransientNetworkError(err) &&
              this._hasPendingOverride(task.hoster, task.accountId)) {
            this._rotLog('try-alternate-after-fail', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            break;
          }
          if (attempt >= maxAttempts) break;
        } finally {
          if (speedMonitor) {
            clearInterval(speedMonitor);
            speedMonitor = null;
          }
          uploadSignalBundle.cleanup();
        }
      }

      if (deferredUpload) return await finishDeferredUpload(deferredUpload);

      const wasStopped = this.stopAfterActive && !signal.aborted;
      const wasAborted = signal.aborted || this.cancelledJobIds.has(jobId);
      if (wasStopped || wasAborted) {
        const error = wasStopped ? 'Warteschlange angehalten' : 'Abgebrochen';
        emitFinalStatus('aborted', { error });
        recordFinalResult('aborted', { error });
        return;
      }

      // Account rotation: mark the current account failed (if not already),
      // wait for main to resolve the next fallback, then retry. Loops so
      // A → B → C → ... works for hosters with 3+ accounts.
      //
      // CRITICAL: we must ALWAYS check for an existing override, even if this
      // account is already in _failedAccounts (e.g. another concurrent job
      // already marked it failed). Otherwise the second job falls straight
      // through to final-error instead of using the already-resolved fallback.
      this._rotLog('retries-exhausted', {
        jobId, hoster: task.hoster, fileName, accountId: task.accountId,
        lastError: lastError ? lastError.message : null
      });
      // File-specific rejection → same file will get the same verdict on
      // every other account, rotation is pointless. Don't blacklist, don't
      // retry siblings, just fail this file cleanly.
      //
      // EXCEPT suspect rejections (err.suspectReject, e.g. byse "Not video
      // file format" on a probe-verified video): those verdicts are
      // account-conditional in practice (per-account size tiers), so the file
      // gets one attempt on each remaining account — WITHOUT blacklisting the
      // current one, which keeps working for files the hoster does accept.
      if (this._isFileRejectedError(lastError)) {
        if (lastError.suspectReject === true && fileProbe && fileProbe.isVideoLike === true) {
          this._noteSuspectReject(task.hoster, task.accountId, fileSize);
          const alt = await this._trySuspectRejectAlternates(buildExecTask(), { uploadId, jobId, fileName, fileSize, settings, signal, fileProbe });
          if (alt) {
            if (alt.account) {
              task.accountId = alt.account.accountId;
              task.accountLabel = alt.account.accountLabel;
              task.authType = alt.account.authType;
              task.username = alt.account.username;
              task.password = alt.account.password;
              task.apiKey = alt.account.apiKey;
            }
            if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
              this._resolveVoeChain(canonicalMegaKey, {
                fileCode: alt.result.file_code,
                account: buildVoeChainAccount(null, task.apiKey),
                apiKey: task.apiKey || null
              });
              voeChainHandled = true;
            }
            if (signal.aborted || this.cancelledJobIds.has(jobId)) {
              const error = 'Abgebrochen';
              emitFinalStatus('aborted', { error });
              recordFinalResult('aborted', { error });
              return;
            }
            emitFinalStatus('done', { result: alt.result, speedKbs: alt.speedKbs, elapsed: alt.elapsed, attempt: 1 });
            recordFinalResult('done', { result: alt.result });
            this._emitAccountSucceeded(task);
            return;
          }
          const stoppedInAlternates = this.stopAfterActive && !signal.aborted;
          const abortedInAlternates = signal.aborted || this.cancelledJobIds.has(jobId);
          if (stoppedInAlternates || abortedInAlternates) {
            const error = stoppedInAlternates ? 'Warteschlange angehalten' : 'Abgebrochen';
            emitFinalStatus('aborted', { error });
            recordFinalResult('aborted', { error });
            return;
          }
        }
        this._rotLog('skip-rotation-file-rejected', {
          jobId, hoster: task.hoster, fileName, accountId: task.accountId,
          lastError: lastError ? lastError.message : null
        });
        const error = lastError.message || 'Datei abgelehnt';
        emitFinalStatus('error', { error });
        recordFinalResult('error', { error });
        return;
      }
      // Hoster-side transient flake → identical handling to network-transient:
      // the account is fine, don't blacklist it, just fail this file. Critical
      // to keep the account usable across batches — otherwise one empty-form
      // response poisons every subsequent batch with `pre-job-swap-blocked`.
      if (this._isHosterTransientError(lastError)) {
        this._rotLog('skip-rotation-hoster-transient', {
          jobId, hoster: task.hoster, fileName, accountId: task.accountId,
          lastError: lastError ? lastError.message : null
        });
        const error = lastError.message || 'Hoster-Backend lieferte leeres Ergebnis';
        emitFinalStatus('error', { error });
        recordFinalResult('error', { error });
        return;
      }
      // If the reason for failure was a transient network error we do NOT
      // blacklist the account. Other jobs on the same account in this batch
      // can still try fresh. This file just errors out for now.
      if (
        this._isTransientNetworkError(lastError)
        || (lastError && (lastError.code === 'FILE_CHANGED_MID_UPLOAD' || (isMega && lastError.code === 'ENOENT')))
      ) {
        this._rotLog('skip-rotation-transient', {
          jobId, hoster: task.hoster, fileName, accountId: task.accountId,
          lastError: lastError ? lastError.message : null
        });
        const error = lastError.message || 'Netzwerkfehler';
        emitFinalStatus('error', { error });
        recordFinalResult('error', { error });
        return;
      }
      const attemptedAccounts = new Set([task.accountId]);
      while (task.accountId) {
        if (signal.aborted || this.stopAfterActive) break;
        if (
          this._isFileRejectedError(lastError)
          || this._isHosterTransientError(lastError)
          || this._isTransientNetworkError(lastError)
          || (lastError && lastError.code === 'FILE_CHANGED_MID_UPLOAD')
        ) {
          this._rotLog('skip-rotation-after-rotate', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId,
            lastError: lastError ? lastError.message : null
          });
          break;
        }
        let pauseMode = classifyAccountFailure(lastError);
        if (
          pauseMode === 'none'
          && lastError
          && lastError.vidmolyUnconfirmedCode === true
          && this._getVidmolyUnconfirmedStreak(task) >= 2
          && this._hasAlternateAccount(task.hoster, task.accountId, new Set([task.accountId]))
        ) {
          pauseMode = 'cooldown';
        }
        const alreadyMarked = this._failedAccounts.has(task.hoster + ':' + task.accountId);
        if (pauseMode !== 'none' && !alreadyMarked) {
          this._failedAccounts.set(task.hoster + ':' + task.accountId, true);
          if (task.hoster === 'doodstream.com') {
            this._clearDoodDerivedApiKey(task);
            this._invalidateDoodstreamSession(task);
          } else if (task.hoster === 'vidmoly.me') {
            this._clearVidmolySessionCache(task);
          }
          this._rotLog('mark-failed', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId,
            lastError: lastError ? lastError.message : null
          });
          this.emit('account-paused', {
            hoster: task.hoster,
            accountId: task.accountId,
            mode: pauseMode
          });
          this.emit('account-failed', { hoster: task.hoster, accountId: task.accountId });
          if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, true);
          try {
            await this._sleepUntilAbortOrStop(800, signal);
          } finally {
            if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, false);
          }
          if (signal.aborted || this.stopAfterActive) break;
        } else if (alreadyMarked) {
          this._rotLog('already-marked', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId
          });
        } else {
          this._rotLog('skip-account-pause', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId,
            lastError: lastError ? lastError.message : null
          });
        }
        const override = this._takeFallbackAccount(task.hoster, task.accountId, attemptedAccounts);
        if (!override) {
          this._rotLog('rotation-end', {
            jobId, hoster: task.hoster, fileName, reason: 'no-override-set',
            lastFailedAccountId: task.accountId
          });
          break;
        }
        if (this._failedAccounts.has(task.hoster + ':' + override.id)) {
          this._rotLog('rotation-end', {
            jobId, hoster: task.hoster, fileName, reason: 'override-already-failed',
            overrideId: override.id, lastFailedAccountId: task.accountId
          });
          break;
        }
        if (override.id === task.accountId) {
          this._rotLog('rotation-end', {
            jobId, hoster: task.hoster, fileName, reason: 'override-same-as-current',
            lastFailedAccountId: task.accountId
          });
          break;
        }
        this._rotLog('rotate', {
          jobId, hoster: task.hoster, fileName,
          fromAccountId: task.accountId, toAccountId: override.id
        });
        this._applyAccountCredentials(task, override);
        attemptedAccounts.add(override.id);
        this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
          jobId, status: 'retrying', progress: 0, bytesUploaded: 0, bytesTotal: fileSize,
          speedKbs: 0, elapsed: 0, remaining: 0,
          error: 'Account-Wechsel zu Fallback', result: null, attempt: 1, maxAttempts
        });
        // Retry loop with the new account. On exhausted failure, the while
        // loop iterates: marks this account failed too, asks main for the next
        // fallback, and so on.
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          finalAttempt = attempt;
          if (signal.aborted || this.stopAfterActive) break;
          if (attempt > 1) {
            this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
              jobId, status: 'retrying', progress: 0, bytesUploaded: 0, bytesTotal: fileSize,
              speedKbs: 0, elapsed: 0, remaining: 0,
              error: lastError ? lastError.message : '', result: null, attempt, maxAttempts
            });
            if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, true);
            try {
              await this._sleepUntilAbortOrStop(3000, signal);
            } finally {
              if (localSlotToken) this._setLocalSlotTokenSuspended(localSlotToken, false);
            }
            if (signal.aborted || this.stopAfterActive) break;
          }
          const jobStart = Date.now();
          let lastBytes = 0;
          let lastSpeedTime = jobStart;
          let currentSpeedKbs = 0;
          let lastProgressAt = 0;
          let lastProgressBytes = 0;
          let speedMeasured = false;
          let transferComplete = false;
          let lowSpeedSince = 0;
          let speedAbort = null;
          let speedMonitor = null;
          let uploadSignalBundle = { signal, cleanup() {} };
          try {
            if (!isMega) {
              const ok = await refreshLocalFile(signal);
              if (!ok) return;
            }
            const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster };
            this.activeJobs.set(uploadId, activeEntry);

            if (settings.restartBelowKbs > 0) {
              speedAbort = new AbortController();
              uploadSignalBundle = this._combineManySignals([signal, speedAbort.signal]);
              speedMonitor = setInterval(() => {
                try {
                  if (transferComplete || activeEntry.phase === 'awaiting-confirmation') {
                    if (speedMonitor) {
                      clearInterval(speedMonitor);
                      speedMonitor = null;
                    }
                    return;
                  }
                  if (lastProgressAt === 0) {
                    lowSpeedSince = 0;
                    return;
                  }
                  const now = Date.now();
                  const stalled = now - lastProgressAt >= 2000;
                  const effectiveSpeedKbs = stalled ? 0 : currentSpeedKbs;
                  if ((stalled || speedMeasured) && effectiveSpeedKbs < settings.restartBelowKbs) {
                    if (!lowSpeedSince) lowSpeedSince = now;
                    if (now - lowSpeedSince > 6000) {
                      speedAbort.abort();
                    }
                  } else {
                    lowSpeedSince = 0;
                  }
                } catch (e) { this._rotLog('speed-monitor-error', { jobId, error: e && e.message }); }
              }, 2000);
            }

            let lastEmitTime = 0;
            let emittedFinalTransfer = false;
            const PROGRESS_EMIT_INTERVAL = 250;
            const progressCb = (bytesUploaded, bytesTotal) => {
              if (!isMega) {
                this._touchLocalHosterActivity(task.hoster);
                this._touchLocalTokenActivity(localSlotToken);
              }
              try {
                const now = Date.now();
                if (bytesUploaded > lastProgressBytes) {
                  lastProgressBytes = bytesUploaded;
                  lastProgressAt = now;
                } else if (lastProgressAt === 0 && bytesUploaded >= 0) {
                  lastProgressAt = now;
                }
                const timeDelta = (now - lastSpeedTime) / 1000;
                if (Number.isFinite(timeDelta) && timeDelta >= 1) {
                  currentSpeedKbs = Math.round(Math.max(0, bytesUploaded - lastBytes) / timeDelta / 1000);
                  lastBytes = bytesUploaded;
                  lastSpeedTime = now;
                  speedMeasured = true;
                }
                activeEntry.speedKbs = currentSpeedKbs;
                this._recordTransferred(activeEntry, bytesUploaded, fileSize);
                const isFinalTransfer = bytesTotal > 0 && bytesUploaded >= bytesTotal;
                if (isFinalTransfer || activeEntry.phase === 'awaiting-confirmation') {
                  transferComplete = true;
                  if (speedMonitor) {
                    clearInterval(speedMonitor);
                    speedMonitor = null;
                  }
                }
                if (isFinalTransfer && emittedFinalTransfer) return;
                if (!isFinalTransfer && now - lastEmitTime < PROGRESS_EMIT_INTERVAL) return;
                lastEmitTime = now;
                if (isFinalTransfer) emittedFinalTransfer = true;
                const elapsed = Math.round((now - jobStart) / 1000);
                const emittedBytes = isFinalTransfer ? bytesTotal : bytesUploaded;
                const remaining = isFinalTransfer
                  ? 0
                  : (currentSpeedKbs > 0 ? Math.round((bytesTotal - bytesUploaded) / (currentSpeedKbs * 1000)) : 0);
                this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
                  jobId, status: 'uploading',
                  progress: isFinalTransfer ? 1 : (bytesTotal > 0 ? Math.min(1, bytesUploaded / bytesTotal) : 0),
                  bytesUploaded: emittedBytes, bytesTotal, speedKbs: currentSpeedKbs,
                  elapsed, remaining,
                  statusDetail: isFinalTransfer ? 'Wird bestätigt…' : null,
                  error: null, result: null, attempt, maxAttempts
                });
              } catch {}
            };

            const throttle = this._createUploadThrottle(task.hoster);

            let result;
            enterLocalRead();
            try {
              await this._checkBysePreUploadStorage(task, fileSize, uploadSignalBundle.signal);
              result = await this._executeUpload(buildExecTask(), progressCb, uploadSignalBundle.signal, throttle, fileProbe, { vidmolyJobBaselines });
              leaveLocalRead(true);
            } catch (uploadErr) {
              leaveLocalRead(false);
              throw uploadErr;
            }
            if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
            if (result.clouddropJob) {
              activeEntry.speedKbs = 0;
              activeEntry.phase = 'awaiting-confirmation';
              deferredUpload = { result, speedKbs: currentSpeedKbs, startedAt: jobStart, attempt, throttle, fileProbe, activeEntry };
              break;
            }
            this.activeJobs.delete(uploadId);
            this.sessionBytes += fileSize;
            if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
              this._resolveVoeChain(canonicalMegaKey, {
                fileCode: result.file_code,
                account: buildVoeChainAccount(null, task.apiKey),
                apiKey: task.apiKey || null
              });
              voeChainHandled = true;
            }
            emitFinalStatus('done', { result, speedKbs: currentSpeedKbs, elapsed: Math.round((Date.now() - jobStart) / 1000), attempt });
            recordFinalResult('done', { result });
            this._emitAccountSucceeded(task);
            return;
          } catch (err) {
            this.activeJobs.delete(uploadId);
            if (!isMega && err && err.code === 'ENOENT' && !signal.aborted && !this.cancelledJobIds.has(jobId)) {
              const error = 'Datei nicht gefunden';
              emitFinalStatus('skipped', { error, attempt });
              recordFinalResult('skipped', { error, attempt });
              return;
            }
            if (isMega && err && err.code === 'ENOENT' && !signal.aborted && !this.cancelledJobIds.has(jobId) && !this.stopAfterActive) {
              if (await tryRecoverMegaEnoent()) {
                attempt -= 1;
                continue;
              }
              lastError = err;
              break;
            }
            if (this._isTransientNetworkError(err)) this._transientErrorTotal++;
            lastError = err;
            lastFailureDetails = normalizeFailureDetails(err && err.diagnostic);
            if (err && (err.storageFull === true || err.storageExhausted === true || classifyAccountFailure(err) === 'storage-exhausted')) {
              this._clearStorageCacheForAccount(task.hoster, task.accountId);
            }
            const isSpeedRestart = speedAbort && speedAbort.signal.aborted && !signal.aborted;
            if (!signal.aborted && !isSpeedRestart) {
              this._rotLog('upload-failure', {
                jobId, hoster: task.hoster, accountId: task.accountId, fileName,
                attempt,
                error: err && err.message ? err.message : String(err),
                fileRejected: !!(err && err.fileRejected),
                accountError: !!(err && err.accountError),
                hosterTransient: !!(err && err.hosterTransient),
                rotationRetry: true
              });
            }
            if (signal.aborted || this.stopAfterActive) break;
            if (isSpeedRestart) {
              lastError = new Error('Geschwindigkeit zu niedrig - Neustart');
              if (attempt < maxAttempts) continue;
              break;
            }
            if (this._isFileRejectedError(err)) break;
            if (err && err.vidmolyUnconfirmedCode === true) {
              const streak = this._recordVidmolyUnconfirmedStreak(task);
              const hasFallback = this._hasAlternateAccount(task.hoster, task.accountId, attemptedAccounts);
              this._rotLog('vidmoly-unconfirmed-code', {
                jobId, hoster: task.hoster, fileName, accountId: task.accountId,
                attempt, streak, hasFallback, rotationRetry: true,
                error: err && err.message ? err.message : String(err)
              });
              if (hasFallback || attempt >= Math.min(maxAttempts, 2)) break;
              continue;
            }
            if (this._isHosterTransientError(err)) {
              if (this._isRetryablePostUploadHosterTransient(err) && attempt < Math.min(maxAttempts, 2)) {
                continue;
              }
              break;
            }
            if (err && err.code === 'FILE_CHANGED_MID_UPLOAD') {
              if (attempt >= maxAttempts) break;
              continue;
            }
            if (this._shouldSkipRetryOnAccountError(err)) {
              this._rotLog('fast-fail', {
                jobId, hoster: task.hoster, fileName, accountId: task.accountId,
                attempt, error: err && err.message ? err.message : String(err), rotationRetry: true
              });
              break;
            }
            if (attempt >= maxAttempts) break;
          } finally {
            if (speedMonitor) {
              clearInterval(speedMonitor);
              speedMonitor = null;
            }
            uploadSignalBundle.cleanup();
          }
        }
        if (deferredUpload) break;
      }

      if (deferredUpload) return await finishDeferredUpload(deferredUpload);

      const stoppedLate = this.stopAfterActive && !signal.aborted;
      const abortedLate = signal.aborted || this.cancelledJobIds.has(jobId);
      if (stoppedLate || abortedLate) {
        const error = stoppedLate ? 'Warteschlange angehalten' : 'Abgebrochen';
        emitFinalStatus('aborted', { error });
        recordFinalResult('aborted', { error });
        return;
      }
      const error = lastError && lastError.message ? lastError.message : 'Unbekannter Fehler';
      const isMegaStageError = Boolean(lastError && (lastError.isMegaStageError || lastError.code === 'MEGA_PROXY_AUTH_REQUIRED'));
      const proxyAuthWarning = Boolean(lastError && lastError.code === 'MEGA_PROXY_AUTH_REQUIRED');
      this._rotLog('final-error', {
        jobId, hoster: task.hoster, fileName, lastFailedAccountId: task.accountId, error
      });
      emitFinalStatus('error', { error, isMegaStageError, proxyAuthWarning });
      recordFinalResult('error', { error });
    } catch (err) {
      const wasStopped = this.stopAfterActive && !signal.aborted;
      const error = wasStopped
        ? 'Warteschlange angehalten'
        : (signal.aborted || this.cancelledJobIds.has(jobId) ? 'Abgebrochen' : (err && err.message ? err.message : 'Unbekannter Fehler'));
      const status = signal.aborted || this.cancelledJobIds.has(jobId) || wasStopped ? 'aborted' : 'error';
      const isMegaStageError = status === 'error' && Boolean(err && (err.isMegaStageError || err.code === 'MEGA_PROXY_AUTH_REQUIRED'));
      const proxyAuthWarning = status === 'error' && Boolean(err && err.code === 'MEGA_PROXY_AUTH_REQUIRED');
      emitFinalStatus(status, { error, isMegaStageError, proxyAuthWarning });
      recordFinalResult(status === 'error' ? 'error' : 'aborted', { error });
    } finally {
      if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
        this._rejectVoeChain(canonicalMegaKey, lastError || new Error('VOE Upload fehlgeschlagen'));
        voeChainHandled = true;
      }
      if (useByseChain && !byseChainConsumed) {
        this._consumeVoeChainEntry(canonicalMegaKey, this._voeChainMap.get(canonicalMegaKey));
        byseChainConsumed = true;
      }
      leaveLocalRead(finalStatus === 'done');
      releaseStageGate();
      releaseSlots();
      if (!isMega) {
        this._unregisterLocalTaskForScheduling(task);
      }
      this.activeJobs.delete(uploadId);
      if (this.jobAbortControllers.get(jobId) === jobAbortController) {
        this.jobAbortControllers.delete(jobId);
      }
      this._batchJobIds.delete(jobId);
      this.cancelledJobIds.delete(jobId);
      this.pendingCancelledJobIds.delete(jobId);
      leaveQueueAdmission();
      if (megaTaskCtx) {
        megaTaskCtx.settled = true;
        this._unregisterMegaStageTask(canonicalMegaKey, jobId);
      }
      const coord = stageCoordinator || this._megaStageCoordinator;
      if (coord) {
        const preserveForShutdown = this._shutdownAbort === true && finalStatus !== 'done';
        const isLastErrorMegaStage = Boolean(lastError && (lastError.isMegaStageError || lastError.code === 'MEGA_PROXY_AUTH_REQUIRED'));
        const isAlreadyStagedReady = Boolean(stagedFilePath)
          || Boolean(canonicalMegaKey && typeof coord.getStagedIfReady === 'function' && coord.getStagedIfReady(canonicalMegaKey));
        const preserveOnError = isAlreadyStagedReady
          && (!lastError || lastError.code !== 'ENOENT')
          && (
            preserveForShutdown
            || (
              finalStatus === 'error'
              && !isLastErrorMegaStage
              && !signal.aborted
              && !(this.abortController && this.abortController.signal && this.abortController.signal.aborted)
            )
          );
        if (stageRegistered) {
          await Promise.resolve().then(() => coord.releaseHoster(canonicalMegaKey, task.hoster, { leaseId: stageLeaseId, preserveOnError, forShutdown: preserveForShutdown })).catch(() => {});
        } else if (stageLeaseId && typeof coord.releaseLease === 'function') {
          await Promise.resolve().then(() => coord.releaseLease(canonicalMegaKey, stageLeaseId, { preserveOnError, forShutdown: preserveForShutdown })).catch(() => {});
        }
      }
      this.emit('job-settled', {
        jobId,
        sourceCleanupToken: isMega ? null : (task.sourceCleanupToken || null),
        file: task.file,
        hoster: task.hoster,
        status: finalStatus
      });
    }
  }

  async _trySuspectRejectAlternates(task, ctx) {
    const { uploadId, jobId, fileName, fileSize, signal, fileProbe } = ctx;
    const pool = this.accountPools && Array.isArray(this.accountPools[task.hoster])
      ? this.accountPools[task.hoster]
      : [];
    const original = {
      accountId: task.accountId,
      accountLabel: task.accountLabel,
      authType: task.authType,
      username: task.username,
      password: task.password,
      apiKey: task.apiKey
    };
    const goodId = this._suspectGoodAccounts.get(task.hoster);
    const ordered = [];
    for (const account of pool) {
      if (account && account.id === goodId) ordered.unshift(account);
      else ordered.push(account);
    }
    const tried = new Set([task.accountId]);
    let attempted = 0;
    for (const account of ordered) {
      if (signal.aborted || this.stopAfterActive) break;
      if (!account || !account.id || tried.has(account.id)) continue;
      if (this._failedAccounts.has(task.hoster + ':' + account.id)) continue;
      tried.add(account.id);
      if (this._suspectMemoBlocks(task.hoster, account.id, fileSize)) {
        this._rotLog('suspect-memo-skip-alt', {
          jobId, hoster: task.hoster, fileName, accountId: account.id, fileSize
        });
        continue;
      }
      attempted += 1;
      this._rotLog('suspect-reject-alt', {
        jobId, hoster: task.hoster, fileName, fromAccountId: task.accountId, toAccountId: account.id
      });
      this._applyAccountCredentials(task, account);
      this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
        jobId, status: 'retrying', progress: 0, bytesUploaded: 0, bytesTotal: fileSize,
        speedKbs: 0, elapsed: 0, remaining: 0,
        error: 'Ablehnung verdächtig - Versuch auf anderem Account', result: null, attempt: 1, maxAttempts: 1
      });
      const jobStart = Date.now();
      let lastBytes = 0;
      let lastSpeedTime = jobStart;
      let currentSpeedKbs = 0;
      const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster };
      this.activeJobs.set(uploadId, activeEntry);
      let lastEmitTime = 0;
      let emittedFinalTransfer = false;
      const PROGRESS_EMIT_INTERVAL = 250;
      const progressCb = (bytesUploaded, bytesTotal) => {
        try {
          const now = Date.now();
          const timeDelta = (now - lastSpeedTime) / 1000;
          if (Number.isFinite(timeDelta) && timeDelta >= 1) {
            currentSpeedKbs = Math.round(Math.max(0, bytesUploaded - lastBytes) / timeDelta / 1000);
            lastBytes = bytesUploaded;
            lastSpeedTime = now;
          }
          activeEntry.speedKbs = currentSpeedKbs;
          this._recordTransferred(activeEntry, bytesUploaded, fileSize);
          const isFinalTransfer = bytesTotal > 0 && bytesUploaded >= bytesTotal;
          if (isFinalTransfer && emittedFinalTransfer) return;
          if (!isFinalTransfer && now - lastEmitTime < PROGRESS_EMIT_INTERVAL) return;
          lastEmitTime = now;
          if (isFinalTransfer) emittedFinalTransfer = true;
          const elapsed = Math.round((now - jobStart) / 1000);
          const emittedBytes = isFinalTransfer ? bytesTotal : bytesUploaded;
          const remaining = isFinalTransfer
            ? 0
            : (currentSpeedKbs > 0 ? Math.round((bytesTotal - bytesUploaded) / (currentSpeedKbs * 1000)) : 0);
          this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
            jobId, status: 'uploading',
            progress: isFinalTransfer ? 1 : (bytesTotal > 0 ? Math.min(1, bytesUploaded / bytesTotal) : 0),
            bytesUploaded: emittedBytes, bytesTotal, speedKbs: currentSpeedKbs,
            elapsed, remaining,
            statusDetail: isFinalTransfer ? 'Wird bestätigt…' : null,
            error: null, result: null, attempt: 1, maxAttempts: 1
          });
        } catch {}
      };
      const throttle = this._createUploadThrottle(task.hoster);
      const releaseAltLocalRead = !this._isMegaTask(task)
        ? this._enterLocalFileRead(task.hoster, this._canonicalLocalFileKey(task.file))
        : () => {};
      try {
        await this._checkBysePreUploadStorage(task, fileSize, signal);
        const result = await this._executeUpload(task, progressCb, signal, throttle, fileProbe);
        releaseAltLocalRead(true);
        if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
        this.activeJobs.delete(uploadId);
        this.sessionBytes += fileSize;
        this._suspectGoodAccounts.set(task.hoster, account.id);
        return {
          result,
          speedKbs: currentSpeedKbs,
          elapsed: Math.round((Date.now() - jobStart) / 1000),
          account: {
            accountId: task.accountId,
            accountLabel: task.accountLabel,
            authType: task.authType,
            username: task.username,
            password: task.password,
            apiKey: task.apiKey
          }
        };
      } catch (err) {
        releaseAltLocalRead(false);
        this.activeJobs.delete(uploadId);
        if (!signal.aborted) {
          this._rotLog('upload-failure', {
            jobId, hoster: task.hoster, accountId: task.accountId, fileName,
            attempt: 1,
            error: err && err.message ? err.message : String(err),
            fileRejected: !!(err && err.fileRejected),
            accountError: !!(err && err.accountError),
            hosterTransient: !!(err && err.hosterTransient),
            suspectAlternate: true
          });
        }
        if (signal.aborted || this.stopAfterActive) break;
        if (err && err.suspectReject === true) {
          this._noteSuspectReject(task.hoster, account.id, fileSize);
        }
        const pauseMode = classifyAccountFailure(err);
        if (pauseMode === 'storage-exhausted' || (err && (err.storageFull === true || err.storageExhausted === true))) {
          this._clearStorageCacheForAccount(task.hoster, account.id);
        }
        if (err && (err.accountError === true || pauseMode !== 'none')) {
          const key = task.hoster + ':' + account.id;
          if (pauseMode === 'none' || this._failedAccounts.has(key)) continue;
          this._failedAccounts.set(key, true);
          if (task.hoster === 'doodstream.com') {
            this._clearDoodDerivedApiKey(task);
            this._invalidateDoodstreamSession(task);
          } else if (task.hoster === 'vidmoly.me') {
            this._clearVidmolySessionCache(task);
          }
          this._rotLog('mark-failed', {
            jobId, hoster: task.hoster, fileName, accountId: account.id,
            lastError: err && err.message ? err.message : String(err),
            suspectAlternate: true
          });
          this.emit('account-paused', {
            hoster: task.hoster,
            accountId: account.id,
            mode: pauseMode
          });
          this.emit('account-failed', {
            hoster: task.hoster,
            accountId: account.id
          });
        }
      }
    }
    task.accountId = original.accountId;
    task.accountLabel = original.accountLabel;
    task.authType = original.authType;
    task.username = original.username;
    task.password = original.password;
    task.apiKey = original.apiKey;
    if (!signal.aborted && !this.stopAfterActive) {
      this._rotLog('suspect-reject-exhausted', {
        jobId, hoster: task.hoster, fileName, alternatesTried: attempted
      });
    }
    return null;
  }

  async _executeUpload(task, progressCb, signal, throttle, fileProbe, execOpts) {
    const result = await this._executeUploadUnchecked(task, progressCb, signal, throttle, fileProbe, execOpts);
    if (task.hoster === 'clouddrop.cc' && result && result.clouddropJob) return result;
    const confirmed = assertUploadConfirmation(result, task.hoster);
    if (confirmed && confirmed.file_code) {
      if (task.hoster === 'byse.sx' && task.apiKey) {
        this._recordBaselineCode('byse.sx', task.apiKey, confirmed.file_code);
      } else if (task.hoster === 'doodstream.com') {
        const apiKey = task.apiKey || this._doodDerivedApiKeys.get(task.accountId || task.username);
        if (apiKey) this._recordBaselineCode('doodstream.com', apiKey, confirmed.file_code);
      } else if (task.hoster === 'vidmoly.me') {
        this._recordVidmolyClaimedCode(task, confirmed.file_code);
      }
    }
    return confirmed;
  }

  async _awaitDeferredUpload(task, deferred, ctx) {
    const { uploadId, jobId, fileName, fileSize, signal, fileProbe, maxAttempts, releaseSlots, acquireSlots } = ctx;
    let pendingJob = deferred.result.clouddropJob;
    let reuploaded = false;
    const deferredEntry = deferred.activeEntry || { jobId, speedKbs: 0, bytesUploaded: fileSize, hoster: task.hoster, phase: 'awaiting-confirmation' };
    for (;;) {
      releaseSlots();
      deferredEntry.speedKbs = 0;
      deferredEntry.phase = 'awaiting-confirmation';
      this.activeJobs.set(uploadId, deferredEntry);
      const emitServerState = (state) => this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
        jobId, status: 'uploading', progress: 1, bytesUploaded: fileSize, bytesTotal: fileSize,
        speedKbs: 0, elapsed: 0, remaining: 0, error: null, result: null,
        statusDetail: state && state.retrying ? 'Wird automatisch wiederholt' : 'Verarbeitung auf Clouddrop',
        attempt: deferred.attempt, maxAttempts
      });
      emitServerState(null);
      try {
        return assertUploadConfirmation(await pendingJob.wait(signal, emitServerState), task.hoster);
      } catch (err) {
        if (reuploaded || !err || err.expressReupload !== true || signal.aborted || this.stopAfterActive) throw err;
        reuploaded = true;
        this._rotLog('express-reupload', {
          jobId, hoster: task.hoster, accountId: task.accountId, fileName, error: err.message
        });
        this._emitProgress(uploadId, fileName, task.hoster, { accountId: task.accountId,
          jobId, status: 'retrying', progress: 0, bytesUploaded: 0, bytesTotal: fileSize,
          speedKbs: 0, elapsed: 0, remaining: 0,
          error: 'Express-Upload fehlgeschlagen, neuer Upload aus der Quelldatei', result: null, attempt: 1, maxAttempts: 1
        });
        await acquireSlots();
        if (this.stopAfterActive) throw new Error('Warteschlange angehalten');
        const result = await this._reuploadFromSource(task, { uploadId, jobId, fileName, fileSize, signal, fileProbe, throttle: deferred.throttle });
        if (!result.clouddropJob) return result;
        pendingJob = result.clouddropJob;
      }
    }
  }

  async _reuploadFromSource(task, ctx) {
    const { uploadId, jobId, fileName, fileSize, signal, fileProbe, throttle } = ctx;
    const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster };
    this.activeJobs.set(uploadId, activeEntry);
    let lastEmitTime = 0;
    let emittedFinalTransfer = false;
    const PROGRESS_EMIT_INTERVAL = 250;
    const progressCb = (bytesUploaded, bytesTotal) => {
      this._recordTransferred(activeEntry, bytesUploaded, fileSize);
      const now = Date.now();
      const isFinalTransfer = bytesTotal > 0 && bytesUploaded >= bytesTotal;
      if (isFinalTransfer && emittedFinalTransfer) return;
      if (!isFinalTransfer && now - lastEmitTime < PROGRESS_EMIT_INTERVAL) return;
      lastEmitTime = now;
      if (isFinalTransfer) emittedFinalTransfer = true;
      this._emitProgress(uploadId, fileName, task.hoster, {
        accountId: task.accountId,
        jobId,
        status: 'uploading',
        progress: isFinalTransfer ? 1 : (bytesTotal > 0 ? Math.min(1, bytesUploaded / bytesTotal) : 0),
        bytesUploaded: isFinalTransfer ? bytesTotal : bytesUploaded,
        bytesTotal,
        speedKbs: 0,
        elapsed: 0,
        remaining: 0,
        error: null,
        result: null,
        attempt: 1,
        maxAttempts: 1
      });
    };
    const releaseReuploadLocalRead = !this._isMegaTask(task)
      ? this._enterLocalFileRead(task.hoster, this._canonicalLocalFileKey(task.file))
      : () => {};
    let result;
    try {
      result = await this._executeUpload(task, progressCb, signal, throttle, fileProbe);
      releaseReuploadLocalRead(true);
    } catch (err) {
      releaseReuploadLocalRead(false);
      throw err;
    }
    if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
    return result;
  }

  _hashCredentialPair(username, password) {
    return crypto.createHash('sha256')
      .update(String(username || ''))
      .update('\0')
      .update(String(password || ''))
      .digest('hex');
  }

  _setVidmolySessionCache(cacheKey, username, password, session) {
    if (!cacheKey || !session) return;
    const now = Date.now();
    for (const [k, entry] of this._vidmolySessionCache.entries()) {
      if (!entry || now - entry.cachedAt >= VIDMOLY_SESSION_TTL_MS) {
        this._vidmolySessionCache.delete(k);
      }
    }
    this._vidmolySessionCache.delete(cacheKey);
    this._vidmolySessionCache.set(cacheKey, {
      username,
      credHash: this._hashCredentialPair(username, password),
      session,
      cachedAt: now
    });
    while (this._vidmolySessionCache.size > VIDMOLY_SESSION_MAX_ENTRIES) {
      const oldestKey = this._vidmolySessionCache.keys().next().value;
      this._vidmolySessionCache.delete(oldestKey);
    }
  }

  _clearVidmolySessionCache(task) {
    if (!task) return;
    const cacheKey = task.accountId || task.username;
    if (cacheKey) {
      this._vidmolySessionCache.delete(cacheKey);
      this._vidmolyLoginInFlight.delete(cacheKey);
    }
  }

  _getVidmolyAccountKey(task) {
    if (!task) return '';
    const user = typeof task.username === 'string' ? task.username.trim().toLowerCase() : '';
    if (user) return `user:${user}`;
    const acc = typeof task.accountId === 'string' ? task.accountId.trim() : '';
    return acc ? `acc:${acc}` : '';
  }

  _getOrCreateVidmolyClaimedCodes(accountKey) {
    if (!accountKey) return null;
    let set = this._vidmolyClaimedCodes.get(accountKey);
    if (!set) {
      set = new Set();
      this._vidmolyClaimedCodes.set(accountKey, set);
    }
    return set;
  }

  _recordVidmolyClaimedCode(task, fileCode) {
    const key = this._getVidmolyAccountKey(task);
    const code = typeof fileCode === 'string' ? fileCode.trim() : '';
    if (!key || !code) return;
    this._getOrCreateVidmolyClaimedCodes(key).add(code);
  }

  _isVidmolyAuthError(err) {
    if (!err) return false;
    if (err.storageFull === true || err.storageExhausted === true) return false;
    if (err.transientNetwork === true || err.hosterTransient === true) return false;
    if (err.vidmolyAuthExpired === true) return true;
    const msg = String(err.message || '');
    if (/Upload für diesen Account deaktiviert|UPLOAD_DISABLED|DISK_FULL|Speicherplatz|IP-Adresse gesperrt/i.test(msg)) {
      return false;
    }
    if (err.httpStatus === 401 || err.httpStatus === 403) return true;
    return /\b(?:401|403)\b|nicht eingeloggt|unauthorized|forbidden|session/i.test(msg);
  }

  async _acquireVidmolyUploader(task, { forceRefresh = false, signal = null } = {}) {
    if (signal && signal.aborted) throw new Error('Aborted');
    const cacheKey = task.accountId || task.username;
    const credHash = this._hashCredentialPair(task.username, task.password);
    if (!forceRefresh && cacheKey) {
      const cached = this._vidmolySessionCache.get(cacheKey);
      if (cached) {
        const expired = !Number.isFinite(cached.cachedAt) || (Date.now() - cached.cachedAt >= VIDMOLY_SESSION_TTL_MS);
        if (expired || cached.username !== task.username || cached.credHash !== credHash) {
          this._vidmolySessionCache.delete(cacheKey);
        } else if (cached.session && typeof cached.session.hasValidSession === 'function' && cached.session.hasValidSession()) {
          const cloned = cached.session.cloneSession();
          cloned._credentials = { username: task.username, password: task.password };
          return { uploader: cloned, fromCache: true };
        }
      }
    }
    const awaitSharedLogin = async (entry) => {
      if (signal && signal.aborted) throw new Error('Aborted');
      entry.waiters += 1;
      let released = false;
      const releaseWaiter = () => {
        if (released) return;
        released = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0 && !entry.settled && entry.controller && !entry.controller.signal.aborted) {
          entry.controller.abort();
        }
      };
      const onCallerAbort = () => releaseWaiter();
      if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });
      try {
        return await this._raceWithSignal(entry.promise, signal);
      } finally {
        if (signal) signal.removeEventListener('abort', onCallerAbort);
        releaseWaiter();
      }
    };
    if (!forceRefresh && cacheKey) {
      const inFlight = this._vidmolyLoginInFlight.get(cacheKey);
      if (inFlight && inFlight.username === task.username && inFlight.credHash === credHash) {
        const shared = await awaitSharedLogin(inFlight);
        const cloned = shared.cloneSession();
        cloned._credentials = { username: task.username, password: task.password };
        return { uploader: cloned, fromCache: true };
      }
    }
    const loginController = new AbortController();
    const loginSignals = [loginController.signal];
    if (this.abortController && this.abortController.signal) {
      loginSignals.push(this.abortController.signal);
    }
    const loginSignalBundle = this._combineManySignals(loginSignals);
    let loginTimedOut = false;
    let loginTimer = setTimeout(() => {
      loginTimedOut = true;
      loginController.abort();
    }, LOGIN_TIMEOUT_MS);
    if (typeof loginTimer.unref === 'function') loginTimer.unref();
    const inFlightEntry = {
      username: task.username,
      credHash,
      promise: null,
      controller: loginController,
      waiters: 0,
      settled: false
    };
    const loginPromise = (async () => {
      const fresh = new VidmolyUploader();
      try {
        await fresh.login(task.username, task.password, { signal: loginSignalBundle.signal });
      } catch (err) {
        if (loginTimedOut) {
          const timeoutErr = new Error('Vidmoly Login Timeout');
          timeoutErr.transientNetwork = true;
          throw timeoutErr;
        }
        throw err;
      } finally {
        inFlightEntry.settled = true;
        if (loginTimer !== null) {
          clearTimeout(loginTimer);
          loginTimer = null;
        }
        loginSignalBundle.cleanup();
      }
      if (cacheKey && fresh.hasValidSession()) {
        this._setVidmolySessionCache(cacheKey, task.username, task.password, fresh.cloneSession());
      }
      return fresh;
    })();
    inFlightEntry.promise = loginPromise;
    if (cacheKey) {
      this._vidmolyLoginInFlight.set(cacheKey, inFlightEntry);
      loginPromise.finally(() => {
        if (this._vidmolyLoginInFlight.get(cacheKey) === inFlightEntry) {
          this._vidmolyLoginInFlight.delete(cacheKey);
        }
      }).catch(() => {});
    }
    const fresh = await awaitSharedLogin(inFlightEntry);
    const cloned = fresh.cloneSession();
    cloned._credentials = { username: task.username, password: task.password };
    return { uploader: cloned, fromCache: false };
  }

  async _executeVidmolyUpload(task, progressCb, signal, throttle, execOpts = null) {
    const cacheKey = task.accountId || task.username;
    const accountKey = this._getVidmolyAccountKey(task);
    const jobBaselines = execOpts && execOpts.vidmolyJobBaselines instanceof Map ? execOpts.vidmolyJobBaselines : null;
    const existingBaseline = jobBaselines && accountKey ? jobBaselines.get(accountKey) : null;
    const claimedCodes = this._getOrCreateVidmolyClaimedCodes(accountKey);
    const uploadOpts = {
      baselineCodes: existingBaseline instanceof Set ? existingBaseline : null,
      checkExistingBeforeUpload: existingBaseline instanceof Set,
      claimedCodes,
      onBaselineCaptured: (codes) => {
        if (jobBaselines && accountKey && codes instanceof Set && !jobBaselines.has(accountKey)) {
          jobBaselines.set(accountKey, codes);
        }
      }
    };
    const { uploader: vidmoly, fromCache } = await this._acquireVidmolyUploader(task, { signal });
    try {
      const result = await vidmoly.upload(task.file, progressCb, signal, throttle, uploadOpts);
      if (cacheKey && vidmoly.hasValidSession()) {
        this._setVidmolySessionCache(cacheKey, task.username, task.password, vidmoly.cloneSession());
      }
      return result;
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (this._isVidmolyAuthError(err)) {
        if (cacheKey) this._vidmolySessionCache.delete(cacheKey);
        if (fromCache && !vidmoly._reloggedOnce) {
          const { uploader: retried } = await this._acquireVidmolyUploader(task, { forceRefresh: true, signal });
          const retryBaseline = jobBaselines && accountKey ? jobBaselines.get(accountKey) : null;
          const retryOpts = {
            ...uploadOpts,
            baselineCodes: retryBaseline instanceof Set ? retryBaseline : null,
            checkExistingBeforeUpload: retryBaseline instanceof Set
          };
          const result = await retried.upload(task.file, progressCb, signal, throttle, retryOpts);
          if (cacheKey && retried.hasValidSession()) {
            this._setVidmolySessionCache(cacheKey, task.username, task.password, retried.cloneSession());
          }
          return result;
        }
      } else if (classifyAccountFailure(err) !== 'none' && cacheKey) {
        this._vidmolySessionCache.delete(cacheKey);
      }
      throw err;
    }
  }

  _voeControlSessionKey(cacheKey, credHash = '') {
    if (!cacheKey) return '';
    return credHash ? `account:${cacheKey}:${String(credHash).slice(0, 16)}` : `account:${cacheKey}`;
  }

  _invalidateVoeSessionEntry(cacheKey, explicitCredHash = '') {
    if (!cacheKey) return;
    const cached = this._voeSessionCache.get(cacheKey);
    this._voeSessionCache.delete(cacheKey);
    if (typeof VoeUploader.invalidateSessionCaches !== 'function') return;
    if (cached && cached.controlSessionKey) {
      VoeUploader.invalidateSessionCaches(cached.controlSessionKey);
    }
    if (explicitCredHash) {
      VoeUploader.invalidateSessionCaches(this._voeControlSessionKey(cacheKey, explicitCredHash));
    }
    VoeUploader.invalidateSessionCaches(`account:${cacheKey}`);
  }

  _setVoeSessionCache(cacheKey, username, password, session) {
    if (!cacheKey || !session) return;
    const now = Date.now();
    for (const [k, entry] of this._voeSessionCache.entries()) {
      if (!entry || now - entry.cachedAt >= VOE_SESSION_TTL_MS) {
        this._voeSessionCache.delete(k);
      }
    }
    const credHash = this._hashCredentialPair(username, password);
    const controlSessionKey = this._voeControlSessionKey(cacheKey, credHash);
    this._voeSessionCache.delete(cacheKey);
    this._voeSessionCache.set(cacheKey, {
      username,
      credHash,
      controlSessionKey,
      session,
      cachedAt: now
    });
    while (this._voeSessionCache.size > VOE_SESSION_MAX_ENTRIES) {
      const oldestKey = this._voeSessionCache.keys().next().value;
      this._voeSessionCache.delete(oldestKey);
    }
  }

  _clearVoeSessionCache(task) {
    if (!task) return;
    const cacheKey = task.accountId || task.username;
    if (cacheKey) {
      const credHash = task.username ? this._hashCredentialPair(task.username, task.password) : '';
      this._invalidateVoeSessionEntry(cacheKey, credHash);
      this._voeLoginInFlight.delete(cacheKey);
    }
  }

  _isVoeAuthError(err) {
    if (!err) return false;
    if (err.storageFull === true || err.storageExhausted === true) return false;
    if (err.transientNetwork === true || err.hosterTransient === true) return false;
    const msg = String(err.message || '');
    if (/storage|speicherplatz|disk|quota/i.test(msg)) return false;
    if (err.httpStatus === 401 || err.httpStatus === 403 || err.httpStatus === 419) return true;
    return /\b(?:401|403|419)\b|session abgelaufen|csrf-token nicht gefunden|bist du eingeloggt|unauthorized|forbidden/i.test(msg);
  }

  async _acquireVoeUploader(task, { forceRefresh = false, signal = null } = {}) {
    if (signal && signal.aborted) throw new Error('Aborted');
    const cacheKey = task.accountId || task.username;
    const credHash = this._hashCredentialPair(task.username, task.password);
    if (!forceRefresh && cacheKey) {
      const cached = this._voeSessionCache.get(cacheKey);
      if (cached) {
        const expired = !Number.isFinite(cached.cachedAt) || (Date.now() - cached.cachedAt >= VOE_SESSION_TTL_MS);
        if (expired || cached.username !== task.username || cached.credHash !== credHash) {
          this._invalidateVoeSessionEntry(cacheKey, credHash);
        } else if (cached.session && typeof cached.session.hasValidSession === 'function' && cached.session.hasValidSession()) {
          return { uploader: cached.session.cloneSession(), fromCache: true };
        }
      }
    }
    const awaitSharedLogin = async (entry) => {
      if (signal && signal.aborted) throw new Error('Aborted');
      entry.waiters += 1;
      let released = false;
      const releaseWaiter = () => {
        if (released) return;
        released = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        if (entry.waiters === 0 && !entry.settled && entry.controller && !entry.controller.signal.aborted) {
          entry.controller.abort();
        }
      };
      const onCallerAbort = () => releaseWaiter();
      if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });
      try {
        return await this._raceWithSignal(entry.promise, signal);
      } finally {
        if (signal) signal.removeEventListener('abort', onCallerAbort);
        releaseWaiter();
      }
    };
    if (!forceRefresh && cacheKey) {
      const inFlight = this._voeLoginInFlight.get(cacheKey);
      if (inFlight && inFlight.username === task.username && inFlight.credHash === credHash) {
        const shared = await awaitSharedLogin(inFlight);
        return { uploader: shared.cloneSession(), fromCache: true };
      }
    }
    const loginController = new AbortController();
    const loginSignals = [loginController.signal];
    if (this.abortController && this.abortController.signal) {
      loginSignals.push(this.abortController.signal);
    }
    const loginSignalBundle = this._combineManySignals(loginSignals);
    let loginTimedOut = false;
    let loginTimer = setTimeout(() => {
      loginTimedOut = true;
      loginController.abort();
    }, LOGIN_TIMEOUT_MS);
    if (typeof loginTimer.unref === 'function') loginTimer.unref();
    const inFlightEntry = {
      username: task.username,
      credHash,
      promise: null,
      controller: loginController,
      waiters: 0,
      settled: false
    };
    const VoeCtor = this._VoeUploaderClass || VoeUploader;
    const controlSessionKey = this._voeControlSessionKey(cacheKey, credHash);
    const loginPromise = (async () => {
      const fresh = new VoeCtor();
      if (controlSessionKey && typeof fresh.setSessionKey === 'function') {
        fresh.setSessionKey(controlSessionKey);
      }
      try {
        await fresh.login(task.username, task.password, loginSignalBundle.signal);
      } catch (err) {
        if (loginTimedOut) {
          const timeoutErr = new Error('VOE Login Timeout');
          timeoutErr.transientNetwork = true;
          throw timeoutErr;
        }
        throw err;
      } finally {
        inFlightEntry.settled = true;
        if (loginTimer !== null) {
          clearTimeout(loginTimer);
          loginTimer = null;
        }
        loginSignalBundle.cleanup();
      }
      if (cacheKey && typeof fresh.hasValidSession === 'function' && fresh.hasValidSession()) {
        this._setVoeSessionCache(cacheKey, task.username, task.password, fresh.cloneSession());
      }
      return fresh;
    })();
    inFlightEntry.promise = loginPromise;
    if (cacheKey) {
      this._voeLoginInFlight.set(cacheKey, inFlightEntry);
      loginPromise.finally(() => {
        if (this._voeLoginInFlight.get(cacheKey) === inFlightEntry) {
          this._voeLoginInFlight.delete(cacheKey);
        }
      }).catch(() => {});
    }
    const fresh = await awaitSharedLogin(inFlightEntry);
    return { uploader: fresh.cloneSession(), fromCache: false };
  }

  async _executeVoeUpload(task, progressCb, signal, throttle) {
    const cacheKey = task.accountId || task.username;
    const { uploader: voe, fromCache } = await this._acquireVoeUploader(task, { signal });
    try {
      const result = await voe.upload(task.file, progressCb, signal, throttle);
      if (cacheKey && typeof voe.hasValidSession === 'function' && voe.hasValidSession()) {
        this._setVoeSessionCache(cacheKey, task.username, task.password, voe.cloneSession());
      }
      return result;
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (this._isVoeAuthError(err)) {
        if (cacheKey) {
          this._invalidateVoeSessionEntry(cacheKey, this._hashCredentialPair(task.username, task.password));
        }
        if (fromCache) {
          const { uploader: retried } = await this._acquireVoeUploader(task, { forceRefresh: true, signal });
          const result = await retried.upload(task.file, progressCb, signal, throttle);
          if (cacheKey && typeof retried.hasValidSession === 'function' && retried.hasValidSession()) {
            this._setVoeSessionCache(cacheKey, task.username, task.password, retried.cloneSession());
          }
          return result;
        }
      } else if (classifyAccountFailure(err) !== 'none' && cacheKey) {
        this._invalidateVoeSessionEntry(cacheKey, this._hashCredentialPair(task.username, task.password));
      }
      throw err;
    }
  }

  async _executeUploadUnchecked(task, progressCb, signal, throttle, fileProbe, execOpts) {
    if (task.hoster === 'vidmoly.me' && task.username) {
      return this._executeVidmolyUpload(task, progressCb, signal, throttle, execOpts);
    } else if (task.hoster === 'voe.sx' && task.username) {
      return this._executeVoeUpload(task, progressCb, signal, throttle);
    } else if (task.hoster === 'doodstream.com' && task.username && !task.apiKey) {
      const derivedApiKey = await this._resolveDoodstreamApiKey(task, signal);
      if (derivedApiKey) {
        try {
          this._rotLog('doodstream-via-api', { accountId: task.accountId, fileName: this._getTaskDisplayName(task) });
          const baseline = await this._getBaseline('doodstream.com', derivedApiKey, signal);
          const baselineOpts = {
            doodBaseline: baseline instanceof Set ? new Set(baseline) : baseline
          };
          return await this._uploadFile('doodstream.com', task.file, derivedApiKey, progressCb, signal, throttle, baselineOpts);
        } catch (err) {
          if (signal && signal.aborted) throw err;
          if (!err?.fileRejected && !this._isFileRejectedError(err) && this._isDoodDerivedKeyAuthRejection(err)) {
            this._clearDoodDerivedApiKey(task, derivedApiKey);
            const httpStatus = Number(err?.httpStatus || err?.status) || 0;
            this._rotLog('doodstream-api-fallback-web', {
              accountId: task.accountId,
              fileName: this._getTaskDisplayName(task),
              error: err && err.message ? err.message : String(err),
              ...(httpStatus > 0 ? { httpStatus } : {})
            });
          } else {
            throw err;
          }
        }
      }
      this._rotLog('doodstream-via-web', { accountId: task.accountId, fileName: this._getTaskDisplayName(task) });
      const dood = this.acquireDoodstreamSession
        ? await this._raceWithSignal(this.acquireDoodstreamSession(task, signal), signal)
        : new DoodstreamUploader();
      if (!this.acquireDoodstreamSession) await dood.login(task.username, task.password, undefined, signal);
      try {
        return await dood.upload(task.file, progressCb, signal, throttle);
      } catch (err) {
        if (
          !(signal && signal.aborted)
          && err
          && (err.accountError === true || err.httpStatus === 401 || err.httpStatus === 403 || classifyAccountFailure(err) !== 'none')
        ) {
          this._invalidateDoodstreamSession(task);
        }
        throw err;
      }
    } else if (task.hoster === 'clouddrop.cc') {
      const clouddrop = new ClouddropUploader(task.apiKey);
      return clouddrop.upload(task.file, progressCb, signal, throttle);
    } else {
      const baselineOpts = {};
      if (task.hoster === 'byse.sx') {
        const baseline = await this._getBaseline('byse.sx', task.apiKey, signal);
        baselineOpts.byseBaseline = baseline instanceof Set ? new Set(baseline) : baseline;
        if (fileProbe && fileProbe.ok !== false) baselineOpts.probeIsVideoLike = fileProbe.isVideoLike === true;
        baselineOpts.onAttachmentsHidden = (count) => this._rotLog('byse-attachments-hidden', {
          jobId: task.jobId,
          fileName: this._getTaskDisplayName(task),
          count
        });
      }
      if (task.hoster === 'doodstream.com') {
        const baseline = await this._getBaseline('doodstream.com', task.apiKey, signal);
        baselineOpts.doodBaseline = baseline instanceof Set ? new Set(baseline) : baseline;
      }
      return this._uploadFile(task.hoster, task.file, task.apiKey, progressCb, signal, throttle, baselineOpts);
    }
  }

  _recordBaselineCode(hosterName, apiKey, fileCode) {
    const code = typeof fileCode === 'string' ? fileCode.trim() : '';
    if (!code || !apiKey || (hosterName !== 'byse.sx' && hosterName !== 'doodstream.com')) return;
    const key = `${hosterName}:${apiKey}`;
    const resolvedSet = this._baselineSets.get(key);
    if (resolvedSet instanceof Set) {
      resolvedSet.add(code);
      return;
    }
    let pendingCodes = this._pendingBaselineCodes.get(key);
    if (!pendingCodes) {
      pendingCodes = new Set();
      this._pendingBaselineCodes.set(key, pendingCodes);
    }
    pendingCodes.add(code);
  }

  _getBaseline(hosterName, apiKey, signal) {
    if (!apiKey) return Promise.resolve(null);
    if (signal && signal.aborted) return Promise.reject(new Error('Aborted'));
    const key = `${hosterName}:${apiKey}`;
    let pending = this._baselineCache.get(key);
    if (!pending) {
      const batchSignal = this.abortController ? this.abortController.signal : undefined;
      pending = Promise.resolve(this._prefetchBaseline(hosterName, apiKey, batchSignal))
        .then((result) => {
          if (result instanceof Set) {
            const earlyCodes = this._pendingBaselineCodes.get(key);
            if (earlyCodes) {
              for (const code of earlyCodes) result.add(code);
              this._pendingBaselineCodes.delete(key);
            }
            if (this._baselineCache.get(key) === pending) {
              this._baselineSets.set(key, result);
            }
          } else if ((result === null || result === undefined) && this._baselineCache.get(key) === pending) {
            this._baselineCache.delete(key);
            this._baselineSets.delete(key);
          }
          return result;
        })
        .catch((err) => {
          if (this._baselineCache.get(key) === pending) {
            this._baselineCache.delete(key);
            this._baselineSets.delete(key);
          }
          throw err;
        });
      pending.catch(() => {});
      this._baselineCache.set(key, pending);
    }
    return this._raceWithSignal(pending, signal);
  }

  _isDoodDerivedKeyAuthRejection(err) {
    if (!err) return false;
    if (err.storageFull === true || err.storageExhausted === true) return false;
    if (err.transientNetwork === true || err.hosterTransient === true || err.fileRejected === true) return false;
    if (this._isFileRejectedError(err)) return false;
    const httpStatus = Number(err.httpStatus || err.status) || 0;
    if (httpStatus === 413 || httpStatus === 422) return false;
    const msg = String(err.message || '');
    if (isStorageExhaustedMessage(msg)) return false;
    if (/file too (?:large|big|small)|too (?:large|big|small)|max(?:imum)? ?file ?size|file ?size|size limit|payload too large|entity too large|invalid (?:file|format|video|codec|container|extension|media)|unsupported (?:file|format|type|video|media)|file type not allowed|wrong (?:file )?format|not (?:a )?video|corrupt|duplicate|empty file|datei zu (?:groß|gross|klein)/i.test(msg)) return false;
    if (/cloudflare|just a moment/i.test(msg)) return false;
    const isNonJson = /war kein json/i.test(msg);
    if (isNonJson && /<[a-z!/]/i.test(msg)) return false;
    if (/wrong auth|invalid (?:api-key|api key|apikey|key|auth|credentials|token)|api[- ]?key (?:invalid|expired|missing|revoked|disabled)|unauthori[sz]ed|not authorized|auth(?:entication)? failed/i.test(msg)) return true;
    if (!isNonJson && /forbidden|access denied/i.test(msg)) return true;
    if (!isNonJson && (httpStatus === 401 || (httpStatus === 403 && err.accountError === true))) return true;
    if (!isNonJson && err.accountError === true && /(?:\b(?:http|status)\s*[:/-]?\s*|\(|:\s*)(?:401|403)\b/i.test(msg)) return true;
    return false;
  }

  _clearDoodDerivedApiKey(task, derivedApiKey) {
    if (!task) return;
    const cacheKey = task.accountId || task.username;
    if (cacheKey) {
      const existing = derivedApiKey || this._doodDerivedApiKeys.get(cacheKey);
      this._doodDerivedApiKeys.delete(cacheKey);
      this._doodDerivedApiKeyInFlight.delete(cacheKey);
      if (existing) {
        this._baselineCache.delete(`doodstream.com:${existing}`);
        this._baselineSets.delete(`doodstream.com:${existing}`);
        this._pendingBaselineCodes.delete(`doodstream.com:${existing}`);
      }
    }
  }

  async _resolveDoodstreamApiKey(task, signal) {
    const cacheKey = task.accountId || task.username;
    if (!cacheKey) return null;
    if (this._doodDerivedApiKeys.has(cacheKey)) {
      const cached = this._doodDerivedApiKeys.get(cacheKey);
      return cached || null;
    }
    if (signal && signal.aborted) throw new Error('Aborted');

    let inFlight = this._doodDerivedApiKeyInFlight.get(cacheKey);
    if (!inFlight) {
      const batchSignal = this.abortController ? this.abortController.signal : undefined;
      inFlight = (async () => {
        let key = '';
        let shouldCache = false;
        try {
          let session;
          if (this.acquireDoodstreamSession) {
            session = await this._raceWithSignal(this.acquireDoodstreamSession(task, batchSignal), batchSignal);
          } else {
            session = new DoodstreamUploader();
            await session.login(task.username, task.password, undefined, batchSignal);
          }
          if (session && session.apiKey) {
            key = session.apiKey;
            shouldCache = true;
          } else if (session && typeof session.deriveApiKey === 'function') {
            key = (await session.deriveApiKey(batchSignal)) || '';
            shouldCache = true;
          }
        } catch (err) {
          if (batchSignal && batchSignal.aborted) {
            return null;
          }
          if (err && err.otpRequired === true) {
            throw err;
          }
          shouldCache = false;
          key = '';
        }
        if (batchSignal && batchSignal.aborted) {
          return null;
        }
        if (shouldCache) {
          this._doodDerivedApiKeys.set(cacheKey, key);
        }
        return key || null;
      })();
      this._doodDerivedApiKeyInFlight.set(cacheKey, inFlight);
      inFlight.finally(() => {
        if (this._doodDerivedApiKeyInFlight.get(cacheKey) === inFlight) {
          this._doodDerivedApiKeyInFlight.delete(cacheKey);
        }
      }).catch(() => {});
    }

    return this._raceWithSignal(inFlight, signal);
  }

  _emitProgress(uploadId, fileName, hoster, data) {
    this.emit('progress', { uploadId, fileName, hoster, ...data });
  }

  _startStatsTimer() {
    if (this.statsInterval) clearInterval(this.statsInterval);
    this.statsInterval = setInterval(() => this._emitStats(), 1000);
  }

  _quantizePoolHealthy(rawCount) {
    const raw = Math.max(0, Math.round(Number(rawCount) || 0));
    const now = Date.now();
    const prev = this._lastPoolHealthyDisplay || 0;
    const quantized = raw >= 100 ? Math.round(raw / 5) * 5 : raw;
    if (
      this._lastPoolHealthyUpdateMs === 0
      || (prev === 0 && quantized > 0)
      || (prev > 0 && quantized === 0)
      || now - this._lastPoolHealthyUpdateMs >= 2000
      || (prev > 0 && Math.abs(quantized - prev) / prev >= 0.1)
    ) {
      this._lastPoolHealthyDisplay = quantized;
      this._lastPoolHealthyUpdateMs = now;
    }
    return this._lastPoolHealthyDisplay;
  }

  _buildMegaStageStatsPayload() {
    if (!this.running || !this._megaStageCoordinator || this._megaStageCoordinator._disposed) {
      return null;
    }
    if (typeof this._megaStageCoordinator.getStats !== 'function') {
      return null;
    }
    const coordStats = this._megaStageCoordinator.getStats();
    if (!coordStats) return null;
    let proxyStats = null;
    try {
      if (this._megaProxyManager && typeof this._megaProxyManager.getStats === 'function') {
        proxyStats = this._megaProxyManager.getStats() || null;
      }
    } catch {}
    const rawPoolHealthy = proxyStats
      ? Math.max(0, Number(proxyStats.verifiedHealthy ?? proxyStats.activeHealthy ?? 0))
      : 0;
    const poolHealthy = this._quantizePoolHealthy(rawPoolHealthy);
    const megaCfg = this._getMegaConfig();
    return {
      ...coordStats,
      activeDownloads: coordStats.activeDownloads,
      maxActiveDownloads: coordStats.maxActiveDownloads,
      readyFiles: coordStats.readyFiles,
      stagedReady: coordStats.readyFiles,
      waitingFiles: coordStats.waitingFiles,
      queuedFiles: coordStats.queuedFiles,
      budgetWaitingFiles: coordStats.budgetWaitingFiles,
      downloadWaitingFiles: coordStats.downloadWaitingFiles,
      totalFiles: coordStats.totalPlannedFiles,
      speedBytesPerSec: coordStats.combinedDownloadSpeedBps,
      combinedDownloadSpeedBps: coordStats.combinedDownloadSpeedBps,
      reservedDiskBytes: coordStats.reservedDiskBytes,
      maxDiskBytes: coordStats.maxDiskBytes,
      mode: coordStats.dominantMode || megaCfg.downloadMode,
      activeDirectSlots: coordStats.activeDirectSlots,
      activeProxySlots: coordStats.activeProxySlots,
      poolHealthy,
      proxyPoolReady: poolHealthy,
      proxyAuthWarning: Boolean(coordStats.proxyAuthWarning || (proxyStats && proxyStats.authErrorDetected))
    };
  }

  _emitStats() {
    try {
      this._flushPendingStatisticsTransfers();
      let globalSpeedKbs = 0;
      let activeCount = 0;
      let inProgressBytes = 0;
      for (const job of this.activeJobs.values()) {
        globalSpeedKbs += job.speedKbs || 0;
        inProgressBytes += job.bytesUploaded || 0;
        activeCount++;
      }

      const elapsed = Math.round((Date.now() - this.startTime) / 1000);
      const megaStage = this._buildMegaStageStatsPayload();

      this.emit('stats', {
        state: this.running ? (this.stopAfterActive ? 'stopping' : 'uploading') : 'idle',
        globalSpeedKbs,
        totalBytes: this.sessionBytes + inProgressBytes,
        elapsed,
        activeJobs: activeCount,
        pendingJobs: Object.values(this.semaphores).reduce((sum, semaphore) => sum + semaphore.pending, 0)
          + Object.values(this._megaStageGates).reduce((sum, gate) => sum + gate.pending, 0),
        megaStage
      });
    } catch {}
  }

  _stopStatsTimer() {
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
  }

  _combineSignals(signal1, signal2) {
    const controller = new AbortController();
    if (signal1.aborted || signal2.aborted) {
      controller.abort();
      return { signal: controller.signal, cleanup() {} };
    }

    let cleaned = false;
    const onAbort = () => {
      controller.abort();
      cleanup();
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      signal1.removeEventListener('abort', onAbort);
      signal2.removeEventListener('abort', onAbort);
    };

    signal1.addEventListener('abort', onAbort, { once: true });
    signal2.addEventListener('abort', onAbort, { once: true });
    return { signal: controller.signal, cleanup };
  }

  _combineManySignals(signals) {
    const liveSignals = signals.filter(Boolean);
    const controller = new AbortController();

    if (liveSignals.some((signal) => signal.aborted)) {
      controller.abort();
      return { signal: controller.signal, cleanup() {} };
    }

    let cleaned = false;
    const listeners = liveSignals.map((signal) => {
      const handler = () => {
        controller.abort();
        cleanup();
      };
      signal.addEventListener('abort', handler, { once: true });
      return { signal, handler };
    });

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const entry of listeners) {
        entry.signal.removeEventListener('abort', entry.handler);
      }
    };

    return { signal: controller.signal, cleanup };
  }

  _sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      };

      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error('Aborted'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  _waitForInterval(hoster, intervalMs, signal, admit = async () => {}) {
    if (signal && signal.aborted) return Promise.reject(new Error('Aborted'));
    const prev = this.intervalLocks[hoster];
    let abortedBeforeTurn = false;
    const waitAndAdmit = async () => {
      if (abortedBeforeTurn || (signal && signal.aborted)) return;
      const now = Date.now();
      const last = this.lastStartTime[hoster] || 0;
      const elapsed = now - last;
      if (elapsed < intervalMs) {
        await this._sleep(intervalMs - elapsed, signal);
      }
      if (signal && signal.aborted) throw new Error('Aborted');
      await admit();
      if (signal && signal.aborted) throw new Error('Aborted');
      this.lastStartTime[hoster] = Date.now();
    };
    const next = prev ? prev.then(waitAndAdmit) : waitAndAdmit();
    const lockTail = next.catch(() => {});
    this.intervalLocks[hoster] = lockTail;
    lockTail.finally(() => {
      if (this.intervalLocks[hoster] === lockTail) delete this.intervalLocks[hoster];
    });
    if (!signal) return next;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        abortedBeforeTurn = true;
        reject(new Error('Aborted'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      next.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  async _sleepUntilAbortOrStop(ms, signal) {
    if ((signal && signal.aborted) || this.stopAfterActive) return;
    const stopSignal = this.queueAdmissionAbortController ? this.queueAdmissionAbortController.signal : null;
    if (!stopSignal) {
      await this._sleep(ms, signal);
      return;
    }
    if (stopSignal.aborted) return;
    if (!signal) {
      try {
        await this._sleep(ms, stopSignal);
      } catch (err) {
        if (this.stopAfterActive || stopSignal.aborted) return;
        throw err;
      }
      return;
    }
    const bundle = this._combineSignals(signal, stopSignal);
    try {
      await this._sleep(ms, bundle.signal);
    } catch (err) {
      if (signal.aborted || this.stopAfterActive || stopSignal.aborted) return;
      throw err;
    } finally {
      bundle.cleanup();
    }
  }

  _waitForJobSettled(jobId, signal) {
    const prevPromise = this._jobPromisesById.get(jobId);
    if (prevPromise) {
      return prevPromise.catch(() => {});
    }
    if (!this._batchJobIds.has(jobId) && !this.jobAbortControllers.has(jobId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.off('job-settled', onSettled);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onSettled = (ev) => {
        if (ev && ev.jobId === jobId) finish();
      };
      const onAbort = () => finish();
      this.on('job-settled', onSettled);
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (!this._batchJobIds.has(jobId) && !this.jobAbortControllers.has(jobId)) {
        finish();
      }
    });
  }

  _removeJobResults(results, jobId) {
    let replaced = false;
    if (!jobId || !results) return false;
    for (const fileEntry of results.values()) {
      if (!fileEntry || !Array.isArray(fileEntry.results)) continue;
      for (let i = fileEntry.results.length - 1; i >= 0; i--) {
        if (fileEntry.results[i] && fileEntry.results[i].jobId === jobId) {
          fileEntry.results.splice(i, 1);
          replaced = true;
        }
      }
    }
    return replaced;
  }

  addJobs(tasks) {
    if (!this.running || !this._acceptingAdditionalJobs || (this._megaStageCoordinator && this._megaStageCoordinator._disposed)) {
      return { added: 0, alreadyInBatchJobIds: [], rejected: 'batch-ending' };
    }
    if (this.stopAfterActive || !tasks || tasks.length === 0) {
      return { added: 0, alreadyInBatchJobIds: [] };
    }
    const { signal } = this.abortController;
    const results = this._batchResults || new Map();
    const addResult = { added: 0, alreadyInBatchJobIds: [] };
    const newTasks = [];
    const replacementTasks = [];
    const seenJobIds = new Set();
    for (const task of tasks) {
      const jobId = task && task.jobId;
      if (jobId && (seenJobIds.has(jobId) || this._pendingReplacements.has(jobId))) {
        addResult.alreadyInBatchJobIds.push(jobId);
        continue;
      }
      const inBatch = Boolean(jobId && (this._batchJobIds.has(jobId) || this.jobAbortControllers.has(jobId)));
      if (inBatch) {
        const existingController = this.jobAbortControllers.get(jobId);
        const isUnwindingCancelled = this.cancelledJobIds.has(jobId)
          || Boolean(existingController && existingController.signal.aborted);
        if (!isUnwindingCancelled) {
          addResult.alreadyInBatchJobIds.push(jobId);
          continue;
        }
        seenJobIds.add(jobId);
        if (task && task.hoster) this._getSemaphore(task.hoster);
        replacementTasks.push(task);
        continue;
      }
      if (jobId) {
        seenJobIds.add(jobId);
        this.cancelledJobIds.delete(jobId);
        this.pendingCancelledJobIds.delete(jobId);
      }
      if (task && task.hoster) this._getSemaphore(task.hoster);
      newTasks.push(task);
    }
    if (newTasks.length === 0 && replacementTasks.length === 0) {
      return addResult;
    }
    for (const task of newTasks) {
      if (task.jobId) this._batchJobIds.add(task.jobId);
    }
    if (newTasks.some(task => this._isMegaTask(task))) {
      this._planMegaTasks(newTasks, this._batchId || `batch-${Date.now()}`, { allowRetry: true });
    }
    for (const task of newTasks) {
      if (task && !this._isMegaTask(task)) {
        this._registerLocalTaskForScheduling(task);
      }
    }
    for (const task of newTasks) {
      const replacedExisting = this._removeJobResults(results, task.jobId);
      const fileName = this._getTaskDisplayName(task);
      if (!results.has(task.file)) {
        results.set(task.file, {
          name: fileName,
          size: this._isMegaTask(task) ? (Number(task.megaMeta.fileSize) || 0) : 0,
          results: []
        });
      }
      const jobPromise = this._trackJobPromise(this._runJob(task, results, signal));
      if (task.jobId) {
        this._jobPromisesById.set(task.jobId, jobPromise);
        jobPromise.finally(() => {
          if (this._jobPromisesById.get(task.jobId) === jobPromise) {
            this._jobPromisesById.delete(task.jobId);
          }
        }).catch(() => {});
      }
      if (!replacedExisting) {
        this._batchTaskCount++;
      }
      addResult.added++;
    }
    for (const task of replacementTasks) {
      const jobId = task.jobId;
      const replacementState = { cancelled: false };
      this._pendingReplacements.set(jobId, replacementState);
      const prevSettled = this._waitForJobSettled(jobId, signal);
      const replacementPromise = this._trackJobPromise((async () => {
        try {
          await prevSettled;
          if (this._pendingReplacements.get(jobId) === replacementState) {
            this._pendingReplacements.delete(jobId);
          }
          this._removeJobResults(results, jobId);
          if (replacementState.cancelled) {
            this.cancelledJobIds.add(jobId);
          } else {
            this.cancelledJobIds.delete(jobId);
            this.pendingCancelledJobIds.delete(jobId);
          }
          const fileName = this._getTaskDisplayName(task);
          if (!results.has(task.file)) {
            results.set(task.file, {
              name: fileName,
              size: this._isMegaTask(task) ? (Number(task.megaMeta.fileSize) || 0) : 0,
              results: []
            });
          }
          if (!signal.aborted && !this.stopAfterActive && !replacementState.cancelled && this._isMegaTask(task)) {
            this._planMegaTasks([task], this._batchId || `batch-${Date.now()}`, { allowRetry: true });
          }
          const runPromise = this._runJob(task, results, signal);
          this._jobPromisesById.set(jobId, runPromise);
          try {
            await runPromise;
          } finally {
            if (this._jobPromisesById.get(jobId) === runPromise) {
              this._jobPromisesById.delete(jobId);
            }
          }
        } finally {
          if (this._pendingReplacements.get(jobId) === replacementState) {
            this._pendingReplacements.delete(jobId);
          }
        }
      })());
      replacementPromise.catch(() => {});
      addResult.added++;
    }
    return addResult;
  }

  cancelJobs(jobIds) {
    for (const jobId of jobIds || []) {
      if (!jobId) continue;
      if (!this.running) this.pendingCancelledJobIds.add(jobId);
      this.cancelledJobIds.add(jobId);
      const pendingReplacement = this._pendingReplacements.get(jobId);
      if (pendingReplacement) pendingReplacement.cancelled = true;
      const controller = this.jobAbortControllers.get(jobId);
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
    }
  }

  finishAfterActive() {
    this.stopAfterActive = true;
    if (!this.queueAdmissionAbortController.signal.aborted) this.queueAdmissionAbortController.abort();
  }

  _pausedByAutomation(controller) {
    return controller.signal.aborted && controller.signal.reason === this.queueAdmissionAbortController.signal.reason;
  }

  pauseImmediately() {
    this.finishAfterActive();
    const reason = this.queueAdmissionAbortController.signal.reason;
    for (const controller of this.jobAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort(reason);
    }
  }

  async resumeAfterActive() {
    const stoppedController = this.queueAdmissionAbortController;
    const pausedJobs = new Set();
    for (const [jobId, controller] of this.jobAbortControllers) {
      if (this._pausedByAutomation(controller)) pausedJobs.add(jobId);
    }
    if (pausedJobs.size) {
      await new Promise(resolve => {
        const settled = ({ jobId }) => {
          pausedJobs.delete(jobId);
          if (pausedJobs.size) return;
          this.off('job-settled', settled);
          resolve();
        };
        this.on('job-settled', settled);
      });
    }
    await this._waitForQueueAdmissionIdle();
    if (this.abortController.signal.aborted) return;
    if (this.queueAdmissionAbortController === stoppedController && stoppedController.signal.aborted) {
      this.queueAdmissionAbortController = new AbortController();
      this._unlimitSignalListeners(this.queueAdmissionAbortController.signal);
    }
    if (!this.abortController.signal.aborted) {
      this.stopAfterActive = false;
    }
  }

  isStoppingAfterActive() {
    return this.stopAfterActive;
  }

  _enterQueueAdmission() {
    this.queueAdmissionPending++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.queueAdmissionPending--;
      if (this.queueAdmissionPending !== 0) return;
      const waiters = this.queueAdmissionWaiters.splice(0);
      for (const resolve of waiters) resolve();
    };
  }

  _waitForQueueAdmissionIdle() {
    if (this.queueAdmissionPending === 0) return Promise.resolve();
    return new Promise(resolve => this.queueAdmissionWaiters.push(resolve));
  }

  cancel(options = {}) {
    const forShutdown = Boolean(options && options.forShutdown === true);
    if (forShutdown) this._shutdownAbort = true;
    if (!this.running) {
      if (!this._hasStartedBatch) {
        this.pendingCancelAll = true;
        this._acceptingAdditionalJobs = false;
      }
      return;
    }
    this._acceptingAdditionalJobs = false;
    this.abortController.abort();
    this.stopAfterActive = true;
    for (const controller of this.jobAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort();
    }
    if (this._megaProxyManager && typeof this._megaProxyManager.cancelPrewarm === 'function') {
      try { this._megaProxyManager.cancelPrewarm(); } catch {}
    }
    this._disposeSemaphoreTimers();
    this._stopStatsTimer();
    this._emitStats();
  }

  _getMegaConfig() {
    const raw = this.globalSettings && typeof this.globalSettings.mega === 'object' ? this.globalSettings.mega : {};
    const clampInt = (val, fallback, min, max) => {
      if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return fallback;
      const n = Number(val);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, Math.round(n)));
    };
    const validModes = new Set(['auto', 'proxy-swarm', 'hybrid', 'direct-only']);
    const rawMode = typeof raw.downloadMode === 'string' ? raw.downloadMode.trim().toLowerCase() : '';
    const downloadMode = validModes.has(rawMode)
      ? rawMode
      : (raw.smartProxyEnabled === false ? 'direct-only' : 'auto');
    const smartProxyEnabled = downloadMode !== 'direct-only';
    const hasMaxParallelSlots = raw.proxyMaxParallelSlots !== null
      && raw.proxyMaxParallelSlots !== undefined
      && !(typeof raw.proxyMaxParallelSlots === 'string' && raw.proxyMaxParallelSlots.trim() === '');
    const legacyConcurrency = Number(raw.proxyConcurrency);
    const defaultSlots = !hasMaxParallelSlots && Number.isFinite(legacyConcurrency) && legacyConcurrency > 16
      ? legacyConcurrency
      : 32;
    const proxyMaxParallelSlots = clampInt(
      hasMaxParallelSlots ? raw.proxyMaxParallelSlots : defaultSlots,
      32,
      4,
      64
    );
    return {
      maxConcurrentFiles: clampInt(raw.maxConcurrentFiles, 12, 1, 100),
      maxActiveMegaDownloads: clampInt(raw.maxActiveMegaDownloads, 2, 1, 24),
      maxDiskGb: clampInt(raw.maxDiskGb, 80, 5, 250),
      directConcurrency: clampInt(raw.directConcurrency, 8, 1, 16),
      proxyConcurrency: proxyMaxParallelSlots,
      proxyMaxParallelSlots,
      directChunkSizeMb: clampInt(raw.directChunkSizeMb, 16, 2, 32),
      preferVoeNative: raw.preferVoeNative === true,
      byseViaVoeChain: raw.byseViaVoeChain === true,
      realDebridApiKey: typeof raw.realDebridApiKey === 'string' ? raw.realDebridApiKey.trim() : '',
      downloadMode,
      smartProxyEnabled,
      smartProxyConfig: typeof raw.smartProxyConfig === 'string' ? raw.smartProxyConfig : '',
      customProxiesEnc: typeof raw.customProxiesEnc === 'string' ? raw.customProxiesEnc : '',
      customProxyUrlEnc: typeof raw.customProxyUrlEnc === 'string' ? raw.customProxyUrlEnc.trim() : '',
      proxyUrlRefreshMinutes: clampInt(raw.proxyUrlRefreshMinutes, 15, 5, 1440),
      usePublicProxyFallback: raw.usePublicProxyFallback !== false,
      proxyAutoImportMdd: raw.proxyAutoImportMdd === true,
      recheck509Minutes: clampInt(raw.recheck509Minutes, 60, 1, 1440),
      tempDir: typeof raw.tempDir === 'string' ? raw.tempDir.trim() : '',
      stageDir: typeof raw.stageDir === 'string' ? raw.stageDir.trim() : ''
    };
  }

  _getMegaPrewarmUrlCount(megaCfg) {
    const cfg = megaCfg || this._getMegaConfig();
    if (cfg.downloadMode === 'direct-only') return 1;
    return Math.min(6, Math.max(2, Math.ceil((cfg.proxyMaxParallelSlots || 32) / 8)));
  }

  _isMegaTask(task) {
    return Boolean(task && task.sourceType === 'mega' && task.megaMeta && typeof task.megaMeta === 'object');
  }

  _getTaskDisplayName(task) {
    if (this._isMegaTask(task) && task.megaMeta.fileName) return String(task.megaMeta.fileName);
    if (task && task.displayName) return String(task.displayName);
    return path.basename(task && task.file ? task.file : '');
  }

  _getCanonicalMegaKey(task) {
    return String((task && task.megaMeta && task.megaMeta.canonicalFileKey) || (task && task.file) || '').trim();
  }

  _shouldUseVoeNativeRemote(task) {
    if (!this._isMegaTask(task)) return false;
    if (task.hoster !== 'voe.sx') return false;
    if (this._getMegaConfig().preferVoeNative !== true) return false;
    return task.megaMeta.sourceKind === 'file';
  }

  _shouldUseByseViaVoeChain(task) {
    if (!this._isMegaTask(task)) return false;
    if (task.hoster !== 'byse.sx') return false;
    if (this._getMegaConfig().byseViaVoeChain !== true) return false;
    if (task.megaMeta.sourceKind !== 'file') return false;
    const entry = this._voeChainMap.get(this._getCanonicalMegaKey(task));
    return Boolean(entry && !(entry.settled && entry.rejected));
  }

  _ensureMegaStageCoordinator(batchId) {
    if (this._megaStageCoordinator && !this._megaStageCoordinator._disposed) {
      return this._megaStageCoordinator;
    }
    if (this._megaStageCoordinator && this._megaStageCoordinator._disposed && this._ownsMegaStageCoordinator) {
      this._megaStageCoordinator = null;
      this._ownsMegaStageCoordinator = false;
    }
    if (this._megaOptions.stageCoordinator && !this._megaOptions.stageCoordinator._disposed) {
      this._megaStageCoordinator = this._megaOptions.stageCoordinator;
      this._ownsMegaStageCoordinator = false;
      if (typeof this._megaStageCoordinator.setEntryUpdateListener === 'function') {
        this._megaStageCoordinator.setEntryUpdateListener((key, snapshot) => this._handleMegaStageEntryUpdate(key, snapshot));
      }
      if (typeof this._megaStageCoordinator.setDownloadFactory === 'function' && !this._megaStageCoordinator._downloadFactory) {
        this._megaStageCoordinator.setDownloadFactory((meta, opts) => this._downloadMegaForStage(meta, opts));
      }
      if (
        typeof this._megaStageCoordinator.setPrewarmFactory === 'function'
        && !this._megaStageCoordinator._prewarmFactory
        && typeof this._megaOptions.prewarmMegaDownloadUrls === 'function'
      ) {
        this._megaStageCoordinator.setPrewarmFactory((meta, opts) => this._prewarmMegaForStage(meta, opts));
      }
      return this._megaStageCoordinator;
    }
    const megaCfg = this._getMegaConfig();
    this._megaStageCoordinator = new MegaStageCoordinator({
      stageDir: megaCfg.stageDir || '',
      tempRoot: megaCfg.tempDir || os.tmpdir(),
      batchId: batchId || this._batchId || `batch-${Date.now()}`,
      maxConcurrentFiles: megaCfg.maxConcurrentFiles,
      maxActiveMegaDownloads: megaCfg.maxActiveMegaDownloads,
      maxDiskBytes: megaCfg.maxDiskGb * 1024 * 1024 * 1024,
      prewarmUrlCount: this._getMegaPrewarmUrlCount(megaCfg),
      onEntryUpdate: (key, snapshot) => this._handleMegaStageEntryUpdate(key, snapshot)
    });
    if (this._megaStageCoordinator.stageFallbackUsed) {
      this._emitDebugLog(
        `[MEGA-STAGE] Konfiguriertes Stage-Verzeichnis nicht nutzbar (${this._megaStageCoordinator.stageFallbackReason || 'unwritable'}), Fallback auf System-Temp: requested=${this._megaStageCoordinator.requestedStageDir} active=${this._megaStageCoordinator.stageRoot}`
      );
    }
    this._megaStageCoordinator.setDownloadFactory((meta, opts) => this._downloadMegaForStage(meta, opts));
    if (
      typeof this._megaStageCoordinator.setPrewarmFactory === 'function'
      && typeof this._megaOptions.prewarmMegaDownloadUrls === 'function'
    ) {
      this._megaStageCoordinator.setPrewarmFactory((meta, opts) => this._prewarmMegaForStage(meta, opts));
    }
    this._ownsMegaStageCoordinator = true;
    return this._megaStageCoordinator;
  }

  _hasAvailableAccountForTask(task) {
    if (!task || !task.hoster || !task.accountId) return true;
    const missingFromPool = this._isPoolManaged(task.hoster) && !this._getLiveAccount(task.hoster, task.accountId);
    if (!missingFromPool && !this._failedAccounts.has(`${task.hoster}:${task.accountId}`)) return true;
    const override = this._getFallbackAccount(task.hoster, task.accountId, new Set([task.accountId]));
    if (!override) return false;
    return !this._failedAccounts.has(`${task.hoster}:${override.id}`);
  }

  _registerMegaStageTask(canonicalKey, taskCtx) {
    if (!canonicalKey || !taskCtx) return taskCtx;
    let bucket = this._megaStageTasks.get(canonicalKey);
    if (!bucket) {
      bucket = new Map();
      this._megaStageTasks.set(canonicalKey, bucket);
    }
    bucket.set(taskCtx.jobId, taskCtx);
    if (!this._megaStageLeaders.has(canonicalKey)) {
      this._megaStageLeaders.set(canonicalKey, taskCtx.jobId);
    }
    return taskCtx;
  }

  _unregisterMegaStageTask(canonicalKey, jobId) {
    if (!canonicalKey) return;
    const bucket = this._megaStageTasks.get(canonicalKey);
    if (bucket) {
      bucket.delete(jobId);
      if (bucket.size === 0) {
        this._megaStageTasks.delete(canonicalKey);
      }
    }
    if (this._megaStageLeaders.get(canonicalKey) === jobId) {
      this._promoteNextMegaStageLeader(canonicalKey, jobId);
    }
  }

  _promoteNextMegaStageLeader(canonicalKey, previousJobId) {
    if (!canonicalKey) return null;
    if (previousJobId && this._megaStageLeaders.get(canonicalKey) !== previousJobId) {
      return this._megaStageLeaders.get(canonicalKey) || null;
    }
    const bucket = this._megaStageTasks.get(canonicalKey);
    if (bucket) {
      for (const [candidateId, ctx] of bucket.entries()) {
        if (ctx && !ctx.settled && !ctx.enteredHosterUpload) {
          this._megaStageLeaders.set(canonicalKey, candidateId);
          return candidateId;
        }
      }
    }
    this._megaStageLeaders.delete(canonicalKey);
    return null;
  }

  _resolveMegaStageLeader(canonicalKey, jobId) {
    const current = this._megaStageLeaders.get(canonicalKey);
    const bucket = this._megaStageTasks.get(canonicalKey);
    if (current && bucket) {
      const ctx = bucket.get(current);
      if (ctx && !ctx.settled && !ctx.enteredHosterUpload) {
        return current;
      }
    }
    const promoted = this._promoteNextMegaStageLeader(canonicalKey, current);
    if (promoted) return promoted;
    if (canonicalKey && jobId) {
      this._megaStageLeaders.set(canonicalKey, jobId);
      return jobId;
    }
    return null;
  }

  _handleMegaStageEntryUpdate(canonicalKey, snapshot) {
    if (canonicalKey && snapshot && (snapshot.state === 'ready' || snapshot.megaPhase === 'staged-ready')) {
      this._wakeMegaStageGatesForKey(canonicalKey);
    }
    if (!canonicalKey || !snapshot || !snapshot.megaPhase) return;
    const bucket = this._megaStageTasks.get(canonicalKey);
    if (!bucket || bucket.size === 0) return;
    for (const taskCtx of bucket.values()) {
      if (!taskCtx || taskCtx.settled || taskCtx.enteredHosterUpload) continue;
      this._emitMegaStageProgress(taskCtx, snapshot);
    }
  }

  _emitMegaStagedReady(taskCtx, coordinator, canonicalKey) {
    if (!taskCtx || taskCtx.settled || taskCtx.enteredHosterUpload) return;
    let snapshot = null;
    if (coordinator && typeof coordinator._buildEntrySnapshot === 'function') {
      const entry = coordinator._plans && coordinator._plans.get(canonicalKey);
      if (entry && entry.state === 'ready') {
        snapshot = coordinator._buildEntrySnapshot(entry);
      }
    }
    if (!snapshot) {
      snapshot = {
        canonicalKey,
        state: 'ready',
        megaPhase: 'staged-ready',
        waitReason: 'upload-slot',
        stage: 'staged-ready',
        mode: taskCtx.lastMode || this._getMegaConfig().downloadMode || 'direct',
        percent: 100,
        speedBps: 0,
        speedBytesPerSec: 0,
        directSlots: 0,
        proxySlots: 0,
        activeProxySlots: 0,
        activeProxies: 0,
        poolHealthy: this._lastPoolHealthyDisplay || 0,
        proxyPoolReady: this._lastPoolHealthyDisplay || 0,
        proxyAuthWarning: Boolean(taskCtx.lastAuthWarning)
      };
    }
    this._emitMegaStageProgress(taskCtx, snapshot, false);
  }

  _emitMegaStageProgress(taskCtx, info, force = false) {
    if (!taskCtx || taskCtx.settled || taskCtx.enteredHosterUpload) return;
    const megaPhase = this._resolveMegaPhase(info);
    if (!megaPhase) return;
    const now = Date.now();
    const mode = this._resolveMegaStageMode(info);
    const metrics = this._extractMegaProgressMetrics(info);
    const canonicalKey = this._getCanonicalMegaKey(taskCtx.task);
    const isLeader = this._resolveMegaStageLeader(canonicalKey, taskCtx.jobId) === taskCtx.jobId;
    const phaseChanged = megaPhase !== taskCtx.lastPhase;
    const modeChanged = mode !== taskCtx.lastMode;
    const authChanged = metrics.proxyAuthWarning !== taskCtx.lastAuthWarning;
    const isComplete = megaPhase === 'staged-ready' || metrics.pct >= 100;
    const effectiveSpeedBps = megaPhase === 'downloading' ? metrics.speedBps : 0;
    const speedKbs = megaPhase === 'downloading' && isLeader ? Math.round(effectiveSpeedBps / 1000) : 0;
    const megaPct = megaPhase === 'staged-ready' ? 100 : (megaPhase === 'queued' || megaPhase === 'starting' ? 0 : metrics.pct);
    const totalBytes = Math.max(0, Number(taskCtx.fileSize || metrics.total) || 0);
    const megaDownloadedBytes = megaPhase === 'staged-ready'
      ? totalBytes
      : (megaPhase === 'queued' || megaPhase === 'starting'
        ? 0
        : (metrics.loaded > 0
          ? (totalBytes > 0 ? Math.min(totalBytes, Math.round(metrics.loaded)) : Math.round(metrics.loaded))
          : Math.round(totalBytes * (megaPct / 100))));
    const megaWaitReason = megaPhase === 'queued'
      ? ((info && info.waitReason) || 'download-slot')
      : (megaPhase === 'staged-ready' ? 'upload-slot' : null);
    const bytesChanged = taskCtx.lastBytesTotal !== taskCtx.fileSize
      || taskCtx.lastMegaDownloadedBytes !== megaDownloadedBytes;
    const waitReasonChanged = taskCtx.lastWaitReason !== megaWaitReason;

    if (
      megaPhase === 'staged-ready'
      && !phaseChanged
      && !modeChanged
      && !authChanged
      && !bytesChanged
      && !waitReasonChanged
      && megaPct === taskCtx.lastPct
      && speedKbs === taskCtx.lastSpeedKbs
    ) {
      return;
    }

    if (
      !force
      && !phaseChanged
      && !modeChanged
      && !authChanged
      && !isComplete
      && now - taskCtx.lastEmit < 250
    ) {
      return;
    }
    if (
      !force
      && !phaseChanged
      && !modeChanged
      && !authChanged
      && !bytesChanged
      && !waitReasonChanged
      && megaPct === taskCtx.lastPct
      && speedKbs === taskCtx.lastSpeedKbs
      && (megaPhase === 'queued' || megaPhase === 'staged-ready' || megaPhase === 'starting')
    ) {
      return;
    }

    taskCtx.lastEmit = now;
    taskCtx.lastPhase = megaPhase;
    taskCtx.lastMode = mode;
    taskCtx.lastPct = megaPct;
    taskCtx.lastSpeedKbs = speedKbs;
    taskCtx.lastAuthWarning = metrics.proxyAuthWarning;
    taskCtx.lastBytesTotal = taskCtx.fileSize;
    taskCtx.lastMegaDownloadedBytes = megaDownloadedBytes;
    taskCtx.lastWaitReason = megaWaitReason;

    const status = megaPhase === 'queued' || megaPhase === 'staged-ready' ? 'queued' : 'uploading';
    const megaStage = megaPhase === 'queued'
      ? 'queued'
      : (megaPhase === 'staged-ready' ? 'staged-ready' : mode);
    const detail = this._formatMegaStageDetail({
      ...(info && typeof info === 'object' ? info : {}),
      megaPhase,
      mode,
      percent: megaPct,
      speedBytesPerSec: effectiveSpeedBps
    });

    this._emitProgress(taskCtx.uploadId, taskCtx.fileName, taskCtx.task.hoster, {
      accountId: taskCtx.task.accountId,
      jobId: taskCtx.jobId,
      status,
      progress: 0,
      bytesUploaded: 0,
      bytesTotal: taskCtx.fileSize,
      speedKbs,
      elapsed: 0,
      remaining: 0,
      error: null,
      result: null,
      statusDetail: detail,
      megaPhase,
      megaStage,
      megaMode: mode,
      megaPct,
      megaDownloadedBytes,
      megaDirectSlots: megaPhase === 'downloading' ? metrics.directSlots : 0,
      megaProxySlots: megaPhase === 'downloading' ? metrics.proxySlots : 0,
      megaPoolHealthy: metrics.poolHealthy,
      megaSpeedBps: effectiveSpeedBps,
      megaSpeedBytesPerSec: effectiveSpeedBps,
      megaWaitReason,
      megaStageLeader: isLeader,
      directSlots: megaPhase === 'downloading' ? metrics.directSlots : 0,
      proxySlots: megaPhase === 'downloading' ? metrics.proxySlots : 0,
      activeProxies: megaPhase === 'downloading' ? metrics.activeProxies : 0,
      proxyAuthWarning: metrics.proxyAuthWarning,
      attempt: 1,
      maxAttempts: taskCtx.maxAttempts
    });
  }

  _closeProxyManagerSafe(proxyManager) {
    if (!proxyManager) return Promise.resolve();
    try {
      if (typeof proxyManager.destroy === 'function') {
        return Promise.resolve(proxyManager.destroy()).catch(() => {});
      }
      if (typeof proxyManager.close === 'function') {
        return Promise.resolve(proxyManager.close()).catch(() => {});
      }
    } catch {}
    return Promise.resolve();
  }

  _retireProxyManagerSafe(proxyManager) {
    if (!proxyManager) return Promise.resolve();
    try {
      if (typeof proxyManager.retire === 'function') {
        return Promise.resolve(proxyManager.retire()).catch(() => {});
      }
    } catch {}
    if ((this._proxyManagerUses.get(proxyManager) || 0) > 0) {
      this._retiredProxyManagers.add(proxyManager);
      if (typeof proxyManager.cancelPrewarm === 'function') {
        try { proxyManager.cancelPrewarm(); } catch {}
      }
      return Promise.resolve();
    }
    return this._closeProxyManagerSafe(proxyManager);
  }

  _computeMegaProxyConfigFingerprint(megaCfg) {
    const cfg = megaCfg || this._getMegaConfig();
    const payload = JSON.stringify({
      customProxiesEnc: cfg.customProxiesEnc || '',
      customProxyUrlEnc: cfg.customProxyUrlEnc || '',
      proxyUrlRefreshMinutes: cfg.proxyUrlRefreshMinutes,
      usePublicProxyFallback: cfg.usePublicProxyFallback === true,
      smartProxyConfig: cfg.smartProxyConfig || ''
    });
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  invalidateMegaProxyManager(opts = {}) {
    if (!this._ownsMegaProxyManager || !this._megaProxyManager) return Promise.resolve();
    const stale = this._megaProxyManager;
    this._megaProxyManager = null;
    this._ownsMegaProxyManager = false;
    this._megaProxyConfigKey = '';
    if (opts && opts.forceClose === true) {
      this._retiredProxyManagers.delete(stale);
      return this._closeProxyManagerSafe(stale);
    }
    return this._retireProxyManagerSafe(stale);
  }

  _ensureMegaSmartProxyManager(megaCfg) {
    const cfg = megaCfg || this._getMegaConfig();
    if (!cfg.smartProxyEnabled) {
      if (this._ownsMegaProxyManager && this._megaProxyManager) {
        this.invalidateMegaProxyManager();
      }
      return null;
    }
    const fingerprint = this._computeMegaProxyConfigFingerprint(cfg);
    if (this._megaProxyManager) {
      if (!this._ownsMegaProxyManager || this._megaProxyConfigKey === fingerprint) {
        return this._megaProxyManager;
      }
      this.invalidateMegaProxyManager();
    }
    if (this._megaOptions.proxyManager) {
      this._megaProxyManager = this._megaOptions.proxyManager;
      this._ownsMegaProxyManager = false;
      this._megaProxyConfigKey = fingerprint;
      return this._megaProxyManager;
    }
    this._megaProxyManager = new MegaSmartProxyManager({
      customProxies: cfg.customProxiesEnc,
      customProxyUrl: cfg.customProxyUrlEnc,
      proxyUrlRefreshMinutes: cfg.proxyUrlRefreshMinutes,
      usePublicProxyFallback: cfg.usePublicProxyFallback,
      rawProxyConfig: cfg.smartProxyConfig,
      prewarmTargetHealthy: Math.max(16, Math.min(64, cfg.proxyMaxParallelSlots))
    });
    this._ownsMegaProxyManager = true;
    this._megaProxyConfigKey = fingerprint;
    return this._megaProxyManager;
  }

  _getMegaProxyManager() {
    return this._ensureMegaSmartProxyManager();
  }

  _kickMegaProxyWarmup(proxyManager, megaCfg) {
    if (!proxyManager) return;
    const signal = this.abortController ? this.abortController.signal : undefined;
    if (signal && signal.aborted) return;
    const targetHealthy = Math.max(16, Math.min(64, (megaCfg && megaCfg.proxyMaxParallelSlots) || 32));
    Promise.resolve()
      .then(() => (typeof proxyManager.ensureLoaded === 'function' ? proxyManager.ensureLoaded(signal) : null))
      .then(() => {
        if (signal && signal.aborted) return null;
        if (typeof proxyManager.prewarm === 'function') {
          return proxyManager.prewarm(null, signal, { targetHealthy });
        }
        return null;
      })
      .catch(() => {});
  }

  _getVoeRemotePoller() {
    if (!this._voeRemotePoller) {
      this._voeRemotePoller = this._megaOptions.createVoeRemotePoller();
    }
    return this._voeRemotePoller;
  }

  _planMegaTasks(tasks, batchId, planOpts = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    if (this.abortController && this.abortController.signal.aborted) return;
    const megaCfg = this._getMegaConfig();
    const megaTasks = tasks.filter(t => this._isMegaTask(t));
    if (megaTasks.length === 0) return;
    const allowRetry = Boolean(planOpts && planOpts.allowRetry);

    if (megaCfg.byseViaVoeChain === true) {
      const byseCounts = new Map();
      for (const task of megaTasks) {
        if (task.hoster !== 'byse.sx' || task.megaMeta.sourceKind !== 'file') continue;
        const key = this._getCanonicalMegaKey(task);
        if (!key) continue;
        byseCounts.set(key, (byseCounts.get(key) || 0) + 1);
      }
      for (const task of megaTasks) {
        if (task.hoster !== 'voe.sx' || task.megaMeta.sourceKind !== 'file') continue;
        const key = this._getCanonicalMegaKey(task);
        if (!key) continue;
        const byseCount = byseCounts.get(key) || 0;
        if (byseCount <= 0) continue;
        const existing = this._voeChainMap.get(key);
        if (existing) {
          if (existing.settled && existing.rejected) {
            this._voeChainMap.delete(key);
          } else {
            existing.consumers = (existing.consumers || 0) + byseCount;
            continue;
          }
        }
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        promise.catch(() => {});
        this._voeChainMap.set(key, { promise, resolve, reject, settled: false, rejected: false, consumers: byseCount });
      }
    }

    const stagedByKey = new Map();
    const stagedTasks = [];
    for (const task of megaTasks) {
      if (this._shouldUseVoeNativeRemote(task) || this._shouldUseByseViaVoeChain(task)) continue;
      if (!this._hasAvailableAccountForTask(task)) continue;
      const taskSettings = this._getSettings(task.hoster);
      const taskFileSize = Number(task.megaMeta && task.megaMeta.fileSize) || 0;
      if (taskSettings.maxSizeMb > 0 && taskFileSize > taskSettings.maxSizeMb * 1024 * 1024) continue;
      const key = this._getCanonicalMegaKey(task);
      if (!key) continue;
      let group = stagedByKey.get(key);
      if (!group) {
        group = { meta: task.megaMeta, hosters: [] };
        stagedByKey.set(key, group);
      }
      if (task.hoster) group.hosters.push(task.hoster);
      stagedTasks.push(task);
    }

    if (stagedByKey.size > 0) {
      if (megaCfg.downloadMode === 'proxy-swarm' || megaCfg.downloadMode === 'hybrid') {
        const proxyManager = this._ensureMegaSmartProxyManager(megaCfg);
        if (proxyManager) {
          this._kickMegaProxyWarmup(proxyManager, megaCfg);
        }
      }
      const coordinator = this._ensureMegaStageCoordinator(batchId);
      if (typeof coordinator.setDownloadFactory === 'function') {
        coordinator.setDownloadFactory((meta, opts) => this._downloadMegaForStage(meta, opts));
      }
      if (
        typeof coordinator.setPrewarmFactory === 'function'
        && typeof this._megaOptions.prewarmMegaDownloadUrls === 'function'
      ) {
        coordinator.setPrewarmFactory((meta, opts) => this._prewarmMegaForStage(meta, opts));
      }
      for (const [key, group] of stagedByKey.entries()) {
        coordinator.registerFilePlan(key, group.meta, group.hosters, { allowRetry, autoPrefetch: false });
      }
      for (const task of stagedTasks) {
        this._plannedStagedTasks.add(task);
      }
      if (typeof coordinator.kickPrefetch === 'function') {
        coordinator.kickPrefetch();
      }
    }
  }

  _consumeVoeChainEntry(canonicalKey, entry) {
    if (!entry) return;
    entry.consumers = Math.max(0, (entry.consumers || 1) - 1);
    if (entry.consumers === 0 && entry.settled && this._voeChainMap.get(canonicalKey) === entry) {
      this._voeChainMap.delete(canonicalKey);
    }
  }

  _resolveVoeChain(canonicalKey, payload) {
    const entry = this._voeChainMap.get(canonicalKey);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.rejected = false;
    entry.resolve(payload);
    if ((entry.consumers || 0) <= 0 && this._voeChainMap.get(canonicalKey) === entry) {
      this._voeChainMap.delete(canonicalKey);
    }
  }

  _rejectVoeChain(canonicalKey, err) {
    const entry = this._voeChainMap.get(canonicalKey);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.rejected = true;
    entry.reject(err);
    if ((entry.consumers || 0) <= 0 && this._voeChainMap.get(canonicalKey) === entry) {
      this._voeChainMap.delete(canonicalKey);
    }
  }

  async _cleanupMegaBatchResources() {
    for (const entry of this._voeChainMap.values()) {
      if (!entry.settled) {
        entry.settled = true;
        entry.rejected = true;
        entry.reject(new Error('Batch beendet'));
      }
    }
    this._voeChainMap.clear();
    this._megaStageTasks.clear();
    this._megaStageLeaders.clear();
    this._lastPoolHealthyDisplay = 0;
    this._lastPoolHealthyUpdateMs = 0;
    if (this._voeRemotePoller) {
      try { this._voeRemotePoller.dispose(); } catch {}
      this._voeRemotePoller = null;
    }
    const tasks = [];
    if (this._megaProxyManager && typeof this._megaProxyManager.cancelPrewarm === 'function') {
      try { this._megaProxyManager.cancelPrewarm(); } catch {}
    }
    if (this._ownsMegaProxyManager && this._megaProxyManager && !this._megaOptions.keepProxyWarm) {
      tasks.push(this.invalidateMegaProxyManager());
    }
    if (this._ownsMegaStageCoordinator && this._megaStageCoordinator) {
      const coord = this._megaStageCoordinator;
      const shutdownAbort = this._shutdownAbort === true;
      const batchAborted = Boolean(this.abortController && this.abortController.signal && this.abortController.signal.aborted);
      const preserveRetained = shutdownAbort || !batchAborted;
      const preserveReady = shutdownAbort;
      const clearRetryCache = !shutdownAbort && batchAborted;
      tasks.push(
        Promise.resolve()
          .then(() => coord.cleanupBatch({ preserveRetained, preserveReady, clearRetryCache }))
          .catch(() => {})
          .finally(() => {
            if (this._megaStageCoordinator === coord) {
              this._megaStageCoordinator = null;
              this._ownsMegaStageCoordinator = false;
            }
          })
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async _cleanupMegaBatchResourcesBounded(timeoutMs = 3500) {
    let finished = false;
    const cleanupPromise = this._cleanupMegaBatchResources()
      .catch(() => {})
      .finally(() => { finished = true; });
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await cleanupPromise;
      return;
    }
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    await Promise.race([cleanupPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (!finished) {
      this._megaStageCoordinator = null;
      this._ownsMegaStageCoordinator = false;
    }
  }

  async dispose() {
    this._disposeSemaphoreTimers();
    const retired = Array.from(this._retiredProxyManagers);
    this._retiredProxyManagers.clear();
    await Promise.allSettled([
      this.invalidateMegaProxyManager({ forceClose: true }),
      ...retired.map(mgr => this._closeProxyManagerSafe(mgr))
    ]);
    this._vidmolySessionCache.clear();
    this._vidmolyLoginInFlight.clear();
    this._vidmolyClaimedCodes.clear();
    this._vidmolyUnconfirmedStreaks.clear();
    if (typeof VoeUploader.invalidateSessionCaches === 'function') {
      for (const [key, entry] of this._voeSessionCache.entries()) {
        if (entry && entry.controlSessionKey) VoeUploader.invalidateSessionCaches(entry.controlSessionKey);
        VoeUploader.invalidateSessionCaches(`account:${key}`);
      }
    }
    this._voeSessionCache.clear();
    this._voeLoginInFlight.clear();
  }

  _formatSpeedLabel(speedRaw) {
    if (typeof speedRaw === 'string' && speedRaw.trim()) return speedRaw.trim();
    const bps = Number(speedRaw);
    if (!Number.isFinite(bps) || bps <= 0) return '';
    if (bps >= 1000 * 1000) return `${Math.round(bps / 1000000)} MB/s`;
    if (bps >= 1000) return `${Math.round(bps / 1000)} KB/s`;
    return `${Math.round(bps)} B/s`;
  }

  _formatMegaSpeed(bps) {
    const val = Number(bps);
    if (!Number.isFinite(val) || val <= 0) return '';
    const mb = val / 1000000;
    if (mb >= 10) return `${Math.round(mb)} MB/s`;
    if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
    const kb = val / 1000;
    if (kb >= 1) return `${Math.round(kb)} KB/s`;
    return '';
  }

  _resolveMegaStageMode(info) {
    const stage = String((info && info.stage) || '').trim().toLowerCase();
    if (stage === 'real-debrid') return 'real-debrid';
    const rawMode = String((info && (info.mode || info.megaMode || stage)) || '').trim().toLowerCase();
    if (rawMode === 'real-debrid') return 'real-debrid';
    if (rawMode === 'hybrid') return 'hybrid';
    if (rawMode === 'proxy-swarm' || rawMode === 'smart-proxy' || rawMode === 'proxy') return 'proxy-swarm';
    if (rawMode === 'preparing') return 'preparing';
    return 'direct';
  }

  _resolveMegaPhase(info) {
    if (!info || typeof info !== 'object') return null;
    const explicit = String(info.megaPhase || '').trim().toLowerCase();
    if (explicit === 'queued' || explicit === 'starting' || explicit === 'downloading' || explicit === 'staged-ready') {
      return explicit;
    }
    const state = String(info.state || '').trim().toLowerCase();
    if (state === 'planned' || state === 'waiting-budget' || state === 'waiting-download') return 'queued';
    if (state === 'ready') return 'staged-ready';
    if (state === 'failed' || state === 'cleaned') return null;
    const loaded = Number(info.bytesDownloaded ?? info.downloadedBytes) || 0;
    const pct = Number(info.percent) || 0;
    const speed = Number(info.speedBytesPerSec ?? info.speedBps) || 0;
    if (loaded <= 0 && pct <= 0 && speed <= 0) return 'starting';
    return 'downloading';
  }

  _extractMegaProgressMetrics(info) {
    const total = Number(info && info.totalBytes) || 0;
    const loaded = Number(info && (info.bytesDownloaded ?? info.downloadedBytes)) || 0;
    const rawPct = info && info.percent;
    const pct = rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct))
      ? Math.max(0, Math.min(100, Math.round(Number(rawPct))))
      : (total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : 0);
    const speedBps = Math.max(0, Math.round(Number(info && (info.speedBytesPerSec ?? info.speedBps)) || 0));
    const activeProxies = Math.max(0, Math.round(Number(info && info.activeProxies) || 0));
    const directSlots = Math.max(0, Math.round(Number(info && info.directSlots) || 0));
    const proxySlots = Math.max(0, Math.round(Number(info && (info.activeProxySlots ?? info.proxySlots)) || 0));
    const poolHealthy = Math.max(0, Math.round(Number(info && (info.poolHealthy ?? info.proxyPoolReady ?? info.activeProxies)) || 0));
    const proxyAuthWarning = Boolean(info && (info.proxyAuthWarning || info.authErrorDetected));
    const probing = Boolean(info && info.probing);
    return { total, loaded, pct, speedBps, activeProxies, directSlots, proxySlots, poolHealthy, proxyAuthWarning, probing };
  }

  _formatMegaStageDetail(info) {
    const megaPhase = this._resolveMegaPhase(info);
    const { pct } = this._extractMegaProgressMetrics(info);
    if (megaPhase === 'queued') return 'Vorab-Queue';
    if (megaPhase === 'staged-ready') return 'Wartet';
    if (megaPhase === 'starting') return 'MEGA startet · 0%';
    return `MEGA lädt · ${pct}%`;
  }

  async _checkBysePreUploadStorage(task, fileSize, signal) {
    if (!task || task.hoster !== 'byse.sx' || !this.checkByseStorage || !task.apiKey) return;
    let verdict = null;
    try {
      verdict = await this.checkByseStorage({ id: task.accountId, apiKey: task.apiKey }, fileSize, signal);
    } catch (err) {
      if (err && (err.storageFull === true || err.storageExhausted === true || err.name === 'AbortError')) throw err;
      if (signal && signal.aborted) throw err;
      return;
    }
    if (verdict && verdict.isFull === true) {
      const err = new Error('BYSE Account-Speicher voll');
      err.storageFull = true;
      err.storageExhausted = true;
      err.accountError = true;
      throw err;
    }
  }

  async _checkVoePreUploadStorage(task, fileSize, signal) {
    let resolvedSize = fileSize;
    let resolvedSignal = signal;
    if (fileSize && typeof fileSize === 'object' && 'aborted' in fileSize && signal === undefined) {
      resolvedSignal = fileSize;
      resolvedSize = 0;
    }
    if (!task || task.hoster !== 'voe.sx' || !this.checkVoeStorage) return;
    if (!task.username && !task.apiKey) return;
    let verdict = null;
    try {
      verdict = await this.checkVoeStorage(this._buildAccountObjectFromTask(task), resolvedSize, resolvedSignal);
    } catch (err) {
      if (err && (err.storageFull === true || err.storageExhausted === true || err.name === 'AbortError')) throw err;
      if (resolvedSignal && resolvedSignal.aborted) throw err;
      return;
    }
    if (verdict && verdict.isFull === true) {
      const err = new Error('VOE Account-Speicher voll');
      err.storageFull = true;
      err.storageExhausted = true;
      err.accountError = true;
      err.remoteErrorCode = 'storageFull';
      throw err;
    }
  }

  _prewarmMegaForStage(meta, opts = {}) {
    const prewarmFn = this._megaOptions.prewarmMegaDownloadUrls;
    if (typeof prewarmFn !== 'function' || !meta) return null;
    const megaCfg = this._getMegaConfig();
    const proxyManager = this._ensureMegaSmartProxyManager(megaCfg);
    const requestedCount = Number(opts.count);
    const defaultCount = this._getMegaPrewarmUrlCount(megaCfg);
    const count = megaCfg.downloadMode === 'direct-only'
      ? 1
      : (Number.isFinite(requestedCount) && requestedCount > 0 ? Math.min(6, Math.floor(requestedCount)) : defaultCount);
    return prewarmFn(meta, {
      count,
      proxyManager,
      smartProxyEnabled: megaCfg.smartProxyEnabled && megaCfg.downloadMode !== 'direct-only',
      signal: opts.signal
    });
  }

  async _downloadMegaForStage(meta, opts = {}) {
    const megaCfg = this._getMegaConfig();
    const proxyManager = this._ensureMegaSmartProxyManager(megaCfg);
    const downloadMode = megaCfg.downloadMode;
    const stageMode = downloadMode === 'direct-only' && !megaCfg.realDebridApiKey
      ? 'direct-only'
      : (downloadMode === 'proxy-swarm' ? 'proxy-only' : 'auto');
    const destPath = opts.destPath || opts.filePath;
    const fileName = (meta && meta.fileName) || path.basename(String(destPath || 'mega-file'));
    const startedAt = Date.now();
    let loggedSwarmActivation = false;
    let loggedAuthWarning = false;
    let lastMode = downloadMode === 'proxy-swarm' ? 'proxy-swarm' : (downloadMode === 'hybrid' ? 'hybrid' : 'direct');
    let displayMode = lastMode;
    let lastModeChangeMs = 0;
    let emaSpeedBps = 0;
    const proxySlotWindow = [];
    let displayProxySlots = 0;
    let lastProxySlotsUpdateMs = 0;
    let peakActiveProxies = 0;
    let sawAuthWarning = false;
    const suggested = Number(opts.suggestedDirectConcurrency);
    const directConcurrency = Number.isFinite(suggested) && suggested > 0
      ? Math.min(megaCfg.directConcurrency, Math.round(suggested))
      : megaCfg.directConcurrency;

    const readProxyStats = () => {
      try {
        if (proxyManager && typeof proxyManager.getStats === 'function') {
          return proxyManager.getStats() || null;
        }
      } catch {}
      return null;
    };

    const getVerifiedProxyCount = (stats, fallbackCount = 0) => {
      if (stats && Number.isFinite(Number(stats.verifiedHealthy))) return Number(stats.verifiedHealthy);
      if (stats && Number.isFinite(Number(stats.activeHealthy))) return Number(stats.activeHealthy);
      return Math.max(0, Number(fallbackCount) || 0);
    };

    const wrappedOnProgress = (info) => {
      const now = Date.now();
      const rawMode = this._resolveMegaStageMode(info);
      lastMode = rawMode;
      const directSlots = Math.max(0, Math.round(Number(info && info.directSlots) || 0));
      const rawProxySlots = Math.max(0, Math.round(Number(info && (info.activeProxySlots ?? info.proxySlots)) || 0));
      const rawSpeedBps = Math.max(0, Math.round(Number(info && (info.speedBytesPerSec ?? info.speedBps)) || 0));
      const pct = Math.max(0, Math.min(100, Math.round(Number(info && info.percent) || 0)));

      if (pct >= 100) {
        emaSpeedBps = 0;
      } else if (rawSpeedBps > 0) {
        emaSpeedBps = emaSpeedBps > 0 ? Math.round((0.35 * rawSpeedBps) + (0.65 * emaSpeedBps)) : rawSpeedBps;
      }

      proxySlotWindow.push({ ts: now, slots: rawProxySlots });
      while (proxySlotWindow.length > 0 && now - proxySlotWindow[0].ts > 2000) {
        proxySlotWindow.shift();
      }
      const rollingMaxSlots = proxySlotWindow.reduce((max, item) => Math.max(max, item.slots), 0);
      if (
        pct >= 100
        || (displayProxySlots === 0 && rollingMaxSlots > 0)
        || now - lastProxySlotsUpdateMs >= 1000
      ) {
        displayProxySlots = pct >= 100 ? 0 : rollingMaxSlots;
        lastProxySlotsUpdateMs = now;
      }

      const immediateModeSwitch = rawMode === 'real-debrid'
        || (rawMode === 'proxy-swarm' && (downloadMode !== 'hybrid' || directSlots === 0 && (rawProxySlots > 0 || rawSpeedBps > 0)));
      if (rawMode !== displayMode) {
        if (immediateModeSwitch || lastModeChangeMs === 0 || now - lastModeChangeMs >= 1500) {
          displayMode = rawMode;
          lastModeChangeMs = now;
        }
      }

      const activeCount = Math.max(0, Math.round(Number(info && info.activeProxies) || 0));
      if (activeCount > peakActiveProxies) peakActiveProxies = activeCount;
      const stats = (rawMode === 'proxy-swarm' || rawMode === 'hybrid' || (info && (info.authErrorDetected || info.proxyAuthWarning)))
        ? readProxyStats()
        : null;
      const poolHealthy = Math.max(
        0,
        Math.round(Number(info && (info.poolHealthy ?? info.proxyPoolReady)) || getVerifiedProxyCount(stats, activeCount))
      );
      const authWarn = Boolean(
        (info && (info.authErrorDetected || info.proxyAuthWarning))
        || (stats && stats.authErrorDetected)
      );
      if (authWarn) {
        sawAuthWarning = true;
        if (!loggedAuthWarning) {
          loggedAuthWarning = true;
          this._emitDebugLog(`[MEGA-STAGE] Proxy-Auth/Whitelist-Warnung erkannt (HTTP 407/403): file=${fileName}`);
        }
      }
      if ((rawMode === 'proxy-swarm' || rawMode === 'hybrid') && !loggedSwarmActivation) {
        loggedSwarmActivation = true;
        const verifiedCount = Math.max(activeCount, getVerifiedProxyCount(stats, activeCount));
        const reason = downloadMode === 'auto' ? ' (HTTP 509)' : '';
        this._emitDebugLog(`[MEGA-STAGE] Proxy-Schwarm aktiviert${reason}: file=${fileName} mode=${rawMode} activeProxies=${verifiedCount}`);
      }
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({
          ...(info && typeof info === 'object' ? info : {}),
          mode: displayMode,
          speedBps: emaSpeedBps,
          speedBytesPerSec: emaSpeedBps,
          directSlots,
          proxySlots: displayProxySlots,
          activeProxySlots: displayProxySlots,
          poolHealthy,
          proxyPoolReady: poolHealthy,
          proxyAuthWarning: authWarn
        });
      }
    };

    const retainedProxy = Boolean(proxyManager && typeof proxyManager.retain === 'function');
    if (retainedProxy) {
      try { proxyManager.retain(); } catch {}
    }
    if (proxyManager) {
      this._proxyManagerUses.set(proxyManager, (this._proxyManagerUses.get(proxyManager) || 0) + 1);
    }

    try {
      const res = await this._megaOptions.downloadMegaFileToPath(meta, destPath, {
        realDebridApiKey: megaCfg.realDebridApiKey,
        proxyManager,
        downloadMode,
        smartProxyEnabled: megaCfg.smartProxyEnabled,
        stageMode,
        directConcurrency,
        suggestedDirectConcurrency: Number.isFinite(suggested) && suggested > 0 ? Math.round(suggested) : undefined,
        proxyMaxParallelSlots: megaCfg.proxyMaxParallelSlots,
        proxyConcurrency: megaCfg.proxyMaxParallelSlots,
        directChunkSizeBytes: megaCfg.directChunkSizeMb * 1024 * 1024,
        recheck509WindowMs: megaCfg.recheck509Minutes * 60000,
        ...(Array.isArray(opts.prefetchedGUrls) && opts.prefetchedGUrls.length > 0 ? { prefetchedGUrls: opts.prefetchedGUrls } : {}),
        signal: opts.signal,
        onProgress: wrappedOnProgress
      });
      const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
      const finalSize = Number((res && res.fileSize) || (meta && meta.fileSize) || 0);
      const speedMb = finalSize > 0 ? (finalSize / 1000000 / elapsedSec).toFixed(1) : '0.0';
      const proxyStats = readProxyStats();
      const resStats = res && res.stats && typeof res.stats === 'object' ? res.stats : {};
      const finalMode = this._resolveMegaStageMode({
        mode: res && res.mode,
        stage: (res && res.stage) || lastMode
      });
      const activeProxies = Math.max(
        peakActiveProxies,
        Number(resStats.distinctProxiesUsed) || 0,
        getVerifiedProxyCount(proxyStats, 0)
      );
      const banned509 = Math.max(0, Number(resStats.banned509 ?? (proxyStats && proxyStats.banned509)) || 0);
      const hedgedWins = Math.max(0, Number(resStats.hedgedWins) || 0);
      const gUrlTokens = Math.max(0, Number(resStats.gUrlTokens ?? resStats.gUrlTokenCount ?? resStats.tokenPoolSize) || 0);
      const authWarning = sawAuthWarning || Boolean(proxyStats && proxyStats.authErrorDetected);
      const extra = [];
      if (finalMode === 'proxy-swarm' || finalMode === 'hybrid' || activeProxies > 0) {
        extra.push(`activeProxies=${activeProxies}`);
      }
      if (gUrlTokens > 1) extra.push(`gUrlTokens=${gUrlTokens}`);
      if (banned509 > 0) extra.push(`banned509=${banned509}`);
      if (hedgedWins > 0) extra.push(`hedgedWins=${hedgedWins}`);
      if (authWarning) extra.push('authWarning=true');
      const extraNote = extra.length > 0 ? ` ${extra.join(' ')}` : '';
      this._emitDebugLog(`[MEGA-STAGE] Bereit: file=${fileName} mode=${finalMode} sizeMB=${(finalSize / 1000000).toFixed(1)} speed=${speedMb} MB/s${extraNote}`);
      return res;
    } catch (err) {
      if (err && typeof err === 'object' && err.name !== 'AbortError' && err.code !== 'ABORT_ERR') {
        err.isMegaStageError = true;
        if (err.code === 'MEGA_PROXY_AUTH_REQUIRED' && !String(err.message || '').trim()) {
          err.message = 'Proxy-Authentifizierung oder IP-Whitelist erforderlich (HTTP 407/403)';
        }
        const proxyStats = readProxyStats();
        const activeProxies = Math.max(peakActiveProxies, getVerifiedProxyCount(proxyStats, 0));
        const banned509 = Math.max(0, Number(proxyStats && proxyStats.banned509) || 0);
        const authWarning = err.code === 'MEGA_PROXY_AUTH_REQUIRED' || sawAuthWarning || Boolean(proxyStats && proxyStats.authErrorDetected);
        const errNotes = [`mode=${lastMode}`];
        if (proxyManager) errNotes.push(`activeProxies=${activeProxies}`);
        if (banned509 > 0) errNotes.push(`banned509=${banned509}`);
        if (authWarning) errNotes.push('authWarning=true');
        this._emitDebugLog(`[MEGA-STAGE] Fehler: file=${fileName} code=${err.code || err.name || 'ERR'} msg=${err.message || String(err)} ${errNotes.join(' ')}`);
      }
      throw err;
    } finally {
      if (proxyManager) {
        const remaining = Math.max(0, (this._proxyManagerUses.get(proxyManager) || 1) - 1);
        if (remaining === 0) {
          this._proxyManagerUses.delete(proxyManager);
        } else {
          this._proxyManagerUses.set(proxyManager, remaining);
        }
        if (retainedProxy && typeof proxyManager.releaseUse === 'function') {
          try { proxyManager.releaseUse(); } catch {}
        }
        if (remaining === 0 && this._retiredProxyManagers.has(proxyManager)) {
          this._retiredProxyManagers.delete(proxyManager);
          if (typeof proxyManager.retire !== 'function') {
            void this._closeProxyManagerSafe(proxyManager);
          }
        }
      }
    }
  }

  async _acquireMegaStagedFile(task, coordinator, ctx) {
    const { uploadId, jobId, fileName, fileSize, maxAttempts, signal, leaseId, forceRestage } = ctx;
    const canonicalKey = this._getCanonicalMegaKey(task);
    const taskCtx = ctx.taskCtx || this._registerMegaStageTask(canonicalKey, {
      task,
      uploadId,
      jobId,
      fileName,
      fileSize,
      maxAttempts,
      enteredHosterUpload: false,
      settled: false,
      lastEmit: 0,
      lastPhase: '',
      lastMode: '',
      lastPct: -1,
      lastSpeedKbs: -1,
      lastAuthWarning: false
    });

    const downloadFn = (destPath, dlCtx) => this._downloadMegaForStage(task.megaMeta, {
      destPath,
      filePath: destPath,
      canonicalKey,
      signal: dlCtx.signal,
      onProgress: dlCtx.onProgress,
      meta: dlCtx.meta || task.megaMeta,
      suggestedDirectConcurrency: dlCtx.suggestedDirectConcurrency,
      ...(Array.isArray(dlCtx.prefetchedGUrls) && dlCtx.prefetchedGUrls.length > 0 ? { prefetchedGUrls: dlCtx.prefetchedGUrls } : {})
    });

    const onProgress = (info) => {
      this._emitMegaStageProgress(taskCtx, info);
    };

    try {
      const staged = await coordinator.acquireStagedFile(canonicalKey, downloadFn, {
        hoster: task.hoster,
        leaseId,
        signal,
        onProgress,
        meta: task.megaMeta,
        forceRestage: Boolean(forceRestage),
        failedFilePath: ctx.failedFilePath || null
      });
      this._wakeMegaStageGatesForKey(canonicalKey);
      return staged;
    } catch (err) {
      if (err && typeof err === 'object' && err.name !== 'AbortError' && err.code !== 'ABORT_ERR' && !(signal && signal.aborted)) {
        err.isMegaStageError = true;
      }
      throw err;
    }
  }

  _buildAccountObjectFromTask(task) {
    return {
      id: task.accountId,
      label: task.accountLabel,
      authType: task.authType,
      username: task.username,
      password: task.password,
      apiKey: task.apiKey
    };
  }

  _findAccountInPool(hoster, accountId) {
    if (!accountId) return null;
    const pool = this.accountPools && Array.isArray(this.accountPools[hoster]) ? this.accountPools[hoster] : [];
    return pool.find(acc => acc && acc.id === accountId) || null;
  }

  async _runMegaVoeNativeRemote(task, ctx) {
    const { uploadId, jobId, fileName, fileSize, maxAttempts, signal, releaseSlots, acquireSlots } = ctx;
    const attemptedAccounts = new Set([task.accountId].filter(Boolean));
    const poller = this._getVoeRemotePoller();
    let resumeSpec = task.remoteResume && (task.remoteResume.remoteJobId || task.remoteResume.fileCode)
      ? { ...task.remoteResume }
      : null;

    if (resumeSpec) {
      const resumeAccountId = resumeSpec.accountId || task.accountId;
      if (resumeAccountId && this._failedAccounts.has(`voe.sx:${resumeAccountId}`)) {
        resumeSpec = null;
      } else if (resumeSpec.accountId && resumeSpec.accountId !== task.accountId) {
        const resumedAccount = this._findAccountInPool('voe.sx', resumeSpec.accountId);
        if (resumedAccount) {
          this._applyAccountCredentials(task, resumedAccount);
          attemptedAccounts.add(resumedAccount.id);
        } else {
          resumeSpec = null;
        }
      }
    }

    const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster, phase: 'uploading' };
    this.activeJobs.set(uploadId, activeEntry);
    let slotsHeld = true;

    try {
      while (true) {
        if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
        const account = this._buildAccountObjectFromTask(task);
        try {
          if (!slotsHeld) {
            if (typeof acquireSlots === 'function') await acquireSlots();
            slotsHeld = true;
            if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
          }
          if (!resumeSpec) {
            await this._checkVoePreUploadStorage(task, fileSize, signal);
          }
          const apiKey = await this._megaOptions.deriveVoeApiKey(account, { signal, fileSize });
          let queueId = null;
          let fileCode = null;
          let submittedAt = Date.now();

          if (resumeSpec) {
            queueId = resumeSpec.remoteJobId || null;
            fileCode = resumeSpec.fileCode || null;
            submittedAt = Number(resumeSpec.submittedAt) || Date.now();
            resumeSpec = null;
          } else {
            this._emitProgress(uploadId, fileName, task.hoster, {
              accountId: task.accountId,
              jobId,
              status: 'getting-server',
              progress: 0,
              bytesUploaded: 0,
              bytesTotal: fileSize,
              speedKbs: 0,
              elapsed: 0,
              remaining: 0,
              error: null,
              result: null,
              statusDetail: 'VOE Remote wird gestartet',
              attempt: 1,
              maxAttempts
            });
            const submitted = await this._megaOptions.submitVoeRemoteUpload(account, task.megaMeta.rawUrl, {
              apiKey,
              signal
            });
            queueId = submitted.queueId ?? null;
            fileCode = submitted.fileCode || null;
            submittedAt = Number(submitted.submittedAt) || Date.now();
            this._emitProgress(uploadId, fileName, task.hoster, {
              accountId: task.accountId,
              jobId,
              status: 'uploading',
              progress: 0,
              bytesUploaded: 0,
              bytesTotal: fileSize,
              speedKbs: 0,
              elapsed: 0,
              remaining: 0,
              error: null,
              result: null,
              statusDetail: 'VOE Remote eingereiht',
              remoteJobMeta: {
                remoteJobId: queueId,
                fileCode,
                accountId: task.accountId || null,
                submittedAt
              },
              attempt: 1,
              maxAttempts
            });
          }

          if (slotsHeld) {
            releaseSlots();
            slotsHeld = false;
          }

          let lastVoePct = -1;
          let lastVoeDetail = '';
          const rawResult = await poller.track({
            account,
            apiKey,
            queueId,
            fileCode,
            signal,
            onDetail: (detail) => {
              const rawPct = detail && (detail.percent ?? detail.progress);
              const pct = Number.isFinite(Number(rawPct))
                ? Math.max(0, Math.min(100, Math.round(Number(rawPct))))
                : 0;
              const speedLabel = this._formatSpeedLabel(detail && detail.speed);
              const statusDetail = speedLabel
                ? `VOE Remote ${pct} % · ${speedLabel}`
                : `VOE Remote ${pct} %`;
              if (pct === lastVoePct && statusDetail === lastVoeDetail) return;
              lastVoePct = pct;
              lastVoeDetail = statusDetail;
              const loaded = Number(detail && detail.loaded_size) > 0
                ? Number(detail.loaded_size)
                : Math.round((fileSize * pct) / 100);
              this._emitProgress(uploadId, fileName, task.hoster, {
                accountId: task.accountId,
                jobId,
                status: 'uploading',
                progress: pct / 100,
                bytesUploaded: loaded,
                bytesTotal: fileSize,
                speedKbs: 0,
                elapsed: 0,
                remaining: 0,
                error: null,
                result: null,
                statusDetail,
                attempt: 1,
                maxAttempts
              });
            }
          });

          const confirmed = assertUploadConfirmation(rawResult, 'voe.sx');
          this._recordTransferred(activeEntry, fileSize, fileSize);
          this.sessionBytes += fileSize;
          this.activeJobs.delete(uploadId);
          return { outcome: 'done', result: confirmed, account, apiKey };
        } catch (err) {
          if (signal.aborted || this.stopAfterActive || (err && err.name === 'AbortError')) {
            return { outcome: 'aborted' };
          }
          const pauseMode = classifyAccountFailure(err);
          const isAccountIssue = Boolean(
            err && (
              err.storageFull === true
              || err.storageExhausted === true
              || err.accountError === true
              || err.remoteErrorCode === 'storageFull'
              || err.remoteErrorCode === 'authError'
              || pauseMode !== 'none'
            )
          );
          if (pauseMode === 'storage-exhausted' || (err && (err.storageFull === true || err.storageExhausted === true))) {
            this._clearStorageCacheForAccount(task.hoster, task.accountId);
          }
          if (isAccountIssue && task.accountId) {
            const accountKey = `${task.hoster}:${task.accountId}`;
            if (pauseMode !== 'none' && !this._failedAccounts.has(accountKey)) {
              this._failedAccounts.set(accountKey, true);
              this._rotLog('mark-failed', {
                jobId,
                hoster: task.hoster,
                fileName,
                accountId: task.accountId,
                lastError: err && err.message ? err.message : String(err)
              });
              this.emit('account-paused', { hoster: task.hoster, accountId: task.accountId, mode: pauseMode });
              this.emit('account-failed', { hoster: task.hoster, accountId: task.accountId });
              try {
                await this._sleepUntilAbortOrStop(150, signal);
              } catch {
                if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
              }
              if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
            }
            const fallback = this._takeFallbackAccount('voe.sx', task.accountId, attemptedAccounts);
            if (fallback && !this._failedAccounts.has(`voe.sx:${fallback.id}`)) {
              this._rotLog('mega-voe-remote-rotate', {
                jobId,
                fileName,
                fromAccountId: task.accountId,
                toAccountId: fallback.id,
                reason: err && err.message ? err.message : 'account-error'
              });
              this._applyAccountCredentials(task, fallback);
              attemptedAccounts.add(fallback.id);
              continue;
            }
            return { outcome: 'failed', error: err && err.message ? err.message : 'VOE Konto nicht verfügbar' };
          }

          this._rotLog('mega-voe-remote-fallback', {
            jobId,
            fileName,
            accountId: task.accountId,
            redactedUrl: redactMegaUrl(task.megaMeta.redactedUrl || task.megaMeta.rawUrl || ''),
            reason: err && err.message ? err.message : 'remote-failed'
          });
          return { outcome: 'fallback' };
        }
      }
    } finally {
      this.activeJobs.delete(uploadId);
    }
  }

  async _runMegaByseViaVoeChain(task, ctx) {
    const { uploadId, jobId, fileName, fileSize, maxAttempts, signal, releaseSlots } = ctx;
    const canonicalKey = this._getCanonicalMegaKey(task);
    const chainEntry = this._voeChainMap.get(canonicalKey);
    if (!chainEntry) return { outcome: 'fallback' };

    const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster, phase: 'uploading' };
    this.activeJobs.set(uploadId, activeEntry);

    try {
      releaseSlots();

      this._emitProgress(uploadId, fileName, task.hoster, {
        accountId: task.accountId,
        jobId,
        status: 'uploading',
        progress: 0,
        bytesUploaded: 0,
        bytesTotal: fileSize,
        speedKbs: 0,
        elapsed: 0,
        remaining: 0,
        error: null,
        result: null,
        statusDetail: 'Warte auf VOE-Abschluss',
        attempt: 1,
        maxAttempts
      });

      let voeInfo;
      let onChainAbort = null;
      try {
        const abortPromise = new Promise((_, reject) => {
          if (signal.aborted) {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
            return;
          }
          onChainAbort = () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          };
          signal.addEventListener('abort', onChainAbort, { once: true });
        });
        voeInfo = await Promise.race([chainEntry.promise, abortPromise]);
      } catch (err) {
        if (signal.aborted || this.stopAfterActive || (err && err.name === 'AbortError')) {
          return { outcome: 'aborted' };
        }
        this._rotLog('mega-byse-chain-fallback', { jobId, fileName, reason: err && err.message ? err.message : 'voe-failed' });
        return { outcome: 'fallback' };
      } finally {
        if (onChainAbort) signal.removeEventListener('abort', onChainAbort);
        this._consumeVoeChainEntry(canonicalKey, chainEntry);
      }

      if (!voeInfo || !voeInfo.fileCode) {
        return { outcome: 'fallback' };
      }

      let voeReady;
      try {
        this._emitProgress(uploadId, fileName, task.hoster, {
          accountId: task.accountId,
          jobId,
          status: 'uploading',
          progress: 0,
          bytesUploaded: 0,
          bytesTotal: fileSize,
          speedKbs: 0,
          elapsed: 0,
          remaining: 0,
          error: null,
          result: null,
          statusDetail: 'Warte auf VOE-Encoding',
          attempt: 1,
          maxAttempts
        });
        let lastEncodingDetail = 'Warte auf VOE-Encoding';
        voeReady = await this._megaOptions.waitForVoeEncodingReady(voeInfo.account, voeInfo.fileCode, {
          apiKey: voeInfo.apiKey,
          signal,
          onDetail: (detail) => {
            const statusDetail = detail && detail.status_note ? `VOE Encoding · ${detail.status_note}` : 'Warte auf VOE-Encoding';
            if (statusDetail === lastEncodingDetail) return;
            lastEncodingDetail = statusDetail;
            this._emitProgress(uploadId, fileName, task.hoster, {
              accountId: task.accountId,
              jobId,
              status: 'uploading',
              progress: 0,
              bytesUploaded: 0,
              bytesTotal: fileSize,
              speedKbs: 0,
              elapsed: 0,
              remaining: 0,
              error: null,
              result: null,
              statusDetail,
              attempt: 1,
              maxAttempts
            });
          }
        });
      } catch (err) {
        if (signal.aborted || this.stopAfterActive || (err && err.name === 'AbortError')) {
          return { outcome: 'aborted' };
        }
        this._rotLog('mega-byse-chain-fallback', { jobId, fileName, reason: err && err.message ? err.message : 'voe-encoding-failed' });
        return { outcome: 'fallback' };
      }

      const sourceUrl = voeReady && (voeReady.download_url || voeReady.embed_url);
      if (!sourceUrl) return { outcome: 'fallback' };

      if (task.accountId && this._isPoolManaged('byse.sx')) {
        const liveByse = this._getLiveAccount('byse.sx', task.accountId);
        if (liveByse) {
          this._applyAccountCredentials(task, liveByse);
        } else {
          const replacement = this._takeFallbackAccount('byse.sx', task.accountId);
          if (replacement && !this._failedAccounts.has(`byse.sx:${replacement.id}`)) {
            this._applyAccountCredentials(task, replacement);
          } else {
            return { outcome: 'failed', error: 'Alle Accounts für byse.sx sind pausiert oder nicht verfügbar' };
          }
        }
      }
      this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName, stage: 'mega-byse-chain' });
      if (task.accountId && this._failedAccounts.has(`byse.sx:${task.accountId}`)) {
        return { outcome: 'failed', error: 'Alle Accounts für byse.sx sind pausiert oder nicht verfügbar' };
      }

      const attemptedAccounts = new Set([task.accountId].filter(Boolean));
      while (true) {
        if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
        const account = this._buildAccountObjectFromTask(task);
        try {
          await this._checkBysePreUploadStorage(task, fileSize, signal);
          const submitted = await this._megaOptions.submitByseRemoteUpload(account, sourceUrl, {
            apiKey: task.apiKey,
            signal
          });
          this._emitProgress(uploadId, fileName, task.hoster, {
            accountId: task.accountId,
            jobId,
            status: 'uploading',
            progress: 0,
            bytesUploaded: 0,
            bytesTotal: fileSize,
            speedKbs: 0,
            elapsed: 0,
            remaining: 0,
            error: null,
            result: null,
            statusDetail: 'BYSE Remote eingereiht',
            remoteJobMeta: {
              remoteJobId: null,
              fileCode: submitted.fileCode,
              accountId: task.accountId || null,
              submittedAt: submitted.submittedAt
            },
            attempt: 1,
            maxAttempts
          });
          let lastBysePct = -1;
          let lastByseDetail = '';
          const rawResult = await this._megaOptions.pollByseRemoteUpload(account, submitted.fileCode, {
            apiKey: task.apiKey,
            signal,
            onDetail: (detail) => {
              const rawPct = detail && (detail.percent ?? detail.progress);
              const pct = Number.isFinite(Number(rawPct))
                ? Math.max(0, Math.min(100, Math.round(Number(rawPct))))
                : 0;
              const statusDetail = `BYSE Remote ${pct} %`;
              if (pct === lastBysePct && statusDetail === lastByseDetail) return;
              lastBysePct = pct;
              lastByseDetail = statusDetail;
              this._emitProgress(uploadId, fileName, task.hoster, {
                accountId: task.accountId,
                jobId,
                status: 'uploading',
                progress: pct / 100,
                bytesUploaded: Math.round((fileSize * pct) / 100),
                bytesTotal: fileSize,
                speedKbs: 0,
                elapsed: 0,
                remaining: 0,
                error: null,
                result: null,
                statusDetail,
                attempt: 1,
                maxAttempts
              });
            }
          });
          const confirmed = assertUploadConfirmation(rawResult, 'byse.sx');
          if (confirmed && confirmed.file_code && task.apiKey) {
            this._recordBaselineCode('byse.sx', task.apiKey, confirmed.file_code);
          }
          this._recordTransferred(activeEntry, fileSize, fileSize);
          this.sessionBytes += fileSize;
          this.activeJobs.delete(uploadId);
          return { outcome: 'done', result: confirmed };
        } catch (err) {
          if (signal.aborted || this.stopAfterActive || (err && err.name === 'AbortError')) {
            return { outcome: 'aborted' };
          }
          const pauseMode = classifyAccountFailure(err);
          const isAccountIssue = Boolean(
            err && (
              err.storageFull === true
              || err.storageExhausted === true
              || err.accountError === true
              || err.remoteErrorCode === 'storageFull'
              || err.remoteErrorCode === 'authError'
              || pauseMode !== 'none'
            )
          );
          if (pauseMode === 'storage-exhausted' || (err && (err.storageFull === true || err.storageExhausted === true))) {
            this._clearStorageCacheForAccount(task.hoster, task.accountId);
          }
          if (isAccountIssue && task.accountId) {
            const accountKey = `${task.hoster}:${task.accountId}`;
            if (pauseMode !== 'none' && !this._failedAccounts.has(accountKey)) {
              this._failedAccounts.set(accountKey, true);
              this._rotLog('mark-failed', {
                jobId,
                hoster: task.hoster,
                fileName,
                accountId: task.accountId,
                lastError: err && err.message ? err.message : String(err)
              });
              this.emit('account-paused', { hoster: task.hoster, accountId: task.accountId, mode: pauseMode });
              this.emit('account-failed', { hoster: task.hoster, accountId: task.accountId });
              try {
                await this._sleepUntilAbortOrStop(150, signal);
              } catch {
                if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
              }
              if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
            }
            const fallback = this._takeFallbackAccount('byse.sx', task.accountId, attemptedAccounts);
            if (fallback && !this._failedAccounts.has(`byse.sx:${fallback.id}`)) {
              this._rotLog('mega-byse-remote-rotate', {
                jobId,
                fileName,
                fromAccountId: task.accountId,
                toAccountId: fallback.id,
                reason: err && err.message ? err.message : 'account-error'
              });
              this._applyAccountCredentials(task, fallback);
              attemptedAccounts.add(fallback.id);
              this._emitProgress(uploadId, fileName, task.hoster, {
                accountId: task.accountId,
                jobId,
                status: 'retrying',
                progress: 0,
                bytesUploaded: 0,
                bytesTotal: fileSize,
                speedKbs: 0,
                elapsed: 0,
                remaining: 0,
                error: 'Account-Wechsel zu Fallback',
                result: null,
                attempt: 1,
                maxAttempts
              });
              continue;
            }
            this._rotLog('rotation-end', {
              jobId,
              hoster: task.hoster,
              fileName,
              reason: 'no-byse-remote-fallback',
              lastFailedAccountId: task.accountId
            });
            return { outcome: 'failed', error: err && err.message ? err.message : 'BYSE Konto nicht verfügbar' };
          }

          this._rotLog('mega-byse-chain-fallback', {
            jobId,
            fileName,
            accountId: task.accountId,
            reason: err && err.message ? err.message : 'byse-remote-failed'
          });
          return { outcome: 'fallback' };
        }
      }
    } finally {
      this.activeJobs.delete(uploadId);
    }
  }
}

UploadManager.MAX_LOCAL_FILE_LEAD = MAX_LOCAL_FILE_LEAD;
UploadManager.resolveMaxActiveLocalFiles = resolveMaxActiveLocalFiles;

module.exports = UploadManager;
