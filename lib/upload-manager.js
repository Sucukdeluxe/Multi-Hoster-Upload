const { EventEmitter } = require('events');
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
const { getUploadReadSnapshot } = require('./upload-file-io');
const { probeFileHead } = require('./file-probe');
const { normalizeFailureDetails } = require('./upload-diagnostics');
const { classifyAccountFailure, selectFallbackAccount, isStorageExhaustedMessage } = require('./account-rotation');
const { selectUploadAuth } = require('./account-auth');
const { redactMegaUrl } = require('./mega-metadata');
const { MegaSmartProxyManager } = require('./mega-smart-proxy');
const { downloadMegaFileToPath } = require('./mega-downloader');
const { deriveVoeApiKey, submitVoeRemoteUpload, createVoeRemotePoller, waitForVoeEncodingReady } = require('./voe-remote-upload');
const { submitByseRemoteUpload, pollByseRemoteUpload } = require('./byse-remote-upload');
const { MegaStageCoordinator } = require('./mega-stage-coordinator');
const { scrubProxyCredentials } = require('./support-bundle');

const DEFAULT_SETTINGS = {
  retries: 3,
  maxSpeedKbs: 0,
  parallelCount: 2,
  restartBelowKbs: 0,
  timeIntervalSec: 0,
  maxSizeMb: 0,
  sizeMemoEnabled: true
};

class UploadManager extends EventEmitter {
  constructor(hosterSettings, globalSettings, accountPools, options = {}) {
    super();
    this.acquireDoodstreamSession = options.acquireDoodstreamSession || null;
    this._uploadFile = typeof options.uploadFile === 'function' ? options.uploadFile : uploadFile;
    this._prefetchBaseline = typeof options.prefetchBaseline === 'function' ? options.prefetchBaseline : prefetchBaseline;
    this.checkByseStorage = typeof options.checkByseStorage === 'function' ? options.checkByseStorage : null;
    this.clearByseStorageCache = typeof options.clearByseStorageCache === 'function' ? options.clearByseStorageCache : null;
    this.checkVoeStorage = typeof options.checkVoeStorage === 'function' ? options.checkVoeStorage : null;
    this.clearVoeStorageCache = typeof options.clearVoeStorageCache === 'function' ? options.clearVoeStorageCache : null;
    this._megaOptions = {
      stageCoordinator: options.megaStageCoordinator || null,
      proxyManager: options.megaProxyManager || null,
      keepProxyWarm: options.keepMegaProxyWarm === true,
      downloadMegaFileToPath: options.downloadMegaFileToPath || downloadMegaFileToPath,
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
    this._voeRemotePoller = null;
    this._voeChainMap = new Map();
    this._batchId = '';
    this.hosterSettings = hosterSettings || {};
    this.globalSettings = globalSettings || {};
    this.accountPools = accountPools || {};
    this.semaphores = {};
    this.globalSemaphore = null;
    this.abortController = new AbortController();
    this.queueAdmissionAbortController = new AbortController();
    this.queueAdmissionPending = 0;
    this.queueAdmissionWaiters = [];
    this.running = false;
    this._acceptingAdditionalJobs = true;
    this.stopAfterActive = false;
    this.statsInterval = null;
    this.startTime = 0;
    this.activeJobs = new Map();
    this.jobAbortControllers = new Map();
    this.cancelledJobIds = new Set();
    this.pendingCancelledJobIds = new Set();
    this.pendingCancelAll = false;
    this.sessionBytes = 0;
    this.transferredBytes = 0;
    this._pendingStatTransferBytes = new Map();
    this._transientErrorTotal = 0;
    this.lastStartTime = {};
    this.intervalLocks = {};
    this.globalThrottle = null;
    this._failedAccounts = new Map();
    this._accountOverrides = new Map();
    this._suspectSizeMemo = new Map();
    this._suspectGoodAccounts = new Map();
    this._doodDerivedApiKeys = new Map();
    this._doodDerivedApiKeyInFlight = new Map();
    this._vidmolySessionCache = new Map();
    this._vidmolyLoginInFlight = new Map();
    this._baselineCache = new Map();
  }

  updateAccountPools(accountPools) {
    if (accountPools && typeof accountPools === 'object') {
      this.accountPools = accountPools;
    }
  }

  replaceAccountPools(accountPools) {
    this.accountPools = accountPools && typeof accountPools === 'object' ? accountPools : {};
    this._failedAccounts.clear();
    this._accountOverrides.clear();
    this._suspectSizeMemo.clear();
    this._suspectGoodAccounts.clear();
    this._doodDerivedApiKeys.clear();
    this._doodDerivedApiKeyInFlight.clear();
    this._vidmolySessionCache.clear();
    this._vidmolyLoginInFlight.clear();
    this._baselineCache.clear();
  }

  switchAccount(hoster, fallbackAccount) {
    const prev = this._accountOverrides.get(hoster);
    this._accountOverrides.set(hoster, fallbackAccount);
    this._rotLog('switchAccount', {
      hoster,
      prevOverrideId: prev ? prev.id : null,
      toAccountId: fallbackAccount ? fallbackAccount.id : null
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
    return selectFallbackAccount({
      accounts: this.accountPools[hoster] || (override ? [override] : []),
      hoster,
      currentAccountId,
      failedKeys: this._failedAccounts,
      preferredAccountId: override?.id,
      excludedIds
    });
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
      pending += (sem && sem.pending) || 0;
      hosterSlots[hoster] = { active: sem.active, pending: sem.pending, limit: sem.limit };
    }
    return {
      activeByHoster,
      transientErrors: this._transientErrorTotal,
      pending,
      active: this.activeJobs.size,
      diskReads: getUploadReadSnapshot(),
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
    const override = this._getFallbackAccount(task.hoster, task.accountId);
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
    if (task?.hoster && task?.accountId && !this._failedAccounts.has(`${task.hoster}:${task.accountId}`)) {
      this.emit('account-succeeded', { hoster: task.hoster, accountId: task.accountId });
    }
  }

  // True if the hoster has a usable override stored that differs from the
  // account currently in the task and isn't itself already marked failed.
  // Used by the retry loop to decide "retry on same account vs break to
  // rotation" — skipping wasted attempts on a likely-bad primary when a
  // pre-resolved fallback is ready to try.
  _hasPendingOverride(hoster, currentAccountId) {
    const override = this._accountOverrides.get(hoster);
    if (!override) return false;
    if (override.id === currentAccountId) return false;
    if (this._failedAccounts.has(hoster + ':' + override.id)) return false;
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

  _emitDebugLog(message) {
    const raw = String(message || '');
    if (!raw) return;
    const megaRedacted = raw.replace(/https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/[^\s"'`<>]+/gi, (m) => redactMegaUrl(m));
    const safe = scrubProxyCredentials(megaRedacted, {
      keepUsername: false,
      proxyUrls: this._getConfiguredProxyUrlsForLog()
    });
    if (safe) this.emit('debug-log', safe);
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
    if (err.transientNetwork === true) return true;
    const messages = [];
    const seen = new Set();
    for (let current = err; current && !seen.has(current) && seen.size < 8; current = current.cause) {
      seen.add(current);
      if (current.name === 'AbortError' || current.code === 'ABORT_ERR') return false;
      if (/^(?:UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(current.code || '')) return true;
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
      /network (error|failure|problem)/i,
      /dns (lookup|error|failed)/i,
      /getaddrinfo/i,
      /fetch failed/i,
      /\bconnect (ETIMEDOUT|ECONN)/i,
      /HTTP 5\d\d\b/i,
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
    if (err.transientNetwork === true || err.megaQuota === true || err.isMegaStageError === true || err.code === 'MEGA_PROXY_AUTH_REQUIRED') return false;
    if (err.accountError === true) return true;
    if (classifyAccountFailure(err) !== 'none') return true;
    if (!err.message) return false;
    const m = String(err.message);
    const PATTERNS = [
      /Kein Upload-Server/i,
      /No upload server/i,
      /kein server/i,
      /quota/i,
      /limit (reached|exceeded|überschritten)/i,
      /rate[- ]?limit/i,
      /too many requests/i,
      /\b(401|403|429)\b/,
      /Falscher (User|Username|Passwort)/i,
      /Incorrect (Login|Password)/i,
      /invalid (credentials|api[- ]?key|token|session)/i,
      /(account|user) (banned|suspended|disabled|gesperrt)/i,
      /not authorized/i,
      /forbidden/i,
      /session (expired|abgelaufen)/i,
      // Session/CSRF hints — the account's server session went stale, which
      // no amount of retrying will fix. Re-login happens on the next account.
      /CSRF[- ]?Token nicht gefunden/i,
      /CSRF[- ]?token not found/i,
      /Bist du eingeloggt/i,
      /not logged in/i,
      // Storage exhaustion — account is full. Rotate instead of hammering it.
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
    // Live-update semaphores for running uploads
    for (const [hoster, sem] of Object.entries(this.semaphores)) {
      const settings = this._getSettings(hoster);
      sem.updateLimit(settings.parallelCount);
    }
    // Update global throttle if speed limit changed
    const newKbs = (this.globalSettings.globalMaxSpeedKbs || 0);
    if (newKbs > 0) {
      if (this.globalThrottle) {
        this.globalThrottle.updateRate(newKbs * 1000);
      } else {
        this.globalThrottle = new Throttle(newKbs * 1000);
      }
    } else {
      this.globalThrottle = null;
    }
    // Update global semaphore live
    const globalLimit = this._getGlobalParallelLimit();
    if (globalLimit > 0 && this.globalSemaphore) {
      this.globalSemaphore.updateLimit(globalLimit);
    }
    if (globalSettings && this._ownsMegaProxyManager && this._megaProxyManager) {
      const megaCfg = this._getMegaConfig();
      const nextFingerprint = this._computeMegaProxyConfigFingerprint(megaCfg);
      if (!megaCfg.smartProxyEnabled || nextFingerprint !== this._megaProxyConfigKey) {
        this.invalidateMegaProxyManager();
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

  _getGlobalThrottle() {
    const kbs = Number(this.globalSettings.globalMaxSpeedKbs || 0);
    if (!Number.isFinite(kbs) || kbs <= 0) return null;
    if (!this.globalThrottle) {
      this.globalThrottle = new Throttle(kbs * 1000);
    } else {
      this.globalThrottle.updateRate(kbs * 1000);
    }
    return this.globalThrottle;
  }

  _getSemaphore(hoster) {
    if (!this.semaphores[hoster]) {
      const settings = this._getSettings(hoster);
      this.semaphores[hoster] = new Semaphore(settings.parallelCount);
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
    this.running = true;
    this._acceptingAdditionalJobs = true;
    this.stopAfterActive = pendingCancelAll;
    this.abortController = new AbortController();
    this.queueAdmissionAbortController = new AbortController();
    this.queueAdmissionPending = 0;
    this.queueAdmissionWaiters = [];
    if (pendingCancelAll) this.abortController.abort();
    this.startTime = Date.now();
    this.sessionBytes = 0;
    this.transferredBytes = 0;
    this._pendingStatTransferBytes.clear();
    this.activeJobs.clear();
    this.jobAbortControllers.clear();
    this.cancelledJobIds.clear();
    for (const jobId of pendingCancelledJobIds) this.cancelledJobIds.add(jobId);
    this._doodDerivedApiKeys.clear();
    this._doodDerivedApiKeyInFlight.clear();
    this._vidmolyLoginInFlight.clear();
    this._baselineCache.clear();
    this.semaphores = {};
    this.globalSemaphore = null;
    this.globalThrottle = null;
    this.lastStartTime = {};
    this._failedAccounts.clear();
    this._accountOverrides.clear();
    this._suspectSizeMemo.clear();
    this._suspectGoodAccounts.clear();
    if (Array.isArray(opts.primeFailedAccounts)) {
      for (const key of opts.primeFailedAccounts) this._failedAccounts.set(key, true);
    }
    if (Array.isArray(opts.primeOverrides)) {
      for (const entry of opts.primeOverrides) {
        if (Array.isArray(entry) && entry.length === 2) this._accountOverrides.set(entry[0], entry[1]);
      }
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
    this._additionalPromises = [];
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

    this._planMegaTasks(tasks, batchId);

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

    try {
      const SPAWN_CHUNK = 100;
      const promises = [];
      for (let i = 0; i < tasks.length; i += SPAWN_CHUNK) {
        if (signal.aborted) break;
        const end = Math.min(i + SPAWN_CHUNK, tasks.length);
        for (let j = i; j < end; j++) promises.push(this._runJob(tasks[j], results, signal));
        if (end < tasks.length) await new Promise(setImmediate);
      }
      await Promise.allSettled(promises);
      while (this._additionalPromises.length > 0) {
        const batch = this._additionalPromises.splice(0);
        await Promise.allSettled(batch);
      }
      this._acceptingAdditionalJobs = false;
    } finally {
      this._acceptingAdditionalJobs = false;
      await this._cleanupMegaBatchResourcesBounded(2500);
      this.running = false;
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
    let fileSize = 0;
    let fileNotFound = false;
    const cachedResult = results && results.get(task.file);
    if (isMega) {
      fileSize = Number(task.megaMeta.fileSize) || (cachedResult && typeof cachedResult.size === 'number' ? cachedResult.size : 0);
    } else if (cachedResult && typeof cachedResult.size === 'number' && cachedResult.size > 0) {
      fileSize = cachedResult.size;
    } else {
      try { fileSize = (await fs.promises.stat(task.file)).size; } catch { fileNotFound = true; }
    }
    if (cachedResult && fileSize > 0) cachedResult.size = fileSize;

    const maxAttempts = Math.max(1, (settings.retries || 0) + 1);
    const jobAbortController = new AbortController();
    if (this.cancelledJobIds.has(jobId)) jobAbortController.abort();
    const { signal, cleanup: cleanupSignals } = this._combineSignals(batchSignal, jobAbortController.signal);
    const { signal: admissionSignal, cleanup: cleanupAdmissionSignals } = this._combineSignals(
      signal,
      this.queueAdmissionAbortController.signal
    );
    const leaveQueueAdmission = this._enterQueueAdmission();
    this.jobAbortControllers.set(jobId, jobAbortController);

    let hosterSlotAcquired = false;
    let globalSlotAcquired = false;
    let finalResultRecorded = false;
    let finalStatus = 'error';
    let lastError = null;
    let lastFailureDetails = null;
    let finalAttempt = 0;
    let deferredUpload = null;
    const useVoeNative = this._shouldUseVoeNativeRemote(task);
    const useByseChain = this._shouldUseByseViaVoeChain(task);
    let stageRegistered = isMega && !useVoeNative && !useByseChain;
    let stagedFilePath = null;
    let voeChainHandled = false;
    const buildExecTask = () => (stagedFilePath ? { ...task, file: stagedFilePath, displayName: fileName } : task);

    const recordFinalResult = (status, payload = {}) => {
      if (status === 'aborted' && jobAbortController.signal.reason === 'automation-pause' && !this.cancelledJobIds.has(jobId) && !batchSignal.aborted) payload = { ...payload, error: 'Warteschlange angehalten' };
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

      results.get(task.file).results.push(result);
      this.emit('statistics-outcome', { id: uploadId, hoster: task.hoster, status });
    };

    const emitFinalStatus = (status, payload = {}) => {
      if (status === 'aborted' && jobAbortController.signal.reason === 'automation-pause' && !this.cancelledJobIds.has(jobId) && !batchSignal.aborted) payload = { ...payload, error: 'Warteschlange angehalten' };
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
        ...(status === 'error' ? { isMegaStageError: Boolean(payload.isMegaStageError) } : {}),
        ...(status === 'error' && payload.proxyAuthWarning ? { proxyAuthWarning: true } : {}),
        ...(Object.prototype.hasOwnProperty.call(payload, 'remoteJobMeta') ? { remoteJobMeta: payload.remoteJobMeta } : {})
      });
    };

    const releaseSlots = () => {
      if (globalSlotAcquired && globalSemaphore) globalSemaphore.release();
      if (hosterSlotAcquired) hosterSemaphore.release();
      globalSlotAcquired = false;
      hosterSlotAcquired = false;
    };

    const acquireSlots = async () => {
      if (!hosterSlotAcquired) {
        await hosterSemaphore.acquire(signal);
        hosterSlotAcquired = true;
      }
      if (globalSemaphore && !globalSlotAcquired) {
        await globalSemaphore.acquire(signal);
        globalSlotAcquired = true;
      }
    };

    const finishDeferredUpload = async (deferred) => {
      try {
        const result = await this._awaitDeferredUpload(task, deferred, {
          uploadId, jobId, fileName, fileSize, signal, fileProbe: deferred.fileProbe, maxAttempts, releaseSlots, acquireSlots
        });
        if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
        emitFinalStatus('done', {
          result,
          speedKbs: deferred.speedKbs,
          elapsed: Math.round((Date.now() - deferred.startedAt) / 1000),
          attempt: deferred.attempt
        });
        recordFinalResult('done', { result, attempt: deferred.attempt });
        this._emitAccountSucceeded(task);
      } catch (err) {
        if (signal.aborted || this.cancelledJobIds.has(jobId)) {
          const error = 'Abgebrochen';
          emitFinalStatus('aborted', { error, attempt: deferred.attempt });
          recordFinalResult('aborted', { error, attempt: deferred.attempt });
          return;
        }
        const error = err && err.message ? err.message : 'Unbekannter Fehler';
        this._rotLog('deferred-upload-failure', {
          jobId, hoster: task.hoster, accountId: task.accountId, fileName, error,
          code: err && err.code ? err.code : null
        });
        emitFinalStatus('error', { error, attempt: deferred.attempt });
        recordFinalResult('error', { error, attempt: deferred.attempt });
      }
    };

    try {
      if (signal.aborted || this.cancelledJobIds.has(jobId)) {
        const error = 'Abgebrochen';
        emitFinalStatus('aborted', { error, attempt: 0 });
        recordFinalResult('aborted', { error });
        return;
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

      // The initial 'queued' emit per job is suppressed: with N=2000+ tasks
      // it produces 2000+ main→renderer IPCs back-to-back at startBatch and
      // freezes the renderer event loop for tens of seconds. The renderer
      // already holds each job in 'queued'/'preview' state from its own
      // queueJobs array; the first event it actually needs from main is the
      // 'getting-server' / 'uploading' transition for the jobs that the
      // semaphore lets through.
      await runtimePerformance.measure('slots.hoster', () => hosterSemaphore.acquire(admissionSignal));
      hosterSlotAcquired = true;

      if (this.stopAfterActive) {
        const error = 'Warteschlange angehalten';
        emitFinalStatus('aborted', { error, attempt: 0 });
        recordFinalResult('aborted', { error });
        return;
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
        if (globalSemaphore) {
          await runtimePerformance.measure('slots.global', () => globalSemaphore.acquire(admissionSignal));
          globalSlotAcquired = true;
        }
      };
      if (!isMega && settings.timeIntervalSec > 0) {
        await runtimePerformance.measure('slots.interval', () => this._waitForInterval(task.hoster, settings.timeIntervalSec * 1000, admissionSignal, acquireGlobal));
      } else await acquireGlobal();

      if (this.stopAfterActive) throw new Error('Warteschlange angehalten');

      leaveQueueAdmission();

      this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName });

      if (useVoeNative) {
        const remoteOutcome = await this._runMegaVoeNativeRemote(task, {
          uploadId, jobId, fileName, fileSize, maxAttempts, signal, releaseSlots, acquireSlots, jobStartedAt
        });
        if (remoteOutcome.outcome === 'done') {
          this._resolveVoeChain(canonicalMegaKey, {
            fileCode: remoteOutcome.result.file_code,
            account: remoteOutcome.account,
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
          const error = this.stopAfterActive && !signal.aborted ? 'Warteschlange angehalten' : 'Abgebrochen';
          this._rejectVoeChain(canonicalMegaKey, new Error(error));
          voeChainHandled = true;
          emitFinalStatus('aborted', { error, attempt: 1, remoteJobMeta: null });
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
        this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName, stage: 'mega-voe-fallback' });
        const coordinator = this._ensureMegaStageCoordinator(this._batchId);
        coordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster]);
        stageRegistered = true;
      }

      if (useByseChain) {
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
          const error = this.stopAfterActive && !signal.aborted ? 'Warteschlange angehalten' : 'Abgebrochen';
          emitFinalStatus('aborted', { error, attempt: 1, remoteJobMeta: null });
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
        this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName, stage: 'mega-byse-fallback' });
        const coordinator = this._ensureMegaStageCoordinator(this._batchId);
        coordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster]);
        stageRegistered = true;
      }

      if (isMega) {
        const coordinator = this._ensureMegaStageCoordinator(this._batchId);
        if (!stageRegistered) {
          coordinator.registerFilePlan(canonicalMegaKey, task.megaMeta, [task.hoster]);
          stageRegistered = true;
        }
        const readyStaged = typeof coordinator.getStagedIfReady === 'function'
          ? coordinator.getStagedIfReady(canonicalMegaKey)
          : null;
        let staged;
        if (readyStaged && readyStaged.filePath) {
          staged = readyStaged;
        } else {
          releaseSlots();
          staged = await this._acquireMegaStagedFile(task, coordinator, {
            uploadId, jobId, fileName, fileSize, maxAttempts, signal
          });
        }
        stagedFilePath = staged.filePath;
        if (Number.isFinite(staged.fileSize) && staged.fileSize > 0) {
          fileSize = staged.fileSize;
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
        if (!readyStaged || !readyStaged.filePath) {
          if (settings.timeIntervalSec > 0) {
            await runtimePerformance.measure('slots.interval', () => this._waitForInterval(task.hoster, settings.timeIntervalSec * 1000, signal, acquireSlots));
          } else {
            await acquireSlots();
          }
        } else if (settings.timeIntervalSec > 0) {
          await runtimePerformance.measure('slots.interval', () => this._waitForInterval(task.hoster, settings.timeIntervalSec * 1000, signal));
        }
        if (signal.aborted || this.cancelledJobIds.has(jobId)) {
          throw new Error('Aborted');
        }
        if (this.stopAfterActive) {
          throw new Error('Warteschlange angehalten');
        }
        this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName, stage: 'mega-staged' });
      }

      // A previous file of at least this size already got a suspect rejection
      // on this exact account — skip the guaranteed-to-fail multi-GB upload
      // and go straight to the alternate-account walk below.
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
          await this._sleep(3000, signal);
        }

        const jobStart = Date.now();
        let lastBytes = 0;
        let lastSpeedTime = jobStart;
        let currentSpeedKbs = 0;
        let lowSpeedSince = 0;
        let speedAbort = null;
        let speedMonitor = null;
        let uploadSignalBundle = { signal, cleanup() {} };

        try {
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
            ...(isMega ? { statusDetail: null, megaStage: null, megaMode: null, activeProxies: null, proxyAuthWarning: false } : {}),
            attempt,
            maxAttempts
          });

          const hosterThrottle = settings.maxSpeedKbs > 0
            ? new Throttle(settings.maxSpeedKbs * 1000)
            : null;
          const globalThrottle = this._getGlobalThrottle();
          const throttle = hosterThrottle && globalThrottle
            ? { consume: async (bytes, sig) => { await hosterThrottle.consume(bytes, sig); await globalThrottle.consume(bytes, sig); } }
            : hosterThrottle || globalThrottle;

          if (settings.restartBelowKbs > 0) {
            speedAbort = new AbortController();
            uploadSignalBundle = this._combineManySignals([signal, speedAbort.signal]);
            speedMonitor = setInterval(() => {
              try {
                if (currentSpeedKbs > 0 && currentSpeedKbs < settings.restartBelowKbs) {
                  if (!lowSpeedSince) lowSpeedSince = Date.now();
                  if (Date.now() - lowSpeedSince > 6000) {
                    speedAbort.abort();
                  }
                } else {
                  lowSpeedSince = 0;
                }
              } catch (e) { this._rotLog('speed-monitor-error', { jobId, error: e && e.message }); }
            }, 2000);
          }

          // Mutate this single object on each progress callback instead of
          // allocating a fresh one — callback fires on every stream chunk
          // (hundreds/sec per active job).
          const activeEntry = { jobId, speedKbs: 0, bytesUploaded: 0, hoster: task.hoster };
          this.activeJobs.set(uploadId, activeEntry);

          let lastEmitTime = 0;
          let emittedFinalTransfer = false;
          const PROGRESS_EMIT_INTERVAL = 250;

          const progressCb = (bytesUploaded, bytesTotal) => {
            try {
              const now = Date.now();
              const elapsed = Math.round((now - jobStart) / 1000);
              const timeDelta = (now - lastSpeedTime) / 1000;
              if (Number.isFinite(timeDelta) && timeDelta >= 1) {
                const bytesDelta = bytesUploaded - lastBytes;
                currentSpeedKbs = Math.round(bytesDelta / timeDelta / 1000);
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

          await this._checkBysePreUploadStorage(task, fileSize, uploadSignalBundle.signal);
          const result = await this._executeUpload(buildExecTask(), progressCb, uploadSignalBundle.signal, throttle, fileProbe);

          if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');

          const elapsed = Math.round((Date.now() - jobStart) / 1000);
          this.sessionBytes += fileSize;
          this.activeJobs.delete(uploadId);

          if (result.clouddropJob) {
            deferredUpload = { result, speedKbs: currentSpeedKbs, startedAt: jobStart, attempt, throttle, fileProbe };
            break;
          }

          if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
            this._resolveVoeChain(canonicalMegaKey, {
              fileCode: result.file_code,
              account: { id: task.accountId, username: task.username, password: task.password, apiKey: task.apiKey },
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

          if (isSpeedRestart && attempt < maxAttempts) {
            lastError = new Error('Geschwindigkeit zu niedrig - Neustart');
            await this._sleep(3000, signal);
            continue;
          }

          lastError = err;
          // File-specific rejection — re-uploading won't change the server's
          // mind. Break out immediately; the outer file-rejected branch then
          // records the final error without burning through 5 × 3s retries.
          if (this._isFileRejectedError(err)) break;
          // Hoster-side transient flake (e.g. doodstream empty CDN form). Server
          // flake won't clear in 3s and re-uploading the whole file 4× is pure
          // bandwidth waste; bail out of the retry loop so the post-loop branch
          // can fail this file without blacklisting the account.
          if (this._isHosterTransientError(err)) {
            this._rotLog('hoster-transient', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            break;
          }
          // Account-specific errors — don't waste retries on the same account,
          // jump straight to rotation.
          if (this._shouldSkipRetryOnAccountError(err)) {
            this._rotLog('fast-fail', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            break;
          }
          // Generic non-transient error AND a fallback is already resolved for
          // this hoster: bail to rotation instead of burning more retries on a
          // possibly-dead primary. The fallback (pre-resolved at batch-start)
          // deserves a real shot. Transient network errors stay on the same
          // account — the network is the issue, not the account.
          if (!this._isTransientNetworkError(err) &&
              this._hasPendingOverride(task.hoster, task.accountId)) {
            this._rotLog('try-alternate-after-fail', {
              jobId, hoster: task.hoster, fileName, accountId: task.accountId,
              attempt, error: err && err.message ? err.message : String(err)
            });
            break;
          }
          if (attempt >= maxAttempts) break;
          // Wait 3 seconds before retry
          await this._sleep(3000, signal);
        } finally {
          if (speedMonitor) clearInterval(speedMonitor);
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
                account: { id: task.accountId, username: task.username, password: task.password, apiKey: task.apiKey },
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
      if (this._isTransientNetworkError(lastError)) {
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
        // The rotated-to account failed with a file-class error (file
        // rejection / hoster flake / network) — blacklisting it for that
        // would poison a working account for the whole batch. Fail only
        // this file instead.
        if (this._isFileRejectedError(lastError) || this._isHosterTransientError(lastError) || this._isTransientNetworkError(lastError)) {
          this._rotLog('skip-rotation-after-rotate', {
            jobId, hoster: task.hoster, fileName, accountId: task.accountId,
            lastError: lastError ? lastError.message : null
          });
          break;
        }
        const pauseMode = classifyAccountFailure(lastError);
        const alreadyMarked = this._failedAccounts.has(task.hoster + ':' + task.accountId);
        if (pauseMode !== 'none' && !alreadyMarked) {
          this._failedAccounts.set(task.hoster + ':' + task.accountId, true);
          if (task.hoster === 'doodstream.com') {
            this._clearDoodDerivedApiKey(task);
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
          await this._sleep(800, signal);
          // Re-check after the await: the user could have cancelled while
          // we were waiting for main.js to resolve the fallback. Without
          // this, rotation proceeds another full attempt-loop's worth of
          // work before the next signal-check inside _executeUpload notices.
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
        const override = this._getFallbackAccount(task.hoster, task.accountId, attemptedAccounts);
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
            await this._sleep(3000, signal);
          }
          const jobStart = Date.now();
          let lastBytes = 0;
          let lastSpeedTime = jobStart;
          let currentSpeedKbs = 0;
          let lowSpeedSince = 0;
          let speedAbort = null;
          let speedMonitor = null;
          let uploadSignalBundle = { signal, cleanup() {} };
          try {
            if (settings.restartBelowKbs > 0) {
              speedAbort = new AbortController();
              uploadSignalBundle = this._combineManySignals([signal, speedAbort.signal]);
              speedMonitor = setInterval(() => {
                try {
                  if (currentSpeedKbs > 0 && currentSpeedKbs < settings.restartBelowKbs) {
                    if (!lowSpeedSince) lowSpeedSince = Date.now();
                    if (Date.now() - lowSpeedSince > 6000) {
                      speedAbort.abort();
                    }
                  } else {
                    lowSpeedSince = 0;
                  }
                } catch (e) { this._rotLog('speed-monitor-error', { jobId, error: e && e.message }); }
              }, 2000);
            }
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
                  currentSpeedKbs = Math.round((bytesUploaded - lastBytes) / timeDelta / 1000);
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
                  error: null, result: null, attempt, maxAttempts
                });
              } catch {}
            };

            const hosterThrottle = settings.maxSpeedKbs > 0 ? new Throttle(settings.maxSpeedKbs * 1000) : null;
            const globalThrottle = this._getGlobalThrottle();
            const throttle = hosterThrottle && globalThrottle
              ? { consume: async (bytes, sig) => { await hosterThrottle.consume(bytes, sig); await globalThrottle.consume(bytes, sig); } }
              : hosterThrottle || globalThrottle;

            await this._checkBysePreUploadStorage(task, fileSize, uploadSignalBundle.signal);
            const result = await this._executeUpload(buildExecTask(), progressCb, uploadSignalBundle.signal, throttle, fileProbe);
            if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
            this.activeJobs.delete(uploadId);
            this.sessionBytes += fileSize;
            if (result.clouddropJob) {
              deferredUpload = { result, speedKbs: currentSpeedKbs, startedAt: jobStart, attempt, throttle, fileProbe };
              break;
            }
            if (isMega && task.hoster === 'voe.sx' && !voeChainHandled) {
              this._resolveVoeChain(canonicalMegaKey, {
                fileCode: result.file_code,
                account: { id: task.accountId, username: task.username, password: task.password, apiKey: task.apiKey },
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
            if (this._isHosterTransientError(err)) break;
            if (this._isTransientNetworkError(err)) break;
            if (this._shouldSkipRetryOnAccountError(err)) {
              this._rotLog('fast-fail', {
                jobId, hoster: task.hoster, fileName, accountId: task.accountId,
                attempt, error: err && err.message ? err.message : String(err), rotationRetry: true
              });
              break;
            }
            if (attempt >= maxAttempts) break;
          } finally {
            if (speedMonitor) clearInterval(speedMonitor);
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
      if (stageRegistered && this._megaStageCoordinator) {
        await this._megaStageCoordinator.releaseHoster(canonicalMegaKey, task.hoster).catch(() => {});
      }
      this.activeJobs.delete(uploadId);
      this.jobAbortControllers.delete(jobId);
      cleanupSignals();
      cleanupAdmissionSignals();
      leaveQueueAdmission();
      if (globalSlotAcquired && globalSemaphore) globalSemaphore.release();
      if (hosterSlotAcquired) hosterSemaphore.release();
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
    const { uploadId, jobId, fileName, fileSize, settings, signal, fileProbe } = ctx;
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
            currentSpeedKbs = Math.round((bytesUploaded - lastBytes) / timeDelta / 1000);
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
      const hosterThrottle = settings.maxSpeedKbs > 0 ? new Throttle(settings.maxSpeedKbs * 1000) : null;
      const globalThrottle = this._getGlobalThrottle();
      const throttle = hosterThrottle && globalThrottle
        ? { consume: async (bytes, sig) => { await hosterThrottle.consume(bytes, sig); await globalThrottle.consume(bytes, sig); } }
        : hosterThrottle || globalThrottle;
      try {
        await this._checkBysePreUploadStorage(task, fileSize, signal);
        const result = await this._executeUpload(task, progressCb, signal, throttle, fileProbe);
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

  async _executeUpload(task, progressCb, signal, throttle, fileProbe) {
    const result = await this._executeUploadUnchecked(task, progressCb, signal, throttle, fileProbe);
    if (task.hoster === 'clouddrop.cc' && result && result.clouddropJob) return result;
    return assertUploadConfirmation(result, task.hoster);
  }

  async _awaitDeferredUpload(task, deferred, ctx) {
    const { uploadId, jobId, fileName, fileSize, signal, fileProbe, maxAttempts, releaseSlots, acquireSlots } = ctx;
    let pendingJob = deferred.result.clouddropJob;
    let reuploaded = false;
    for (;;) {
      releaseSlots();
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
        if (reuploaded || !err || err.expressReupload !== true || signal.aborted) throw err;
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
    try {
      const result = await this._executeUpload(task, progressCb, signal, throttle, fileProbe);
      if (signal.aborted || this.cancelledJobIds.has(jobId)) throw new Error('Aborted');
      this.sessionBytes += fileSize;
      return result;
    } finally {
      this.activeJobs.delete(uploadId);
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

  _isVidmolyAuthError(err) {
    if (!err) return false;
    if (err.storageFull === true || err.storageExhausted === true) return false;
    const msg = String(err.message || '');
    if (/Upload für diesen Account deaktiviert|UPLOAD_DISABLED|DISK_FULL|Speicherplatz|IP-Adresse gesperrt/i.test(msg)) {
      return false;
    }
    if (err.httpStatus === 401 || err.httpStatus === 403) return true;
    return /\b(?:401|403)\b|nicht eingeloggt|unauthorized|forbidden|session/i.test(msg);
  }

  async _acquireVidmolyUploader(task, { forceRefresh = false } = {}) {
    const cacheKey = task.accountId || task.username;
    if (!forceRefresh && cacheKey) {
      const cached = this._vidmolySessionCache.get(cacheKey);
      if (cached && cached.username === task.username && cached.session && typeof cached.session.hasValidSession === 'function' && cached.session.hasValidSession()) {
        const cloned = cached.session.cloneSession();
        cloned._credentials = { username: task.username, password: task.password };
        return { uploader: cloned, fromCache: true };
      }
    }
    if (!forceRefresh && cacheKey && this._vidmolyLoginInFlight.has(cacheKey)) {
      const shared = await this._vidmolyLoginInFlight.get(cacheKey);
      const cloned = shared.cloneSession();
      cloned._credentials = { username: task.username, password: task.password };
      return { uploader: cloned, fromCache: true };
    }
    const loginPromise = (async () => {
      const fresh = new VidmolyUploader();
      await fresh.login(task.username, task.password);
      if (cacheKey && fresh.hasValidSession()) {
        this._vidmolySessionCache.set(cacheKey, { username: task.username, session: fresh.cloneSession() });
      }
      return fresh;
    })();
    if (cacheKey) {
      this._vidmolyLoginInFlight.set(cacheKey, loginPromise);
      loginPromise.finally(() => {
        if (this._vidmolyLoginInFlight.get(cacheKey) === loginPromise) {
          this._vidmolyLoginInFlight.delete(cacheKey);
        }
      }).catch(() => {});
    }
    const fresh = await loginPromise;
    const cloned = fresh.cloneSession();
    cloned._credentials = { username: task.username, password: task.password };
    return { uploader: cloned, fromCache: false };
  }

  async _executeVidmolyUpload(task, progressCb, signal, throttle) {
    const cacheKey = task.accountId || task.username;
    const { uploader: vidmoly, fromCache } = await this._acquireVidmolyUploader(task);
    try {
      const result = await vidmoly.upload(task.file, progressCb, signal, throttle);
      if (cacheKey && vidmoly.hasValidSession()) {
        this._vidmolySessionCache.set(cacheKey, { username: task.username, session: vidmoly.cloneSession() });
      }
      return result;
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (this._isVidmolyAuthError(err)) {
        if (cacheKey) this._vidmolySessionCache.delete(cacheKey);
        if (fromCache && !vidmoly._reloggedOnce) {
          const { uploader: retried } = await this._acquireVidmolyUploader(task, { forceRefresh: true });
          const result = await retried.upload(task.file, progressCb, signal, throttle);
          if (cacheKey && retried.hasValidSession()) {
            this._vidmolySessionCache.set(cacheKey, { username: task.username, session: retried.cloneSession() });
          }
          return result;
        }
      } else if (classifyAccountFailure(err) !== 'none' && cacheKey) {
        this._vidmolySessionCache.delete(cacheKey);
      }
      throw err;
    }
  }

  async _executeUploadUnchecked(task, progressCb, signal, throttle, fileProbe) {
    if (task.hoster === 'vidmoly.me' && task.username) {
      return this._executeVidmolyUpload(task, progressCb, signal, throttle);
    } else if (task.hoster === 'voe.sx' && task.username) {
      const voe = new VoeUploader();
      await voe.login(task.username, task.password);
      return voe.upload(task.file, progressCb, signal, throttle);
    } else if (task.hoster === 'doodstream.com' && task.username && !task.apiKey) {
      const derivedApiKey = await this._resolveDoodstreamApiKey(task, signal);
      if (derivedApiKey) {
        try {
          this._rotLog('doodstream-via-api', { accountId: task.accountId, fileName: this._getTaskDisplayName(task) });
          const baselineOpts = {
            doodBaseline: await this._getBaseline('doodstream.com', derivedApiKey, signal)
          };
          return await this._uploadFile('doodstream.com', task.file, derivedApiKey, progressCb, signal, throttle, baselineOpts);
        } catch (err) {
          if (signal && signal.aborted) throw err;
          if (this._isDoodDerivedKeyAuthRejection(err)) {
            this._clearDoodDerivedApiKey(task, derivedApiKey);
            this._rotLog('doodstream-api-fallback-web', {
              accountId: task.accountId,
              fileName: this._getTaskDisplayName(task)
            });
          } else {
            throw err;
          }
        }
      }
      this._rotLog('doodstream-via-web', { accountId: task.accountId, fileName: this._getTaskDisplayName(task) });
      const dood = this.acquireDoodstreamSession
        ? await this.acquireDoodstreamSession(task)
        : new DoodstreamUploader();
      if (!this.acquireDoodstreamSession) await dood.login(task.username, task.password, undefined, signal);
      return dood.upload(task.file, progressCb, signal, throttle);
    } else if (task.hoster === 'clouddrop.cc') {
      const clouddrop = new ClouddropUploader(task.apiKey);
      return clouddrop.upload(task.file, progressCb, signal, throttle);
    } else {
      const baselineOpts = {};
      if (task.hoster === 'byse.sx') {
        baselineOpts.byseBaseline = await this._getBaseline('byse.sx', task.apiKey, signal);
        if (fileProbe && fileProbe.ok !== false) baselineOpts.probeIsVideoLike = fileProbe.isVideoLike === true;
        baselineOpts.onAttachmentsHidden = (count) => this._rotLog('byse-attachments-hidden', {
          jobId: task.jobId,
          fileName: this._getTaskDisplayName(task),
          count
        });
      }
      if (task.hoster === 'doodstream.com') baselineOpts.doodBaseline = await this._getBaseline('doodstream.com', task.apiKey, signal);
      return this._uploadFile(task.hoster, task.file, task.apiKey, progressCb, signal, throttle, baselineOpts);
    }
  }

  _getBaseline(hosterName, apiKey, signal) {
    if (!apiKey) return Promise.resolve(null);
    const key = `${hosterName}:${apiKey}`;
    let pending = this._baselineCache.get(key);
    if (pending) return pending;
    pending = Promise.resolve(this._prefetchBaseline(hosterName, apiKey, signal))
      .then((result) => {
        if ((result === null || result === undefined) && this._baselineCache.get(key) === pending) {
          this._baselineCache.delete(key);
        }
        return result;
      })
      .catch((err) => {
        if (this._baselineCache.get(key) === pending) {
          this._baselineCache.delete(key);
        }
        throw err;
      });
    this._baselineCache.set(key, pending);
    return pending;
  }

  _isDoodDerivedKeyAuthRejection(err) {
    if (!err) return false;
    if (err.storageFull === true || err.storageExhausted === true) return false;
    if (err.transientNetwork === true || err.hosterTransient === true || err.fileRejected === true) return false;
    const msg = String(err.message || '');
    if (isStorageExhaustedMessage(msg)) return false;
    if (/\b(?:401|403)\b/.test(msg)) return true;
    if (/wrong auth|invalid (?:api-key|api key|apikey|key)|unauthorized|forbidden|not authorized/i.test(msg)) return true;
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
    if (signal && signal.aborted) return null;

    let inFlight = this._doodDerivedApiKeyInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        let key = '';
        let shouldCache = true;
        try {
          let session;
          if (this.acquireDoodstreamSession) {
            session = await this.acquireDoodstreamSession(task);
          } else {
            session = new DoodstreamUploader();
            await session.login(task.username, task.password, undefined, signal);
          }
          if (session && session.apiKey) {
            key = session.apiKey;
          } else if (session && typeof session.deriveApiKey === 'function') {
            key = (await session.deriveApiKey(signal)) || '';
          }
        } catch (err) {
          if (signal && signal.aborted) {
            return null;
          }
          if (err && err.otpRequired === true) {
            throw err;
          }
          if (this._isTransientNetworkError(err)) {
            shouldCache = false;
          }
          key = '';
        }
        if (signal && signal.aborted) {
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

    return inFlight;
  }

  _emitProgress(uploadId, fileName, hoster, data) {
    this.emit('progress', { uploadId, fileName, hoster, ...data });
  }

  _startStatsTimer() {
    if (this.statsInterval) clearInterval(this.statsInterval);
    this.statsInterval = setInterval(() => this._emitStats(), 1000);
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

      this.emit('stats', {
        state: this.running ? (this.stopAfterActive ? 'stopping' : 'uploading') : 'idle',
        globalSpeedKbs,
        totalBytes: this.sessionBytes + inProgressBytes,
        elapsed,
        activeJobs: activeCount,
        pendingJobs: Object.values(this.semaphores).reduce((sum, semaphore) => sum + semaphore.pending, 0)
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

    const onAbort = () => {
      controller.abort();
      cleanup();
    };

    const cleanup = () => {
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

    const listeners = liveSignals.map((signal) => {
      const handler = () => {
        controller.abort();
        cleanup();
      };
      signal.addEventListener('abort', handler, { once: true });
      return { signal, handler };
    });

    const cleanup = () => {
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
    // Serialize interval waits per hoster so concurrent jobs queue up properly
    const prev = this.intervalLocks[hoster];
    const waitAndAdmit = async () => {
      const now = Date.now();
      const last = this.lastStartTime[hoster] || 0;
      const elapsed = now - last;
      if (elapsed < intervalMs) {
        await this._sleep(intervalMs - elapsed, signal);
      }
      await admit();
      this.lastStartTime[hoster] = Date.now();
    };
    const next = prev ? prev.then(waitAndAdmit) : waitAndAdmit();
    this.intervalLocks[hoster] = next.catch(() => {});
    return next;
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
    const seenJobIds = new Set();
    for (const task of tasks) {
      if (task.jobId && (this.jobAbortControllers.has(task.jobId) || seenJobIds.has(task.jobId))) {
        addResult.alreadyInBatchJobIds.push(task.jobId);
        continue;
      }
      if (task.jobId) {
        seenJobIds.add(task.jobId);
        this.cancelledJobIds.delete(task.jobId);
        this.pendingCancelledJobIds.delete(task.jobId);
      }
      if (task && task.hoster) this._getSemaphore(task.hoster);
      newTasks.push(task);
    }
    if (newTasks.length === 0) {
      return addResult;
    }
    if (newTasks.some(task => this._isMegaTask(task))) {
      this._planMegaTasks(newTasks, this._batchId || `batch-${Date.now()}`);
    }
    for (const task of newTasks) {
      const fileName = this._getTaskDisplayName(task);
      if (!results.has(task.file)) {
        results.set(task.file, {
          name: fileName,
          size: this._isMegaTask(task) ? (Number(task.megaMeta.fileSize) || 0) : 0,
          results: []
        });
      }
      this._additionalPromises.push(this._runJob(task, results, signal));
      this._batchTaskCount++;
      addResult.added++;
    }
    return addResult;
  }

  cancelJobs(jobIds) {
    for (const jobId of jobIds || []) {
      if (!jobId) continue;
      if (!this.running) this.pendingCancelledJobIds.add(jobId);
      this.cancelledJobIds.add(jobId);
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

  pauseImmediately() {
    this.finishAfterActive();
    for (const controller of this.jobAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort('automation-pause');
    }
  }

  async resumeAfterActive() {
    const stoppedController = this.queueAdmissionAbortController;
    const pausedJobs = new Set([...this.jobAbortControllers].filter(([, controller]) => controller.signal.reason === 'automation-pause').map(([jobId]) => jobId));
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
    if (this.queueAdmissionAbortController === stoppedController && stoppedController.signal.aborted) {
      this.queueAdmissionAbortController = new AbortController();
    }
    this.stopAfterActive = false;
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

  cancel() {
    if (!this.running) {
      this.pendingCancelAll = true;
      return;
    }
    this.abortController.abort();
    this.stopAfterActive = true;
    for (const controller of this.jobAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort();
    }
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
      maxConcurrentFiles: clampInt(raw.maxConcurrentFiles, 12, 1, 25),
      maxActiveMegaDownloads: clampInt(raw.maxActiveMegaDownloads, 2, 1, 4),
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
      tempDir: typeof raw.tempDir === 'string' ? raw.tempDir.trim() : ''
    };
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
    if (this._megaStageCoordinator) return this._megaStageCoordinator;
    if (this._megaOptions.stageCoordinator) {
      this._megaStageCoordinator = this._megaOptions.stageCoordinator;
      this._ownsMegaStageCoordinator = false;
      return this._megaStageCoordinator;
    }
    const megaCfg = this._getMegaConfig();
    this._megaStageCoordinator = new MegaStageCoordinator({
      tempRoot: megaCfg.tempDir || os.tmpdir(),
      batchId: batchId || this._batchId || `batch-${Date.now()}`,
      maxConcurrentFiles: megaCfg.maxConcurrentFiles,
      maxActiveMegaDownloads: megaCfg.maxActiveMegaDownloads,
      maxDiskBytes: megaCfg.maxDiskGb * 1024 * 1024 * 1024
    });
    this._ownsMegaStageCoordinator = true;
    return this._megaStageCoordinator;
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

  invalidateMegaProxyManager() {
    if (!this._ownsMegaProxyManager || !this._megaProxyManager) return Promise.resolve();
    const stale = this._megaProxyManager;
    this._megaProxyManager = null;
    this._ownsMegaProxyManager = false;
    this._megaProxyConfigKey = '';
    return this._closeProxyManagerSafe(stale);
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

  _planMegaTasks(tasks, batchId) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    const megaCfg = this._getMegaConfig();
    const megaTasks = tasks.filter(t => this._isMegaTask(t));
    if (megaTasks.length === 0) return;

    if (megaCfg.byseViaVoeChain === true) {
      for (const task of megaTasks) {
        if (task.hoster !== 'voe.sx' || task.megaMeta.sourceKind !== 'file') continue;
        const key = this._getCanonicalMegaKey(task);
        if (!key) continue;
        const existing = this._voeChainMap.get(key);
        if (existing) {
          if (existing.settled && existing.rejected) {
            this._voeChainMap.delete(key);
          } else {
            continue;
          }
        }
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        promise.catch(() => {});
        this._voeChainMap.set(key, { promise, resolve, reject, settled: false, rejected: false });
      }
    }

    const stagedByKey = new Map();
    for (const task of megaTasks) {
      if (this._shouldUseVoeNativeRemote(task) || this._shouldUseByseViaVoeChain(task)) continue;
      const key = this._getCanonicalMegaKey(task);
      if (!key) continue;
      let group = stagedByKey.get(key);
      if (!group) {
        group = { meta: task.megaMeta, hosters: new Set() };
        stagedByKey.set(key, group);
      }
      if (task.hoster) group.hosters.add(task.hoster);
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
      for (const [key, group] of stagedByKey.entries()) {
        coordinator.registerFilePlan(key, group.meta, [...group.hosters]);
      }
      if (typeof coordinator.kickPrefetch === 'function') {
        coordinator.kickPrefetch();
      }
    }
  }

  _resolveVoeChain(canonicalKey, payload) {
    const entry = this._voeChainMap.get(canonicalKey);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.rejected = false;
    entry.resolve(payload);
  }

  _rejectVoeChain(canonicalKey, err) {
    const entry = this._voeChainMap.get(canonicalKey);
    if (!entry || entry.settled) return;
    entry.settled = true;
    entry.rejected = true;
    entry.reject(err);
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
    if (this._voeRemotePoller) {
      try { this._voeRemotePoller.dispose(); } catch {}
      this._voeRemotePoller = null;
    }
    const tasks = [];
    if (this._ownsMegaProxyManager && this._megaProxyManager && !this._megaOptions.keepProxyWarm) {
      tasks.push(this.invalidateMegaProxyManager());
    }
    if (this._ownsMegaStageCoordinator && this._megaStageCoordinator) {
      const coord = this._megaStageCoordinator;
      tasks.push(
        Promise.resolve()
          .then(() => coord.cleanupBatch())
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

  async _cleanupMegaBatchResourcesBounded(timeoutMs = 2500) {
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
    await this.invalidateMegaProxyManager();
    this._vidmolySessionCache.clear();
    this._vidmolyLoginInFlight.clear();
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
    const proxySlots = Math.max(0, Math.round(Number(info && info.proxySlots) || 0));
    const proxyAuthWarning = Boolean(info && (info.proxyAuthWarning || info.authErrorDetected));
    const probing = Boolean(info && info.probing);
    return { total, loaded, pct, speedBps, activeProxies, directSlots, proxySlots, proxyAuthWarning, probing };
  }

  _formatMegaStageDetail(info) {
    const mode = this._resolveMegaStageMode(info);
    const { pct, speedBps, activeProxies, directSlots, probing } = this._extractMegaProgressMetrics(info);
    const speedLabel = this._formatMegaSpeed(speedBps);
    if (mode === 'preparing') return 'Mega-Download wird vorbereitet';
    if (mode === 'real-debrid') {
      return speedLabel ? `Mega Real-Debrid ${pct} % · ${speedLabel}` : `Mega Real-Debrid ${pct} %`;
    }
    if (mode === 'proxy-swarm') {
      if (activeProxies === 0 || probing) {
        return `Mega Proxy-Schwarm (prüfe Proxys…) ${pct} %`;
      }
      return speedLabel
        ? `Mega Proxy-Schwarm (${activeProxies} aktiv · ${speedLabel}) ${pct} %`
        : `Mega Proxy-Schwarm (${activeProxies} aktiv) ${pct} %`;
    }
    if (mode === 'hybrid') {
      if (activeProxies > 0) {
        const proxyWord = activeProxies === 1 ? 'Proxy' : 'Proxys';
        return speedLabel
          ? `Mega Hybrid (Direkt + ${activeProxies} ${proxyWord} · ${speedLabel}) ${pct} %`
          : `Mega Hybrid (Direkt + ${activeProxies} ${proxyWord}) ${pct} %`;
      }
      if (directSlots === 0 && speedBps <= 0) {
        return `Mega Proxy-Schwarm (prüfe Proxys…) ${pct} %`;
      }
      return speedLabel
        ? `Mega Hybrid (Direkt · ${speedLabel}) ${pct} %`
        : `Mega Hybrid (Direkt) ${pct} %`;
    }
    return speedLabel ? `Mega-Download ${pct} % · ${speedLabel}` : `Mega-Download ${pct} %`;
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
      const mode = this._resolveMegaStageMode(info);
      lastMode = mode;
      const activeCount = Math.max(0, Math.round(Number(info && info.activeProxies) || 0));
      if (activeCount > peakActiveProxies) peakActiveProxies = activeCount;
      const stats = (mode === 'proxy-swarm' || mode === 'hybrid' || (info && (info.authErrorDetected || info.proxyAuthWarning)))
        ? readProxyStats()
        : null;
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
      if ((mode === 'proxy-swarm' || mode === 'hybrid') && !loggedSwarmActivation) {
        loggedSwarmActivation = true;
        const verifiedCount = Math.max(activeCount, getVerifiedProxyCount(stats, activeCount));
        const reason = downloadMode === 'auto' ? ' (HTTP 509)' : '';
        this._emitDebugLog(`[MEGA-STAGE] Proxy-Schwarm aktiviert${reason}: file=${fileName} mode=${mode} activeProxies=${verifiedCount}`);
      }
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({
          ...(info && typeof info === 'object' ? info : {}),
          mode,
          proxyAuthWarning: authWarn
        });
      }
    };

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
        this._emitDebugLog(`[MEGA-STAGE] Fehler: file=${fileName} code=${err.code || 'ERR'} msg=${err.message || String(err)} ${errNotes.join(' ')}`);
      }
      throw err;
    }
  }

  async _acquireMegaStagedFile(task, coordinator, ctx) {
    const { uploadId, jobId, fileName, fileSize, maxAttempts, signal } = ctx;
    const canonicalKey = this._getCanonicalMegaKey(task);
    let lastEmit = 0;
    let lastStage = '';
    let lastAuthWarning = false;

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
      statusDetail: 'Mega-Download wird vorbereitet',
      megaStage: 'preparing',
      megaMode: 'preparing',
      activeProxies: 0,
      megaPct: 0,
      megaSpeedBytesPerSec: 0,
      megaSpeedBps: 0,
      directSlots: 0,
      proxySlots: 0,
      proxyAuthWarning: false,
      remoteJobMeta: null,
      attempt: 1,
      maxAttempts
    });

    const downloadFn = (destPath, dlCtx) => this._downloadMegaForStage(task.megaMeta, {
      destPath,
      filePath: destPath,
      canonicalKey,
      signal: dlCtx.signal,
      onProgress: dlCtx.onProgress,
      meta: dlCtx.meta || task.megaMeta,
      suggestedDirectConcurrency: dlCtx.suggestedDirectConcurrency
    });

    const onProgress = (info) => {
      const now = Date.now();
      const mode = this._resolveMegaStageMode(info);
      const metrics = this._extractMegaProgressMetrics(info);
      const authChanged = metrics.proxyAuthWarning !== lastAuthWarning;
      const modeChanged = mode !== lastStage;
      const isComplete = metrics.pct >= 100;
      if (!modeChanged && !authChanged && !isComplete && now - lastEmit < 250) return;
      lastEmit = now;
      lastStage = mode;
      lastAuthWarning = metrics.proxyAuthWarning;
      const detail = this._formatMegaStageDetail(info);
      const speedKbs = Math.round(metrics.speedBps / 1000);
      this._emitProgress(uploadId, fileName, task.hoster, {
        accountId: task.accountId,
        jobId,
        status: 'uploading',
        progress: 0,
        bytesUploaded: 0,
        bytesTotal: fileSize,
        speedKbs,
        elapsed: 0,
        remaining: 0,
        error: null,
        result: null,
        statusDetail: detail,
        megaStage: mode,
        megaMode: mode,
        activeProxies: metrics.activeProxies,
        megaPct: metrics.pct,
        megaSpeedBytesPerSec: metrics.speedBps,
        megaSpeedBps: metrics.speedBps,
        directSlots: metrics.directSlots,
        proxySlots: metrics.proxySlots,
        proxyAuthWarning: metrics.proxyAuthWarning,
        attempt: 1,
        maxAttempts
      });
    };

    try {
      return await coordinator.acquireStagedFile(canonicalKey, downloadFn, {
        signal,
        onProgress,
        meta: task.megaMeta
      });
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
                await this._sleep(150, signal);
              } catch {
                if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
              }
              if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
            }
            const fallback = this._getFallbackAccount('voe.sx', task.accountId, attemptedAccounts);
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

      this._swapIfAccountFailed(task, 'pre-job-swap', { jobId, fileName, stage: 'mega-byse-chain' });
      if (task.accountId && this._failedAccounts.has(`byse.sx:${task.accountId}`)) {
        return { outcome: 'failed', error: 'BYSE Konto nicht verfügbar' };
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
                await this._sleep(150, signal);
              } catch {
                if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
              }
              if (signal.aborted || this.stopAfterActive) return { outcome: 'aborted' };
            }
            const fallback = this._getFallbackAccount('byse.sx', task.accountId, attemptedAccounts);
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

module.exports = UploadManager;
