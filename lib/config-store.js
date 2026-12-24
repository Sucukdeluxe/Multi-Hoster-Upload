const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const secretStore = require('./secret-store');
const { normalizeLogMode } = require('./log-mode');
const {
  automationCompletionKey,
  isPathWithinAutomationFolder,
  mergeAutomationCompletions,
  normalizeAutomationCompletion,
  removeAutomationCompletions,
  mergeAutomationDismissals,
  removeAutomationDismissals
} = require('./automation-control');
const { DEFAULT_CLOUDDROP_BRIDGE_SETTINGS, normalizeCloudDropBridgeSettings } = require('./clouddrop-bridge');

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600, 3200];
const MEGA_DOWNLOAD_MODES = new Set(['auto', 'proxy-swarm', 'hybrid', 'direct-only']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampConfigFloat(val, fallback, min, max) {
  if (!hasExplicitValue(val)) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function isJsonAsciiWhitespace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0A || byte === 0x0D;
}

function isJsonValueEndByte(byte) {
  return byte === 0x7D
    || byte === 0x5D
    || byte === 0x22
    || (byte >= 0x30 && byte <= 0x39)
    || byte === 0x65
    || byte === 0x6C;
}

function hasExplicitValue(value) {
  return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
}

function clampConfigInt(val, fallback, min, max) {
  if (!hasExplicitValue(val)) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeMegaDownloadMode(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return MEGA_DOWNLOAD_MODES.has(trimmed) ? trimmed : null;
}

function sanitizeProxyUrlValue(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || secretStore.isEncrypted(trimmed)) return trimmed;
  return trimmed.replace(/^#+\s*/, '').trim();
}

function isBareProxyListUrl(line) {
  if (!/^https?:\/\//i.test(line)) return false;
  try {
    const parsed = new URL(line);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return (parsed.pathname && parsed.pathname !== '/') || Boolean(parsed.search);
  } catch {
    return false;
  }
}

function splitLegacySmartProxyConfig(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let customProxyUrlEnc = '';
  const remaining = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const hashUrlMatch = trimmed.match(/^#\s*(https?:\/\/\S+)$/i);
    if (hashUrlMatch) {
      const candidate = hashUrlMatch[1].trim();
      let validUrl = false;
      try {
        const parsed = new URL(candidate);
        validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {}
      if (validUrl) {
        if (!customProxyUrlEnc) {
          customProxyUrlEnc = candidate;
        } else {
          remaining.push(trimmed);
        }
        continue;
      }
    }
    if (!customProxyUrlEnc && isBareProxyListUrl(trimmed)) {
      customProxyUrlEnc = trimmed;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    remaining.push(trimmed);
  }
  return {
    customProxiesEnc: remaining.join('\n'),
    customProxyUrlEnc
  };
}

const HOSTER_SETTINGS_DEFAULTS = {
  retries: 3,
  maxSpeedKbs: 0,
  parallelCount: 2,
  restartBelowKbs: 0,
  timeIntervalSec: 0,
  maxSizeMb: 0,
  logToFile: true,
  rotateAccounts: false,
  sizeMemoEnabled: true
};

function normalizeHosterSettingsEntry(entry, options = {}) {
  const src = isPlainObject(entry) ? entry : {};
  const binarySpeeds = options.binarySpeeds === true;
  const toDecimalKbs = (value) => {
    const n = Number(value);
    return binarySpeeds && Number.isFinite(n) && n > 0 ? Math.round((n / 1024) * 1000) : value;
  };
  return {
    ...HOSTER_SETTINGS_DEFAULTS,
    ...src,
    retries: clampConfigInt(src.retries, HOSTER_SETTINGS_DEFAULTS.retries, 0, 500),
    maxSpeedKbs: clampConfigInt(toDecimalKbs(src.maxSpeedKbs), HOSTER_SETTINGS_DEFAULTS.maxSpeedKbs, 0, 100000000),
    parallelCount: clampConfigInt(src.parallelCount, HOSTER_SETTINGS_DEFAULTS.parallelCount, 1, 100),
    restartBelowKbs: clampConfigInt(toDecimalKbs(src.restartBelowKbs), HOSTER_SETTINGS_DEFAULTS.restartBelowKbs, 0, 100000000),
    timeIntervalSec: clampConfigInt(src.timeIntervalSec, HOSTER_SETTINGS_DEFAULTS.timeIntervalSec, 0, 86400),
    maxSizeMb: clampConfigFloat(src.maxSizeMb, HOSTER_SETTINGS_DEFAULTS.maxSizeMb, 0, 10485760),
    logToFile: src.logToFile !== false,
    rotateAccounts: src.rotateAccounts === true,
    sizeMemoEnabled: src.sizeMemoEnabled !== false
  };
}

function computeSecretDigest(config) {
  const hash = crypto.createHash('sha256');
  const hosters = isPlainObject(config?.hosters) ? config.hosters : {};
  const hosterPayload = {};
  for (const name of HOSTER_NAMES) {
    const list = Array.isArray(hosters[name]) ? hosters[name] : [];
    hosterPayload[name] = list.filter(isPlainObject).map(acc => [
      acc.id || '',
      acc.username || '',
      acc.password || '',
      acc.apiKey || '',
      acc.cookie || '',
      acc.token || ''
    ]);
  }
  const gs = isPlainObject(config?.globalSettings) ? config.globalSettings : {};
  const mega = isPlainObject(gs.mega) ? gs.mega : {};
  const bridge = isPlainObject(mega.cloudDropBridge) ? mega.cloudDropBridge : {};
  const cloudLog = isPlainObject(gs.cloudLogSync) ? gs.cloudLogSync : {};
  hash.update(JSON.stringify({
    hosters: hosterPayload,
    webhookUrl: typeof gs.webhookUrl === 'string' ? gs.webhookUrl : '',
    cloudLogApiKey: typeof cloudLog.apiKey === 'string' ? cloudLog.apiKey : '',
    realDebridApiKey: typeof mega.realDebridApiKey === 'string' ? mega.realDebridApiKey : '',
    customProxiesEnc: typeof mega.customProxiesEnc === 'string' ? mega.customProxiesEnc : '',
    customProxyUrlEnc: typeof mega.customProxyUrlEnc === 'string' ? mega.customProxyUrlEnc : '',
    smartProxyConfig: typeof mega.smartProxyConfig === 'string' ? mega.smartProxyConfig : '',
    bridgeToken: typeof bridge.token === 'string' ? bridge.token : ''
  }));
  return hash.digest('hex');
}

function parsePendingQueuePayload(parsed) {
  if (parsed === null) return null;
  if (!isPlainObject(parsed)) return undefined;
  if (parsed.version === 1 && Object.prototype.hasOwnProperty.call(parsed, 'pendingQueue')) {
    return parsed.pendingQueue === null || isPlainObject(parsed.pendingQueue) ? parsed.pendingQueue : null;
  }
  return parsed;
}

// Template for each hoster type (used as defaults for new accounts)
const HOSTER_ACCOUNT_TEMPLATES = {
  'doodstream.com': { enabled: true, authType: 'login', username: '', password: '' },
  'doodstream.com:api': { enabled: true, authType: 'api', apiKey: '' },
  'voe.sx': { enabled: true, authType: 'login', username: '', password: '' },
  'voe.sx:api': { enabled: true, authType: 'api', apiKey: '' },
  'vidmoly.me': { enabled: true, authType: 'login', username: '', password: '' },
  'byse.sx': { enabled: true, authType: 'api', apiKey: '' },
  'clouddrop.cc': { enabled: true, authType: 'api', apiKey: '' }
};

// All known hoster names (used for iteration)
const HOSTER_NAMES = ['doodstream.com', 'voe.sx', 'vidmoly.me', 'byse.sx', 'clouddrop.cc'];

// Dropdown options for "Add Account" modal: value -> label
const HOSTER_ADD_OPTIONS = [
  { value: 'doodstream.com', label: 'Doodstream (Web Login)', hoster: 'doodstream.com', authType: 'login' },
  { value: 'doodstream.com:api', label: 'Doodstream (API)', hoster: 'doodstream.com', authType: 'api' },
  { value: 'voe.sx', label: 'Voe (Web Login)', hoster: 'voe.sx', authType: 'login' },
  { value: 'voe.sx:api', label: 'Voe (API)', hoster: 'voe.sx', authType: 'api' },
  { value: 'vidmoly.me', label: 'Vidmoly (Web Login)', hoster: 'vidmoly.me', authType: 'login' },
  { value: 'byse.sx', label: 'Byse (API)', hoster: 'byse.sx', authType: 'api' },
  { value: 'clouddrop.cc', label: 'Clouddrop (API)', hoster: 'clouddrop.cc', authType: 'api' }
];

const DEFAULTS = {
  hosters: {
    'doodstream.com': [],
    'voe.sx': [],
    'vidmoly.me': [],
    'byse.sx': [],
    'clouddrop.cc': []
  },
  hosterSettings: {
    'doodstream.com': { ...HOSTER_SETTINGS_DEFAULTS },
    'voe.sx': { ...HOSTER_SETTINGS_DEFAULTS },
    'vidmoly.me': { ...HOSTER_SETTINGS_DEFAULTS },
    'byse.sx': { ...HOSTER_SETTINGS_DEFAULTS },
    'clouddrop.cc': { ...HOSTER_SETTINGS_DEFAULTS }
  },
  globalSettings: {
    language: 'en',
    autoHealthCheckEnabled: true,
    alwaysOnTop: false,
    shutdownAfterFinish: 'nothing', // nothing | sleep | shutdown | restart
    logFilePath: '',
    cloudLogSync: { enabled: false, apiKey: '', accountId: '', ip: '', folderId: '' },
    sessionLog: false,                  // legacy boolean (kept for back-compat reads); normalized into logMode on load
    logVerbose: false,                  // when true, [DEBUG] level entries are written to debug.log
    webhookUrl: '',                     // POST target on batch-done (Discord or generic JSON)
    webhookMention: '',                 // optional Discord ping target: user-id, role:id, @here, @everyone
    autoRetryRounds: 0,                 // 0 = off; 1-5 automatic retry rounds for transient failures after batch end
    autoRetryDelayMin: 5,               // base delay in minutes between auto-retry rounds (linear backoff: round N waits N*delay)
    historyRetention: 'all',            // 'all' | '7d' | '14d' | '30d' | '90d' | '1000' | '100' — storage cap for upload history
    // NOTE: logMode is intentionally NOT in DEFAULTS. If it were, the deep-merge
    // would seed logMode='single' for every load, which would beat (and silently
    // erase) the legacy sessionLog:true → "daily" migration. normalizeLogMode in
    // load() sets logMode after the merge, looking at the saved-only data.
    resumeQueueOnLaunch: true,
    autoStartRestoredQueue: false,
    parallelUploadCount: 0,
    maxActiveLocalFiles: 0,
    scaleParallelUploads: false,
    lastBrowseDirectory: '',
    removeFromQueueOnDone: false,
    deleteSourceAfterSuccessfulUpload: false,
    showDropTarget: false,
    globalMaxSpeedKbs: 0, // 0 = unlimited global speed
    speedUnits: 'decimal',
    pendingQueue: null,
    uploadRecovery: null,
    scramble: {
      active: false,
      prefix: '',
      suffix: '',
      chars: 'both', // 'letters' | 'numbers' | 'both'
      length: 0       // 0 = same as original basename length
    },
    folderMonitor: {
      enabled: false,
      folderPath: '',
      recursive: false,
      includeExisting: false,
      filterMode: 'include',  // 'include' | 'exclude'
      extensions: '',          // comma-separated: 'mp4,mkv,avi'
      skipDuplicates: true,
      delaySec: 3,
      autoStart: true,
      hosters: [],             // pre-selected hosters, empty = ask via modal
      queueLimitJobs: 15000,
      reconcileIntervalMinutes: 5,
      paused: false,
      pausedAt: null
    },
    mega: {
      maxConcurrentFiles: 12,
      maxDiskGb: 80,
      maxActiveMegaDownloads: 2,
      directConcurrency: 8,
      proxyConcurrency: 32,
      directChunkSizeMb: 16,
      preferVoeNative: false,
      byseViaVoeChain: false,
      realDebridApiKey: '',
      smartProxyEnabled: true,
      smartProxyConfig: '',
      downloadMode: 'auto',
      customProxiesEnc: '',
      customProxyUrlEnc: '',
      proxyUrlRefreshMinutes: 15,
      usePublicProxyFallback: true,
      proxyMaxParallelSlots: 32,
      proxyAutoImportMdd: false,
      recheck509Minutes: 60,
      tempDir: '',
      stageDir: '',
      cloudDropBridge: { ...DEFAULT_CLOUDDROP_BRIDGE_SETTINGS, hosters: [] }
    },
  },
  history: [],
  rotationCursors: {}
};

const HISTORY_RETENTION_OPTIONS = [
  { value: 'all', label: 'Alles behalten' },
  { value: '7d', label: 'Letzte 7 Tage' },
  { value: '14d', label: 'Letzte 14 Tage' },
  { value: '30d', label: 'Letzte 30 Tage' },
  { value: '90d', label: 'Letzte 90 Tage' },
  { value: '1000', label: 'Letzte 1000 Uploads' },
  { value: '100', label: 'Letzte 100 Uploads' }
];

function batchTimestampMs(batch) {
  const raw = isPlainObject(batch) ? batch.timestamp : null;
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const ms = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Date.parse(raw) : NaN);
  return Number.isFinite(ms) ? ms : null;
}

function batchRowCount(batch) {
  if (!isPlainObject(batch) || !Array.isArray(batch.files)) return 0;
  let n = 0;
  for (const file of batch.files) {
    if (isPlainObject(file) && Array.isArray(file.results)) {
      n += file.results.length;
    }
  }
  return n;
}

function countHistoryRows(history) {
  if (!Array.isArray(history)) return 0;
  let n = 0;
  for (const batch of history) n += batchRowCount(batch);
  return n;
}

function applyHistoryRetention(history, retention, nowMs) {
  if (!Array.isArray(history) || history.length === 0) return history;
  const policy = String(retention || 'all');
  if (policy === 'all') return history;

  if (/^\d+d$/.test(policy)) {
    const days = parseInt(policy, 10);
    if (!Number.isFinite(days) || days <= 0) return history;
    const cutoff = nowMs - days * 86400000;
    return history.filter(b => {
      const ts = batchTimestampMs(b);
      return ts === null || ts >= cutoff;
    });
  }

  const maxRows = parseInt(policy, 10);
  if (!Number.isFinite(maxRows) || maxRows <= 0) return history;
  const keptReversed = [];
  let acc = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    keptReversed.push(history[i]);
    acc += batchRowCount(history[i]);
    if (acc >= maxRows) break;
  }
  return keptReversed.reverse();
}

class ConfigStore {
  constructor(app) {
    const useUserDataDir = app && (
      app.isPackaged ||
      (app.commandLine && typeof app.commandLine.hasSwitch === 'function' && app.commandLine.hasSwitch('user-data-dir'))
    );
    const dir = useUserDataDir
      ? app.getPath('userData')
      : path.join(__dirname, '..');
    this.filePath = path.join(dir, 'electron-config.json');
    this.historyPath = path.join(dir, 'electron-history.json');
    this.pendingQueuePath = path.join(dir, 'pending-queue.json');
    this.automationCompletionPath = path.join(dir, 'automation-completions.json');
    this.automationDismissalPath = path.join(dir, 'automation-dismissals.json');
    this._automationDismissalWriteQueue = Promise.resolve();
    this._automationDismissalCache = null;
    this._writeQueue = Promise.resolve();
    this._pendingQueueWriteQueue = Promise.resolve();
    this._lastQueuedPendingQueueWrite = null;
    this._pendingQueueCache = undefined;
    this._pendingQueuePersisted = false;
    this._historyWriteQueue = Promise.resolve();
    this._automationCompletionWriteQueue = Promise.resolve();
    this._automationCompletionCache = null;
    this._automationCompletionPruneInFlight = null;
    this._pendingWriteOperations = new Set();
    this._writesQuiesced = false;
    this._historyMigrated = false;
    this._historyFileVerified = false;
    this._historyVerifiedKey = '';
    this._historyCache = null;
    this._historyCacheKey = '';
    this._historyGeneration = 0;
    this._historyReadInFlight = null;
    this._loadedFromFallbackOrEmpty = false;
    this._secretRevision = 0;
    this._lastSecretDigest = null;
    this._tmpSeq = 0;
    this._cache = null;
    this._cacheKey = '';
    this._lastConfigCheck = 0;
    this._refreshTask = null;
    this._reEncryptScheduled = false;
    this._perfLog = null;
    this._wqDepth = 0;
    this._pendingRotationCursors = null;
    this._rotationCursorsTimer = null;
    this._rotationCursorsSeq = 0;
    this._rotationCursorsDurableSeq = 0;

    if (!fs.existsSync(this.filePath) && app && app.isPackaged) {
      this._migrateFromOldPath(app);
    }
    if (app && app.isPackaged) {
      this._migrateHistory();
    }
  }

  _nextTmpPath(basePath) {
    this._tmpSeq = (this._tmpSeq + 1) % 1000000;
    return `${basePath}.${process.pid}.${Date.now()}.${this._tmpSeq}.tmp`;
  }

  _updateSecretRevision(config) {
    const digest = computeSecretDigest(config);
    if (this._lastSecretDigest === null || digest !== this._lastSecretDigest) {
      this._lastSecretDigest = digest;
      this._secretRevision += 1;
    }
  }

  getSecretRevision() {
    return this._secretRevision;
  }

  _ensureCache() {
    if (!this._cache) this.load();
    this._scheduleConfigRefresh();
    return this._cache;
  }

  getHosters() {
    return this._clone(this._ensureCache().hosters || {});
  }

  getUploadAccountSnapshot() {
    const { hosters, hosterSettings } = this._ensureCache();
    return this._clone({ hosters: hosters || {}, hosterSettings: hosterSettings || {} });
  }

  getCloudDropBridgeSettings() {
    const raw = this._ensureCache().globalSettings?.mega?.cloudDropBridge;
    return raw && typeof raw === 'object' ? this._clone(raw) : null;
  }

  getCloudDropBridgeSnapshot() {
    const cache = this._ensureCache();
    const rawBridge = cache.globalSettings?.mega?.cloudDropBridge;
    return {
      hosters: this._clone(cache.hosters || {}),
      cloudDropBridge: rawBridge && typeof rawBridge === 'object' ? this._clone(rawBridge) : null
    };
  }

  getGlobalSettingsSnapshot(options = {}) {
    const cache = this._ensureCache();
    const gs = this._clone(cache.globalSettings || {});
    if (options.includePendingQueue === true && this._pendingQueueCache !== undefined) {
      gs.pendingQueue = this._clone(this._pendingQueueCache);
    }
    return gs;
  }

  _loadCoreSnapshot() {
    const cache = this._ensureCache();
    const cloned = this._clone(cache);
    if (!this._pendingQueuePersisted && this._pendingQueueCache !== undefined) {
      cloned.globalSettings.pendingQueue = this._clone(this._pendingQueueCache);
    }
    return cloned;
  }

  _readPendingQueueFileSync() {
    try {
      const raw = fs.readFileSync(this.pendingQueuePath, 'utf-8');
      if (!raw || !raw.trim()) return { exists: true, value: null };
      const value = parsePendingQueuePayload(JSON.parse(raw));
      if (value === undefined) return { exists: false, value: undefined };
      return { exists: true, value };
    } catch {
      return { exists: false, value: undefined };
    }
  }

  async _readPendingQueueFile() {
    try {
      const raw = await fs.promises.readFile(this.pendingQueuePath, 'utf-8');
      if (!raw || !raw.trim()) return { exists: true, value: null };
      const value = parsePendingQueuePayload(JSON.parse(raw));
      if (value === undefined) return { exists: false, value: undefined };
      return { exists: true, value };
    } catch {
      return { exists: false, value: undefined };
    }
  }

  async _writePendingQueueFile(pendingQueue, encoded = null) {
    const target = this.pendingQueuePath;
    const temporary = this._nextTmpPath(target);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const handle = await fs.promises.open(temporary, 'w');
    let writeError = null;
    try {
      const payload = encoded === null
        ? JSON.stringify({ version: 1, pendingQueue: pendingQueue ?? null })
        : '{"version":1,"pendingQueue":' + encoded + '}';
      await handle.writeFile(payload, 'utf-8');
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try { await handle.close(); } catch {}
    if (writeError) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw writeError;
    }
    try {
      await this._renameWithRetry(temporary, target);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  _enqueuePendingQueueWrite(fn, options = {}) {
    if (this._writesQuiesced && !options.allowDuringQuiesce) return Promise.reject(this._quiescedWriteError());
    const previous = this._lastQueuedPendingQueueWrite;
    if (options.coalesceKey && previous?.key === options.coalesceKey && !previous.started) {
      previous.fn = fn;
      return previous.operation;
    }
    const queued = { key: options.coalesceKey, fn, started: false, operation: null };
    this._lastQueuedPendingQueueWrite = queued;
    const execute = async () => {
      queued.started = true;
      if (this._lastQueuedPendingQueueWrite === queued) this._lastQueuedPendingQueueWrite = null;
      return queued.fn();
    };
    const operation = this._pendingQueueWriteQueue.then(execute, execute);
    queued.operation = operation;
    this._pendingWriteOperations.add(operation);
    this._pendingQueueWriteQueue = operation.then(() => undefined, () => undefined);
    operation.then(
      () => this._pendingWriteOperations.delete(operation),
      () => this._pendingWriteOperations.delete(operation)
    );
    return operation;
  }

  _readHistoryFileSync() {
    try {
      const raw = fs.readFileSync(this.historyPath, 'utf-8');
      if (!raw || raw.trim().length < 2) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.history)) return parsed.history;
      return [];
    } catch {
      return null;
    }
  }

  _invalidateHistoryCache() {
    this._historyCache = null;
    this._historyCacheKey = '';
    this._historyGeneration += 1;
  }

  async _readHistoryFile() {
    let stat = null;
    try {
      stat = await fs.promises.stat(this.historyPath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        this._historyFileVerified = true;
        this._historyVerifiedKey = '';
        this._historyCache = [];
        this._historyCacheKey = 'ENOENT';
        return [];
      }
      this._historyFileVerified = false;
      this._historyVerifiedKey = '';
      this._invalidateHistoryCache();
      throw error;
    }
    const statKey = `${stat.mtimeMs}:${stat.size}`;
    if (this._historyCache !== null && this._historyCacheKey === statKey) {
      return this._historyCache.slice();
    }
    const generation = this._historyGeneration;
    let raw;
    let statAfter = stat;
    try {
      raw = await fs.promises.readFile(this.historyPath, 'utf-8');
      statAfter = await fs.promises.stat(this.historyPath).catch(() => stat);
    } catch (error) {
      if (error.code === 'ENOENT') {
        this._historyFileVerified = true;
        this._historyVerifiedKey = '';
        if (generation === this._historyGeneration) {
          this._historyCache = [];
          this._historyCacheKey = 'ENOENT';
        }
        return [];
      }
      this._historyFileVerified = false;
      this._historyVerifiedKey = '';
      this._invalidateHistoryCache();
      throw error;
    }
    const effectiveKey = statAfter ? `${statAfter.mtimeMs}:${statAfter.size}` : statKey;
    if (!raw || !raw.trim()) {
      if (generation === this._historyGeneration) {
        this._historyFileVerified = true;
        this._historyVerifiedKey = effectiveKey;
        this._historyCache = [];
        this._historyCacheKey = effectiveKey;
      }
      return [];
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {}
    if (Array.isArray(parsed)) {
      if (generation === this._historyGeneration) {
        this._historyFileVerified = true;
        this._historyVerifiedKey = effectiveKey;
        this._historyCache = parsed;
        this._historyCacheKey = effectiveKey;
      }
      return parsed.slice();
    }
    if (parsed && Array.isArray(parsed.history)) {
      if (generation === this._historyGeneration) {
        this._historyFileVerified = false;
        this._historyVerifiedKey = '';
        this._historyCache = parsed.history;
        this._historyCacheKey = effectiveKey;
      }
      return parsed.history.slice();
    }
    this._historyFileVerified = false;
    this._historyVerifiedKey = '';
    this._invalidateHistoryCache();
    const error = new Error('Die Verlaufsdatei ist beschädigt und wurde nicht verändert');
    error.code = 'HISTORY_CORRUPT';
    throw error;
  }

  _renameSyncWithRetry(from, to) {
    const delays = this._renameRetryDelays || [50, 100, 200, 400];
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (error) {
        if (!TRANSIENT_RENAME_ERROR_CODES.has(error && error.code) || attempt >= delays.length) throw error;
        try {
          Atomics.wait(waitBuf, 0, 0, delays[attempt]);
        } catch {}
      }
    }
  }

  _writeHistoryFileDurable(arr) {
    const tmp = this._nextTmpPath(this.historyPath);
    const fd = fs.openSync(tmp, 'w');
    let writeError = null;
    try {
      fs.writeSync(fd, JSON.stringify(arr));
      fs.fsyncSync(fd);
    } catch (error) {
      writeError = error;
    }
    try { fs.closeSync(fd); } catch {}
    if (writeError) {
      try { fs.unlinkSync(tmp); } catch {}
      throw writeError;
    }
    try {
      this._renameSyncWithRetry(tmp, this.historyPath);
      this._invalidateHistoryCache();
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  async _writeHistoryPayloadAtomic(payload, nextEntries = null) {
    const tmp = this._nextTmpPath(this.historyPath);
    const handle = await fs.promises.open(tmp, 'w');
    let writeError = null;
    try {
      await handle.writeFile(payload);
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try { await handle.close(); } catch {}
    if (writeError) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw writeError;
    }
    try {
      await this._renameWithRetry(tmp, this.historyPath);
    } catch (error) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw error;
    }
    this._historyGeneration += 1;
    try {
      const st = await fs.promises.stat(this.historyPath);
      const nextKey = `${st.mtimeMs}:${st.size}`;
      this._historyFileVerified = true;
      this._historyVerifiedKey = nextKey;
      if (Array.isArray(nextEntries)) {
        this._historyCache = nextEntries.slice();
        this._historyCacheKey = nextKey;
      } else {
        this._historyCache = null;
        this._historyCacheKey = '';
      }
    } catch {
      this._historyFileVerified = false;
      this._historyVerifiedKey = '';
      this._historyCache = null;
      this._historyCacheKey = '';
    }
  }

  async _writeHistoryFileAtomic(arr) {
    return this._writeHistoryPayloadAtomic(Buffer.from(JSON.stringify(arr), 'utf8'), arr);
  }

  async _appendHistoryRawSplice(entry) {
    if (!this._historyFileVerified) return false;
    let sourceStat;
    try {
      sourceStat = await fs.promises.stat(this.historyPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const serializedEntry = JSON.stringify(entry);
        const entryJson = serializedEntry === undefined ? 'null' : serializedEntry;
        await this._writeHistoryPayloadAtomic(Buffer.from(`[${entryJson}]`, 'utf8'), [JSON.parse(entryJson)]);
        return true;
      }
      throw error;
    }
    const sourceKey = `${sourceStat.mtimeMs}:${sourceStat.size}`;
    if (!this._historyVerifiedKey || sourceKey !== this._historyVerifiedKey) {
      this._historyFileVerified = false;
      this._historyVerifiedKey = '';
      this._invalidateHistoryCache();
      return false;
    }
    const serializedEntry = JSON.stringify(entry);
    const entryJson = serializedEntry === undefined ? 'null' : serializedEntry;
    const tmp = this._nextTmpPath(this.historyPath);
    try {
      await fs.promises.copyFile(this.historyPath, tmp);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        await this._writeHistoryPayloadAtomic(Buffer.from(`[${entryJson}]`, 'utf8'), [JSON.parse(entryJson)]);
        return true;
      }
      throw error;
    }

    let handle = null;
    let cleanupTmp = true;
    try {
      handle = await fs.promises.open(tmp, 'r+');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 2) {
        return false;
      }

      const headLen = Math.min(64, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead: headRead } = await handle.read(headBuf, 0, headLen, 0);
      if (headRead >= 3 && headBuf[0] === 0xEF && headBuf[1] === 0xBB && headBuf[2] === 0xBF) {
        return false;
      }
      let headIdx = 0;
      while (headIdx < headRead && isJsonAsciiWhitespace(headBuf[headIdx])) headIdx++;
      if (headIdx >= headRead || headBuf[headIdx] !== 0x5B) {
        return false;
      }
      const openBracketOffset = headIdx;

      const tailLen = Math.min(64, stat.size);
      const tailStart = stat.size - tailLen;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead: tailRead } = await handle.read(tailBuf, 0, tailLen, tailStart);
      let tailIdx = tailRead - 1;
      while (tailIdx >= 0 && isJsonAsciiWhitespace(tailBuf[tailIdx])) tailIdx--;
      if (tailIdx < 0 || tailBuf[tailIdx] !== 0x5D) {
        return false;
      }
      const closeBracketOffset = tailStart + tailIdx;
      if (closeBracketOffset <= openBracketOffset) {
        return false;
      }

      let prevIdx = tailIdx - 1;
      while (prevIdx >= 0 && isJsonAsciiWhitespace(tailBuf[prevIdx])) prevIdx--;
      if (prevIdx < 0) {
        return false;
      }
      let isEmptyArray = false;
      if (tailStart + prevIdx === openBracketOffset) {
        isEmptyArray = true;
      } else if (!isJsonValueEndByte(tailBuf[prevIdx])) {
        return false;
      }

      const suffixBuf = Buffer.from((isEmptyArray ? '' : ',') + entryJson + ']', 'utf8');
      let written = 0;
      while (written < suffixBuf.length) {
        const { bytesWritten } = await handle.write(suffixBuf, written, suffixBuf.length - written, closeBracketOffset + written);
        if (bytesWritten <= 0) throw new Error('Kurzer Schreibvorgang bei der Verlaufsdatei');
        written += bytesWritten;
      }
      const finalSize = closeBracketOffset + suffixBuf.length;
      if (finalSize < stat.size) {
        await handle.truncate(finalSize);
      }
      await handle.sync();
      await handle.close();
      handle = null;

      await this._renameWithRetry(tmp, this.historyPath);
      cleanupTmp = false;
      this._historyGeneration += 1;
      try {
        const nextStat = await fs.promises.stat(this.historyPath);
        const nextKey = `${nextStat.mtimeMs}:${nextStat.size}`;
        this._historyFileVerified = true;
        this._historyVerifiedKey = nextKey;
        if (this._historyCache !== null && this._historyCacheKey === sourceKey) {
          this._historyCache = [...this._historyCache, JSON.parse(entryJson)];
          this._historyCacheKey = nextKey;
        } else {
          this._historyCache = null;
          this._historyCacheKey = '';
        }
      } catch {
        this._historyFileVerified = false;
        this._historyVerifiedKey = '';
        this._historyCache = null;
        this._historyCacheKey = '';
      }
      return true;
    } finally {
      if (handle) {
        try { await handle.close(); } catch {}
      }
      if (cleanupTmp) {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    }
  }

  async _renameWithRetry(from, to) {
    const delays = this._renameRetryDelays || RENAME_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.promises.rename(from, to);
        return;
      } catch (error) {
        if (!TRANSIENT_RENAME_ERROR_CODES.has(error && error.code) || attempt >= delays.length) throw error;
        await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      }
    }
  }

  _quiescedWriteError() {
    const error = new Error('Die Anwendung wird gerade beendet');
    error.code = 'CONFIG_WRITES_QUIESCED';
    return error;
  }

  setWritesQuiesced(quiesced) {
    this._writesQuiesced = !!quiesced;
  }

  _enqueueHistoryWrite(fn, options = {}) {
    if (this._writesQuiesced && !options.allowDuringQuiesce) return Promise.reject(this._quiescedWriteError());
    const operation = this._historyWriteQueue.then(fn, fn);
    this._pendingWriteOperations.add(operation);
    this._historyWriteQueue = operation.then(() => undefined, () => undefined);
    operation.then(
      () => this._pendingWriteOperations.delete(operation),
      () => this._pendingWriteOperations.delete(operation)
    );
    return operation;
  }

  _hasValidHistoryArrayFileSync() {
    let fd = null;
    try {
      fd = fs.openSync(this.historyPath, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return false;
      if (stat.size === 0) return true;
      const headLen = Math.min(64, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
      let headIdx = 0;
      if (headRead >= 3 && headBuf[0] === 0xEF && headBuf[1] === 0xBB && headBuf[2] === 0xBF) {
        headIdx = 3;
      }
      while (headIdx < headRead && isJsonAsciiWhitespace(headBuf[headIdx])) headIdx++;
      if (headIdx >= headRead) return stat.size <= 64;
      if (headBuf[headIdx] === 0x7B) {
        fs.closeSync(fd);
        fd = null;
        return Array.isArray(this._readHistoryFileSync());
      }
      if (headBuf[headIdx] !== 0x5B) return false;
      const openBracketOffset = headIdx;

      const tailLen = Math.min(64, stat.size);
      const tailStart = stat.size - tailLen;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
      let tailIdx = tailRead - 1;
      while (tailIdx >= 0 && isJsonAsciiWhitespace(tailBuf[tailIdx])) tailIdx--;
      if (tailIdx < 0 || tailBuf[tailIdx] !== 0x5D) return false;
      const closeBracketOffset = tailStart + tailIdx;
      if (closeBracketOffset <= openBracketOffset) return false;

      let prevIdx = tailIdx - 1;
      while (prevIdx >= 0 && isJsonAsciiWhitespace(tailBuf[prevIdx])) prevIdx--;
      if (prevIdx >= 0 && tailStart + prevIdx !== openBracketOffset && !isJsonValueEndByte(tailBuf[prevIdx])) {
        return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  _migrateHistory() {
    try {
      if (fs.existsSync(this.historyPath)) {
        this._historyMigrated = true;
        this._historyFileVerified = false;
        this._historyVerifiedKey = '';
        return;
      }
      let cfg = null;
      try { cfg = this._readAndParse(this.filePath); } catch {}
      const hist = (cfg && Array.isArray(cfg.history)) ? cfg.history : [];
      this._writeHistoryFileDurable(hist);
      const check = this._readHistoryFileSync();
      if (Array.isArray(check) && check.length === hist.length) {
        if (hist.length > 0) {
          try { fs.copyFileSync(this.filePath, this.filePath + '.pre-history-split.bak'); } catch {}
        }
        this._historyMigrated = true;
        this._historyFileVerified = true;
        try {
          const st = fs.statSync(this.historyPath);
          this._historyVerifiedKey = `${st.mtimeMs}:${st.size}`;
        } catch {
          this._historyVerifiedKey = '';
        }
      } else {
        this._historyMigrated = fs.existsSync(this.historyPath);
        this._historyFileVerified = false;
        this._historyVerifiedKey = '';
      }
    } catch {
      this._historyMigrated = fs.existsSync(this.historyPath);
      this._historyFileVerified = false;
      this._historyVerifiedKey = '';
    }
  }

  _migrateFromOldPath(app) {
    try {
      const appDataDir = path.dirname(app.getPath('userData'));
      // Check alternate folder names that may have been used
      const candidates = ['multi-hoster-uploader', 'Multi-Hoster-Upload'];
      for (const name of candidates) {
        const oldPath = path.join(appDataDir, name, 'electron-config.json');
        if (oldPath !== this.filePath && fs.existsSync(oldPath)) {
          fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
          fs.copyFileSync(oldPath, this.filePath);
          return;
        }
      }
      // Also check next to the executable (portable mode previous location)
      const exeDir = path.dirname(app.getPath('exe'));
      const portablePath = path.join(exeDir, 'electron-config.json');
      if (portablePath !== this.filePath && fs.existsSync(portablePath)) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.copyFileSync(portablePath, this.filePath);
      }
    } catch {}
  }

  _readAndParse(filePath) {
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw || raw.trim().length < 2) return null;
    return JSON.parse(raw);
  }

  _clone(obj) {
    try { return structuredClone(obj); }
    catch { return JSON.parse(JSON.stringify(obj)); }
  }

  setPerfLog(fn) { this._perfLog = typeof fn === 'function' ? fn : null; }

  _pqLen(globalSettings) {
    const pq = globalSettings && globalSettings.pendingQueue;
    return pq && Array.isArray(pq.queueJobs) ? pq.queueJobs.length : 0;
  }

  _callerTag() {
    const lines = (new Error().stack || '').split('\n');
    const out = [];
    for (let i = 2; i < lines.length && out.length < 3; i++) {
      const line = lines[i].trim();
      if (/config-store\.js/.test(line)) continue;
      const m = line.match(/at (?:async )?([^ (]+)/);
      if (m) out.push(m[1].split('.').pop());
    }
    return out.join('<') || '?';
  }

  getGlobalSetting(key) {
    if (key === 'pendingQueue') {
      if (this._pendingQueueCache === undefined) {
        const pqFile = this._readPendingQueueFileSync();
        if (pqFile.exists) {
          this._pendingQueueCache = pqFile.value;
          this._pendingQueuePersisted = true;
        }
      }
      if (this._pendingQueueCache !== undefined) {
        return this._clone(this._pendingQueueCache);
      }
    }
    if (!this._cache) this.load();
    this._scheduleConfigRefresh();
    return this._clone(this._cache.globalSettings?.[key]);
  }

  load() {
    if (!this._perfLog) return this._loadImpl();
    const hadCache = !!this._cache;
    const t0 = performance.now();
    const r = this._loadImpl();
    const dt = performance.now() - t0;
    if (dt >= 20) {
      const q = this._pqLen(r && r.globalSettings);
      const h = (r && r.history || []).length;
      this._perfLog(`config-load wall=${dt.toFixed(0)}ms cache=${hadCache ? 'hit' : 'miss'} hist=${h} queue=${q} via=${this._callerTag()}`);
    }
    return r;
  }

  _normalizeConfig(data) {
    return this._normalizeConfigWithMeta(data).config;
  }

  _normalizeConfigWithMeta(data) {
    const source = isPlainObject(data) ? data : {};
    const rawHosters = isPlainObject(source.hosters) ? source.hosters : {};
    const hosters = {};
    for (const name of HOSTER_NAMES) {
      const rawEntry = rawHosters[name];
      let savedList = [];
      let wasSingleObject = false;
      if (Array.isArray(rawEntry)) {
        savedList = rawEntry.filter(isPlainObject);
      } else if (isPlainObject(rawEntry)) {
        savedList = [rawEntry];
        wasSingleObject = true;
      }
      hosters[name] = savedList.map((rawAcc, i) => {
        const acc = { ...rawAcc };
        if (!acc.authType) {
          if (name === 'byse.sx' || name === 'clouddrop.cc') acc.authType = 'api';
          else if (name === 'vidmoly.me') acc.authType = 'login';
          else if (acc.username && acc.password) acc.authType = 'login';
          else if (acc.apiKey) acc.authType = 'api';
          else acc.authType = 'login';
        }
        return {
          ...acc,
          id: acc.id || (wasSingleObject ? `${name}-migrated-${Date.now()}` : `${name}-${Date.now()}-${i}`)
        };
      });
    }

    const savedGlobal = isPlainObject(source.globalSettings) ? source.globalSettings : {};
    const binarySpeeds = savedGlobal.speedUnits !== 'decimal';
    const toDecimalKbs = (value) => {
      const n = Number(value);
      return binarySpeeds && Number.isFinite(n) && n > 0 ? Math.round((n / 1024) * 1000) : value;
    };
    const rawHosterSettings = isPlainObject(source.hosterSettings) ? source.hosterSettings : {};
    const hosterSettings = {};
    for (const name of Object.keys(DEFAULTS.hosterSettings)) {
      hosterSettings[name] = normalizeHosterSettingsEntry(rawHosterSettings[name], { binarySpeeds });
    }
    const globalSettings = {
      ...DEFAULTS.globalSettings,
      ...savedGlobal
    };
    globalSettings.globalMaxSpeedKbs = clampConfigInt(toDecimalKbs(globalSettings.globalMaxSpeedKbs), 0, 0, 100000000);
    globalSettings.speedUnits = 'decimal';
    delete globalSettings.allowPlaintextCredentialStorage;
    for (const key of Object.keys(DEFAULTS.globalSettings)) {
      const def = DEFAULTS.globalSettings[key];
      if (isPlainObject(def)) {
        const savedNested = isPlainObject(savedGlobal[key]) ? savedGlobal[key] : {};
        globalSettings[key] = { ...def, ...savedNested };
      }
    }
    const savedMega = savedGlobal.mega && typeof savedGlobal.mega === 'object' && !Array.isArray(savedGlobal.mega)
      ? savedGlobal.mega
      : {};
    globalSettings.mega.cloudDropBridge = normalizeCloudDropBridgeSettings(
      savedMega.cloudDropBridge,
      DEFAULTS.globalSettings.mega.cloudDropBridge
    );
    globalSettings.mega.maxActiveMegaDownloads = clampConfigInt(
      savedMega.maxActiveMegaDownloads,
      DEFAULTS.globalSettings.mega.maxActiveMegaDownloads,
      1,
      24
    );
    globalSettings.mega.tempDir = typeof savedMega.tempDir === 'string' ? savedMega.tempDir.trim() : '';
    globalSettings.mega.stageDir = typeof savedMega.stageDir === 'string' ? savedMega.stageDir.trim() : '';
    const validDownloadMode = normalizeMegaDownloadMode(savedMega.downloadMode);
    const downloadMode = validDownloadMode || (savedMega.smartProxyEnabled === false ? 'direct-only' : 'auto');
    globalSettings.mega.downloadMode = downloadMode;
    globalSettings.mega.smartProxyEnabled = downloadMode !== 'direct-only';
    let proxyMaxParallelSlots = DEFAULTS.globalSettings.mega.proxyMaxParallelSlots;
    if (hasExplicitValue(savedMega.proxyMaxParallelSlots)) {
      proxyMaxParallelSlots = clampConfigInt(
        savedMega.proxyMaxParallelSlots,
        DEFAULTS.globalSettings.mega.proxyMaxParallelSlots,
        4,
        64
      );
    } else if (hasExplicitValue(savedMega.proxyConcurrency)) {
      const legacyConcurrency = Number(savedMega.proxyConcurrency);
      proxyMaxParallelSlots = Number.isFinite(legacyConcurrency) && legacyConcurrency > 16
        ? clampConfigInt(legacyConcurrency, DEFAULTS.globalSettings.mega.proxyMaxParallelSlots, 4, 64)
        : DEFAULTS.globalSettings.mega.proxyMaxParallelSlots;
    }
    globalSettings.mega.proxyMaxParallelSlots = proxyMaxParallelSlots;
    globalSettings.mega.proxyConcurrency = proxyMaxParallelSlots;
    globalSettings.mega.proxyUrlRefreshMinutes = clampConfigInt(
      savedMega.proxyUrlRefreshMinutes,
      DEFAULTS.globalSettings.mega.proxyUrlRefreshMinutes,
      5,
      1440
    );
    globalSettings.mega.usePublicProxyFallback = savedMega.usePublicProxyFallback !== false;
    globalSettings.mega.proxyAutoImportMdd = savedMega.proxyAutoImportMdd === true;
    globalSettings.mega.customProxiesEnc = typeof savedMega.customProxiesEnc === 'string' ? savedMega.customProxiesEnc : '';
    globalSettings.mega.customProxyUrlEnc = sanitizeProxyUrlValue(savedMega.customProxyUrlEnc);
    globalSettings.mega.smartProxyConfig = typeof savedMega.smartProxyConfig === 'string' ? savedMega.smartProxyConfig : '';
    let migratedLegacyProxyConfig = false;
    if (
      globalSettings.mega.smartProxyConfig.trim().length > 0
      && !secretStore.isEncrypted(globalSettings.mega.smartProxyConfig)
      && globalSettings.mega.customProxiesEnc.trim().length === 0
      && globalSettings.mega.customProxyUrlEnc.trim().length === 0
    ) {
      const migrated = splitLegacySmartProxyConfig(globalSettings.mega.smartProxyConfig);
      globalSettings.mega.customProxiesEnc = migrated.customProxiesEnc;
      globalSettings.mega.customProxyUrlEnc = sanitizeProxyUrlValue(migrated.customProxyUrlEnc);
      globalSettings.mega.smartProxyConfig = '';
      migratedLegacyProxyConfig = true;
    }
    delete globalSettings.remote;
    delete globalSettings.diagnostics;
    globalSettings.logMode = normalizeLogMode(globalSettings);
    const rotationCursors = isPlainObject(source.rotationCursors)
      ? source.rotationCursors
      : {};
    return {
      config: { hosters, hosterSettings, globalSettings, history: this._historyMigrated ? [] : (Array.isArray(source.history) ? source.history : []), rotationCursors },
      migratedLegacyProxyConfig
    };
  }

  async _normalizeAndDecrypt(data) {
    let { config, migratedLegacyProxyConfig } = this._normalizeConfigWithMeta(data);
    const { shouldReEncrypt } = await secretStore.decryptCredentials(config);
    const mega = config.globalSettings?.mega;
    if (
      mega
      && typeof mega.smartProxyConfig === 'string'
      && mega.smartProxyConfig.trim().length > 0
      && typeof mega.customProxiesEnc === 'string'
      && mega.customProxiesEnc.trim().length === 0
      && typeof mega.customProxyUrlEnc === 'string'
      && mega.customProxyUrlEnc.trim().length === 0
    ) {
      const migrated = splitLegacySmartProxyConfig(mega.smartProxyConfig);
      mega.customProxiesEnc = migrated.customProxiesEnc;
      mega.customProxyUrlEnc = sanitizeProxyUrlValue(migrated.customProxyUrlEnc);
      mega.smartProxyConfig = '';
      migratedLegacyProxyConfig = true;
    } else if (mega && typeof mega.customProxyUrlEnc === 'string' && mega.customProxyUrlEnc.startsWith('#')) {
      mega.customProxyUrlEnc = sanitizeProxyUrlValue(mega.customProxyUrlEnc);
    }
    return { config, shouldReEncrypt: shouldReEncrypt || migratedLegacyProxyConfig };
  }

  init() {
    if (this._cache) return Promise.resolve();
    return this.refresh();
  }

  _scheduleReEncrypt() {
    if (this._reEncryptScheduled || this._writesQuiesced) return;
    this._reEncryptScheduled = true;
    void this._enqueueWrite(async () => this._commit(this.load())).catch(() => {
      this._reEncryptScheduled = false;
    });
  }

  _loadImpl() {
    if (this._cache) {
      this._scheduleConfigRefresh();
      const cloned = this._clone(this._cache);
      if (this._pendingQueueCache !== undefined) {
        cloned.globalSettings.pendingQueue = this._clone(this._pendingQueueCache);
      }
      if (this._pendingRotationCursors !== null) {
        cloned.rotationCursors = this._clone(this._pendingRotationCursors);
      }
      return cloned;
    }
    let normalized = null;
    let migratedLegacyProxyConfig = false;
    let loadedFile = null;
    for (const file of [this.filePath, this.filePath + '.bak', this.filePath + '.pre-history-split.bak']) {
      try {
        const parsed = this._readAndParse(file);
        if (!isPlainObject(parsed)) continue;
        const result = this._normalizeConfigWithMeta(parsed);
        normalized = result.config;
        migratedLegacyProxyConfig = result.migratedLegacyProxyConfig;
        loadedFile = file;
        break;
      } catch {}
    }
    if (!normalized) {
      normalized = this._normalizeConfig({});
    }
    if (secretStore.hasEncryptedCredentials(normalized)) {
      this._scheduleConfigRefresh();
      throw new secretStore.SecretStoreError('SECRET_STORE_NOT_READY', 'Gespeicherte Zugangsdaten wurden noch nicht geladen');
    }
    this._loadedFromFallbackOrEmpty = loadedFile !== this.filePath;
    if (this._pendingQueueCache === undefined) {
      const pqFile = this._readPendingQueueFileSync();
      if (pqFile.exists) {
        this._pendingQueueCache = pqFile.value;
        this._pendingQueuePersisted = true;
      } else if (normalized.globalSettings?.pendingQueue !== null && normalized.globalSettings?.pendingQueue !== undefined) {
        this._pendingQueueCache = this._clone(normalized.globalSettings.pendingQueue);
      }
    }
    this._cache = normalized;
    this._updateSecretRevision(this._cache);
    this._lastConfigCheck = Date.now();
    if (migratedLegacyProxyConfig) {
      this._scheduleReEncrypt();
    }
    const cloned = this._clone(this._cache);
    if (this._pendingQueueCache !== undefined) {
      cloned.globalSettings.pendingQueue = this._clone(this._pendingQueueCache);
    }
    if (this._pendingRotationCursors !== null) {
      cloned.rotationCursors = this._clone(this._pendingRotationCursors);
    }
    return cloned;
  }

  _scheduleConfigRefresh() {
    if (this._refreshTask || this._writesQuiesced || Date.now() - this._lastConfigCheck < 2000) return;
    this._lastConfigCheck = Date.now();
    void this.refresh().catch(() => {});
  }

  refresh() {
    if (this._refreshTask) return this._refreshTask;
    const operation = this._enqueueWrite(() => this._refreshConfigFromDisk(), { skipRefresh: true });
    this._refreshTask = operation.finally(() => { this._refreshTask = null; });
    return this._refreshTask;
  }

  async _refreshConfigFromDisk() {
    this._lastConfigCheck = Date.now();
    let stat;
    try { stat = await fs.promises.stat(this.filePath); } catch {}
    const key = stat ? stat.mtimeMs + ':' + stat.size : '';
    if (stat && this._cache && this._cacheKey === key) return;
    const candidates = this._cache ? [this.filePath] : [this.filePath, this.filePath + '.bak', this.filePath + '.pre-history-split.bak'];
    let decryptError = null;
    for (const file of candidates) {
      try {
        const data = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        if (!isPlainObject(data)) continue;
        const { config, shouldReEncrypt } = await this._normalizeAndDecrypt(data);
        if (this._pendingQueueCache === undefined) {
          const pqFile = await this._readPendingQueueFile();
          if (pqFile.exists) {
            this._pendingQueueCache = pqFile.value;
            this._pendingQueuePersisted = true;
          } else if (config.globalSettings?.pendingQueue !== null && config.globalSettings?.pendingQueue !== undefined) {
            this._pendingQueueCache = this._clone(config.globalSettings.pendingQueue);
            try {
              await this._writePendingQueueFile(this._pendingQueueCache);
              this._pendingQueuePersisted = true;
            } catch {}
          } else {
            this._pendingQueueCache = null;
          }
        }
        this._cache = config;
        this._cacheKey = file === this.filePath ? key : '';
        this._loadedFromFallbackOrEmpty = file !== this.filePath;
        this._updateSecretRevision(this._cache);
        if (shouldReEncrypt) this._scheduleReEncrypt();
        return;
      } catch (error) {
        if (error instanceof secretStore.SecretStoreError) {
          if (error.code === 'SECRET_STORE_DECRYPT_FAILED') {
            if (!decryptError) decryptError = error;
            continue;
          }
          throw error;
        }
      }
    }
    if (decryptError) throw decryptError;
    if (!this._cache) {
      this._cache = this._normalizeConfig({});
      this._loadedFromFallbackOrEmpty = true;
      if (this._pendingQueueCache === undefined) {
        const pqFile = await this._readPendingQueueFile();
        if (pqFile.exists) {
          this._pendingQueueCache = pqFile.value;
          this._pendingQueuePersisted = true;
        } else {
          this._pendingQueueCache = null;
        }
      }
      this._updateSecretRevision(this._cache);
    }
  }

  async _serializeForDisk(config) {
    const hosters = this._clone(config.hosters || {});
    const globalSettings = this._clone(config.globalSettings || {});
    delete globalSettings.remote;
    delete globalSettings.diagnostics;
    delete globalSettings.allowPlaintextCredentialStorage;
    if (this._pendingQueuePersisted) {
      globalSettings.pendingQueue = null;
    }
    await secretStore.encryptCredentials({ hosters, globalSettings });
    return JSON.stringify({ ...config, globalSettings, hosters }, null, 2);
  }

  async _commit(config, options = {}) {
    let foldedRotationSeq = null;
    if (
      this._pendingRotationCursors !== null
      && options.isRotationCursorCommit !== true
      && options.replaceAll !== true
    ) {
      config.rotationCursors = this._clone(this._pendingRotationCursors);
      foldedRotationSeq = this._rotationCursorsSeq;
    }
    let nextCache = null;
    let toSerialize = config;
    try {
      const normalized = this._normalizeConfigWithMeta(config).config;
      if (!secretStore.hasEncryptedCredentials(normalized)) {
        nextCache = normalized;
        toSerialize = normalized;
      }
    } catch {}
    const writeOptions = {
      syncBackupWithNext: options.hostersIntentional === true && !this._anyHosters(toSerialize),
      skipFsync: options.skipFsync === true,
      skipBackup: options.skipBackup === true
    };
    const finishCommit = async () => {
      if (!this._perfLog) {
        await this._atomicWrite(await this._serializeForDisk(toSerialize), nextCache, writeOptions);
      } else {
        const t0 = performance.now();
        const data = await this._serializeForDisk(toSerialize);
        const dt = performance.now() - t0;
        if (dt >= 20) {
          const q = this._pqLen(toSerialize.globalSettings);
          const h = (toSerialize.history || []).length;
          this._perfLog(`config-serialize wall=${dt.toFixed(0)}ms bytes=${data.length} hist=${h} queue=${q} wqDepth=${this._wqDepth} via=${this._callerTag()}`);
        }
        await this._atomicWrite(data, nextCache, writeOptions);
      }
      if (foldedRotationSeq !== null) {
        if (!writeOptions.skipFsync) {
          this._rotationCursorsDurableSeq = Math.max(this._rotationCursorsDurableSeq, foldedRotationSeq);
        }
        if (this._rotationCursorsSeq === foldedRotationSeq) {
          this._clearRotationCursorsTimer();
          this._pendingRotationCursors = null;
        }
      }
    };
    return finishCommit();
  }

  _enqueueWrite(fn, options = {}) {
    if (this._writesQuiesced && !options.allowDuringQuiesce) return Promise.reject(this._quiescedWriteError());
    const previous = this._lastQueuedWrite;
    if (options.coalesceKey && previous?.key === options.coalesceKey && !previous.started) {
      previous.fn = fn;
      return previous.operation;
    }
    const queued = { key: options.coalesceKey, fn, started: false, operation: null };
    this._lastQueuedWrite = queued;
    this._wqDepth++;
    const execute = async () => {
      queued.started = true;
      if (this._lastQueuedWrite === queued) this._lastQueuedWrite = null;
      if (!options.skipRefresh) await this._refreshConfigFromDisk();
      return queued.fn();
    };
    const operation = this._writeQueue.then(execute, execute);
    queued.operation = operation;
    this._pendingWriteOperations.add(operation);
    this._writeQueue = operation.then(
      () => { this._wqDepth--; },
      () => {
        this._wqDepth--;
      }
    );
    operation.then(
      () => this._pendingWriteOperations.delete(operation),
      () => this._pendingWriteOperations.delete(operation)
    );
    return operation;
  }

  async drainWrites() {
    while (this._pendingWriteOperations.size > 0) {
      const pending = Array.from(this._pendingWriteOperations);
      const results = await Promise.allSettled(pending);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }

  _anyHosters(cfg) {
    const h = cfg && cfg.hosters;
    return !!h && typeof h === 'object' && Object.values(h).some(a => Array.isArray(a) && a.length > 0);
  }

  async _recoverHostersFromDisk() {
    for (const p of [this.filePath, this.filePath + '.bak', this.filePath + '.pre-history-split.bak']) {
      try {
        const raw = await fs.promises.readFile(p, 'utf-8');
        if (!raw || raw.trim().length < 2) continue;
        const data = JSON.parse(raw);
        if (this._anyHosters(data)) return data.hosters;
      } catch {}
    }
    return null;
  }

  async _guardHosters(current, hostersIntentional) {
    if (hostersIntentional) {
      this._loadedFromFallbackOrEmpty = false;
      return current;
    }
    if (this._loadedFromFallbackOrEmpty && !this._anyHosters(current)) {
      const recovered = await this._recoverHostersFromDisk();
      if (recovered) {
        current.hosters = recovered;
        if (this._perfLog) this._perfLog('config-guard: prevented account wipe - restored hosters from on-disk backup after a corrupt/empty read');
      }
    }
    return current;
  }

  save(configOrUpdater) {
    return this._enqueueWrite(async () => {
      const current = this.load();
      const patch = typeof configOrUpdater === 'function' ? await configOrUpdater(this._clone(current)) : configOrUpdater;
      if (!isPlainObject(patch)) return undefined;
      if (patch.hosters !== undefined && patch.hosters !== null && !isPlainObject(patch.hosters)) {
        throw new TypeError('Ungültiges Hoster-Format');
      }
      if (patch.hosterSettings !== undefined && patch.hosterSettings !== null && !isPlainObject(patch.hosterSettings)) {
        throw new TypeError('Ungültiges Hoster-Einstellungsformat');
      }
      if (patch.globalSettings !== undefined && patch.globalSettings !== null && !isPlainObject(patch.globalSettings)) {
        throw new TypeError('Ungültiges Einstellungsformat');
      }
      const hasHostersPatch = isPlainObject(patch.hosters);
      if (hasHostersPatch) current.hosters = this._clone(patch.hosters);
      if (isPlainObject(patch.hosterSettings)) current.hosterSettings = this._clone(patch.hosterSettings);
      if (isPlainObject(patch.globalSettings)) current.globalSettings = this._clone(patch.globalSettings);
      await this._guardHosters(current, hasHostersPatch);
      return this._commit(current, { hostersIntentional: hasHostersPatch });
    });
  }

  savePendingQueue(pendingQueue, options = {}) {
    const encoded = typeof pendingQueue === 'string' ? pendingQueue : null;
    let snapshot;
    if (encoded !== null) {
      try {
        snapshot = JSON.parse(encoded);
      } catch (error) {
        return Promise.reject(error);
      }
      if (!isPlainObject(snapshot) || !Array.isArray(snapshot.queueJobs)) {
        return Promise.reject(new TypeError('Ungültige Warteschlange'));
      }
    } else {
      snapshot = pendingQueue === null || pendingQueue === undefined ? null : this._clone(pendingQueue);
    }
    return this._enqueuePendingQueueWrite(async () => {
      await this._writePendingQueueFile(snapshot, encoded);
      this._pendingQueueCache = snapshot;
      this._pendingQueuePersisted = true;
      options.onCommitted?.(snapshot);
    }, { ...options, coalesceKey: 'pending-queue' });
  }

  saveFolderMonitorRuntimeState(folderMonitor, options = {}) {
    const snapshot = {
      paused: folderMonitor?.paused === true,
      pausedAt: folderMonitor?.paused === true ? (folderMonitor?.pausedAt ?? null) : null
    };
    return this._enqueueWrite(async () => {
      const current = this._loadCoreSnapshot();
      const currentGlobalSettings = current.globalSettings || {};
      current.globalSettings = {
        ...currentGlobalSettings,
        folderMonitor: {
          ...(currentGlobalSettings.folderMonitor || {}),
          ...snapshot
        }
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    }, options);
  }

  saveUploadRecovery(uploadRecovery, options = {}) {
    const snapshot = uploadRecovery === null || uploadRecovery === undefined ? null : this._clone(uploadRecovery);
    return this._enqueueWrite(async () => {
      const current = this.load();
      current.globalSettings = {
        ...(current.globalSettings || {}),
        uploadRecovery: snapshot
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    }, options);
  }

  async _readAutomationCompletionFile() {
    try {
      const raw = await fs.promises.readFile(this.automationCompletionPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error('Automatik-Abschlussdatei ist ungültig');
      if (parsed.entries.some(entry => !normalizeAutomationCompletion(entry))) throw new Error('Automatik-Abschlussdatei ist ungültig');
      return mergeAutomationCompletions([], parsed.entries);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  async _writeAutomationCompletionFile(entries) {
    const target = this.automationCompletionPath;
    const temporary = this._nextTmpPath(target);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const handle = await fs.promises.open(temporary, 'w');
    let writeError = null;
    try {
      await handle.writeFile(JSON.stringify({ version: 1, entries }), 'utf8');
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try { await handle.close(); } catch {}
    if (writeError) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw writeError;
    }
    try {
      await this._renameWithRetry(temporary, target);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  _enqueueAutomationCompletionWrite(operation, options = {}) {
    if (this._writesQuiesced && !options.allowDuringQuiesce) return Promise.reject(this._quiescedWriteError());
    const result = this._automationCompletionWriteQueue.then(operation);
    this._automationCompletionWriteQueue = result.catch(() => {});
    return result;
  }

  async loadAutomationCompletions(options = {}) {
    await this._automationCompletionWriteQueue;
    if (!this._automationCompletionCache) this._automationCompletionCache = await this._readAutomationCompletionFile();
    return options.clone === false
      ? this._automationCompletionCache.slice()
      : this._clone(this._automationCompletionCache);
  }

  saveAutomationCompletions(entries) {
    const incoming = this._clone(Array.isArray(entries) ? entries : []);
    return this._enqueueAutomationCompletionWrite(async () => {
      const current = this._automationCompletionCache || await this._readAutomationCompletionFile();
      const next = mergeAutomationCompletions(current, incoming);
      await this._writeAutomationCompletionFile(next);
      this._automationCompletionCache = next;
    });
  }

  clearAutomationCompletions(removals) {
    const requested = this._clone(Array.isArray(removals) ? removals : []);
    return this._enqueueAutomationCompletionWrite(async () => {
      const current = this._automationCompletionCache || await this._readAutomationCompletionFile();
      if (!this._automationCompletionCache) this._automationCompletionCache = current;
      if (requested.length === 0) {
        return { removed: 0, remaining: current.length };
      }
      const next = removeAutomationCompletions(current, requested);
      const removed = current.length - next.length;
      if (removed === 0) {
        return { removed: 0, remaining: current.length };
      }
      await this._writeAutomationCompletionFile(next);
      this._automationCompletionCache = next;
      return { removed, remaining: next.length };
    });
  }

  _automationCompletionNormPath(row) {
    const fullKey = automationCompletionKey(row);
    const sep = fullKey.indexOf('\u0000');
    return sep > 0 ? fullKey.slice(0, sep) : '';
  }

  pruneMissingAutomationCompletions(options = {}) {
    if (this._automationCompletionPruneInFlight) return this._automationCompletionPruneInFlight;
    const signal = options.signal || null;
    if (this._writesQuiesced || signal?.aborted) {
      return Promise.resolve({
        scanned: 0,
        checkedPaths: 0,
        removed: 0,
        remaining: this._automationCompletionCache ? this._automationCompletionCache.length : 0,
        aborted: true,
        watchFolderEmpty: false
      });
    }
    const run = (async () => {
      const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
      const minAgeMs = Number.isFinite(Number(options.minAgeMs)) ? Math.max(0, Number(options.minAgeMs)) : 24 * 60 * 60 * 1000;
      const emptyFolderMinAgeMs = Number.isFinite(Number(options.emptyFolderMinAgeMs)) ? Math.max(0, Number(options.emptyFolderMinAgeMs)) : 10 * 60 * 1000;
      const chunkSize = Number.isFinite(Number(options.chunkSize)) ? Math.max(1, Math.floor(Number(options.chunkSize))) : 64;
      const concurrency = Math.max(1, Math.min(16, chunkSize));
      const watchFolderPath = typeof options.watchFolderPath === 'string' ? options.watchFolderPath.trim() : '';
      const isActivePath = typeof options.isActivePath === 'function' ? options.isActivePath : null;
      const statFn = typeof options.statFn === 'function' ? options.statFn : ((target) => fs.promises.stat(target));
      const readdirFn = typeof options.readdirFn === 'function' ? options.readdirFn : ((target) => fs.promises.readdir(target));
      const yieldFn = typeof options.yieldFn === 'function'
        ? options.yieldFn
        : (() => new Promise(resolve => setImmediate(resolve)));

      const snapshot = await this.loadAutomationCompletions({ clone: false });
      if (snapshot.length === 0) {
        return { scanned: 0, checkedPaths: 0, removed: 0, remaining: 0, aborted: false, watchFolderEmpty: false };
      }

      let watchFolderReachable = false;
      let watchFolderEmpty = false;
      if (watchFolderPath) {
        try {
          const folderStat = await statFn(watchFolderPath);
          if (folderStat && typeof folderStat.isDirectory === 'function' && folderStat.isDirectory()) {
            watchFolderReachable = true;
            try {
              const dirEntries = await readdirFn(watchFolderPath);
              watchFolderEmpty = Array.isArray(dirEntries) && dirEntries.length === 0;
            } catch {
              watchFolderEmpty = false;
            }
          }
        } catch {
          watchFolderReachable = false;
          watchFolderEmpty = false;
        }
      }

      const byPath = new Map();
      for (const row of snapshot) {
        const normPath = this._automationCompletionNormPath(row);
        if (!normPath) continue;
        const existing = byPath.get(normPath);
        if (existing) {
          if (row.completedAt > existing.maxCompletedAt) existing.maxCompletedAt = row.completedAt;
        } else {
          byPath.set(normPath, {
            normPath,
            rawPath: row.path,
            maxCompletedAt: row.completedAt,
            inWatchFolder: Boolean(watchFolderPath && isPathWithinAutomationFolder(row.path, watchFolderPath, true))
          });
        }
      }

      const candidatePaths = [];
      for (const info of byPath.values()) {
        if (isActivePath && isActivePath(info.rawPath)) continue;
        if (info.inWatchFolder && !watchFolderReachable) continue;
        const requiredAge = (info.inWatchFolder && watchFolderEmpty) ? emptyFolderMinAgeMs : minAgeMs;
        if ((nowMs - info.maxCompletedAt) < requiredAge) continue;
        candidatePaths.push(info);
      }

      if (candidatePaths.length === 0) {
        return { scanned: snapshot.length, checkedPaths: 0, removed: 0, remaining: snapshot.length, aborted: false, watchFolderEmpty };
      }

      const rootReachableCache = new Map();
      const isRootReachable = async (filePath) => {
        const root = path.parse(filePath).root;
        if (!root) return true;
        const key = root.toLowerCase();
        if (rootReachableCache.has(key)) return rootReachableCache.get(key);
        let reachable = false;
        try {
          await statFn(root);
          reachable = true;
        } catch {
          reachable = false;
        }
        rootReachableCache.set(key, reachable);
        return reachable;
      };

      const missingByNormPath = new Map();
      let checkedPaths = 0;

      for (let offset = 0; offset < candidatePaths.length; offset += chunkSize) {
        if (this._writesQuiesced || signal?.aborted) {
          return { scanned: snapshot.length, checkedPaths, removed: 0, remaining: snapshot.length, aborted: true, watchFolderEmpty };
        }
        const chunk = candidatePaths.slice(offset, offset + chunkSize);
        let cursor = 0;
        const workerCount = Math.min(concurrency, chunk.length);
        const workers = [];
        for (let w = 0; w < workerCount; w += 1) {
          workers.push((async () => {
            while (cursor < chunk.length) {
              if (this._writesQuiesced || signal?.aborted) return;
              const item = chunk[cursor];
              cursor += 1;
              if (!item.inWatchFolder) {
                const rootOk = await isRootReachable(item.rawPath);
                if (!rootOk) continue;
              }
              try {
                await statFn(item.rawPath);
              } catch (error) {
                if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
                  if (!(isActivePath && isActivePath(item.rawPath))) {
                    missingByNormPath.set(item.normPath, item.maxCompletedAt);
                  }
                }
              }
            }
          })());
        }
        await Promise.all(workers);
        checkedPaths += chunk.length;
        if (offset + chunkSize < candidatePaths.length) {
          await yieldFn();
        }
      }

      if (missingByNormPath.size === 0 || this._writesQuiesced || signal?.aborted) {
        return {
          scanned: snapshot.length,
          checkedPaths,
          removed: 0,
          remaining: snapshot.length,
          aborted: Boolean(this._writesQuiesced || signal?.aborted),
          watchFolderEmpty
        };
      }

      return this._enqueueAutomationCompletionWrite(async () => {
        if (this._writesQuiesced || signal?.aborted) {
          return {
            scanned: snapshot.length,
            checkedPaths,
            removed: 0,
            remaining: this._automationCompletionCache ? this._automationCompletionCache.length : snapshot.length,
            aborted: true,
            watchFolderEmpty
          };
        }
        const current = this._automationCompletionCache || await this._readAutomationCompletionFile();
        const next = [];
        let removed = 0;
        for (const row of current) {
          const normPath = this._automationCompletionNormPath(row);
          const observedMaxCompletedAt = normPath ? missingByNormPath.get(normPath) : undefined;
          if (
            observedMaxCompletedAt !== undefined
            && row.completedAt <= observedMaxCompletedAt
            && !(isActivePath && isActivePath(row.path))
          ) {
            removed += 1;
            continue;
          }
          next.push(row);
        }
        if (removed === 0) {
          this._automationCompletionCache = current;
          return { scanned: snapshot.length, checkedPaths, removed: 0, remaining: current.length, aborted: false, watchFolderEmpty };
        }
        await this._writeAutomationCompletionFile(next);
        this._automationCompletionCache = next;
        return { scanned: snapshot.length, checkedPaths, removed, remaining: next.length, aborted: false, watchFolderEmpty };
      });
    })();

    this._automationCompletionPruneInFlight = run;
    return run.finally(() => {
      if (this._automationCompletionPruneInFlight === run) this._automationCompletionPruneInFlight = null;
    });
  }

  async drainAutomationCompletionWrites() {
    await this._automationCompletionWriteQueue;
  }

  async _readAutomationDismissalFile() {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.automationDismissalPath, 'utf8'));
      return mergeAutomationDismissals([], parsed && parsed.entries);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  async _writeAutomationDismissalFile(entries) {
    const target = this.automationDismissalPath;
    const temporary = this._nextTmpPath(target);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const handle = await fs.promises.open(temporary, 'w');
    let writeError = null;
    try {
      await handle.writeFile(JSON.stringify({ version: 1, entries }), 'utf8');
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try { await handle.close(); } catch {}
    if (writeError) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw writeError;
    }
    try {
      await this._renameWithRetry(temporary, target);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  _updateAutomationDismissals(update, options = {}) {
    if (this._writesQuiesced && !options.allowDuringQuiesce) return Promise.reject(this._quiescedWriteError());
    const result = this._automationDismissalWriteQueue.then(async () => {
      const current = this._automationDismissalCache || await this._readAutomationDismissalFile();
      const next = update(current);
      await this._writeAutomationDismissalFile(next);
      this._automationDismissalCache = next;
      return this._clone(next);
    });
    this._automationDismissalWriteQueue = result.catch(() => {});
    return result;
  }

  async drainAutomationDismissalWrites() {
    await this._automationDismissalWriteQueue;
  }

  async loadAutomationDismissals() {
    await this._automationDismissalWriteQueue;
    if (!this._automationDismissalCache) this._automationDismissalCache = await this._readAutomationDismissalFile();
    return this._clone(this._automationDismissalCache);
  }

  addAutomationDismissals(entries) {
    const incoming = this._clone(Array.isArray(entries) ? entries : []);
    return this._updateAutomationDismissals(current => mergeAutomationDismissals(current, incoming));
  }

  removeAutomationDismissals(paths) {
    const removed = Array.isArray(paths) ? paths.map(String) : [];
    return this._updateAutomationDismissals(current => removeAutomationDismissals(current, removed));
  }

  saveLastBrowseDirectory(directory) {
    const snapshot = String(directory || '').trim();
    return this._enqueueWrite(async () => {
      const current = this.load();
      current.globalSettings = {
        ...(current.globalSettings || {}),
        lastBrowseDirectory: snapshot
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    });
  }

  _normalizeMegaSettings(incoming, existing) {
    const existingObj = existing && typeof existing === 'object' ? existing : {};
    const base = { ...DEFAULTS.globalSettings.mega, ...existingObj };
    const src = incoming && typeof incoming === 'object' ? incoming : {};
    let realDebridApiKey = typeof base.realDebridApiKey === 'string' ? base.realDebridApiKey : '';
    if (src.clearRealDebridApiKey === true) {
      realDebridApiKey = '';
    } else if (typeof src.realDebridApiKey === 'string' && src.realDebridApiKey.trim().length > 0) {
      realDebridApiKey = src.realDebridApiKey.trim();
    }
    let cloudDropBridgeInput;
    if (src.cloudDropBridge && typeof src.cloudDropBridge === 'object') {
      cloudDropBridgeInput = { ...src.cloudDropBridge };
      if (src.clearCloudDropBridgeToken === true) cloudDropBridgeInput.clearToken = true;
    } else if (src.clearCloudDropBridgeToken === true) {
      cloudDropBridgeInput = { clearToken: true };
    }
    const cloudDropBridge = normalizeCloudDropBridgeSettings(cloudDropBridgeInput, base.cloudDropBridge);

    const baseDownloadMode = normalizeMegaDownloadMode(existingObj.downloadMode)
      || (existingObj.smartProxyEnabled === false ? 'direct-only' : 'auto');
    let downloadMode = baseDownloadMode;
    if (src.downloadMode !== undefined) {
      const parsedMode = normalizeMegaDownloadMode(src.downloadMode);
      if (parsedMode) {
        downloadMode = parsedMode;
      } else if (src.smartProxyEnabled !== undefined) {
        downloadMode = src.smartProxyEnabled === false ? 'direct-only' : 'auto';
      }
    } else if (src.smartProxyEnabled !== undefined) {
      if (src.smartProxyEnabled === false) {
        downloadMode = 'direct-only';
      } else if (baseDownloadMode === 'direct-only') {
        downloadMode = 'auto';
      }
    }
    const smartProxyEnabled = downloadMode !== 'direct-only';

    let baseSlots = DEFAULTS.globalSettings.mega.proxyMaxParallelSlots;
    if (hasExplicitValue(existingObj.proxyMaxParallelSlots)) {
      baseSlots = clampConfigInt(existingObj.proxyMaxParallelSlots, DEFAULTS.globalSettings.mega.proxyMaxParallelSlots, 4, 64);
    } else if (hasExplicitValue(existingObj.proxyConcurrency)) {
      const existingLegacy = Number(existingObj.proxyConcurrency);
      baseSlots = Number.isFinite(existingLegacy) && existingLegacy > 16
        ? clampConfigInt(existingLegacy, DEFAULTS.globalSettings.mega.proxyMaxParallelSlots, 4, 64)
        : DEFAULTS.globalSettings.mega.proxyMaxParallelSlots;
    }
    let proxyMaxParallelSlots = baseSlots;
    if (hasExplicitValue(src.proxyMaxParallelSlots)) {
      proxyMaxParallelSlots = clampConfigInt(src.proxyMaxParallelSlots, baseSlots, 4, 64);
    } else if (hasExplicitValue(src.proxyConcurrency)) {
      const legacyConcurrency = Number(src.proxyConcurrency);
      proxyMaxParallelSlots = Number.isFinite(legacyConcurrency) && legacyConcurrency > 16
        ? clampConfigInt(legacyConcurrency, DEFAULTS.globalSettings.mega.proxyMaxParallelSlots, 4, 64)
        : DEFAULTS.globalSettings.mega.proxyMaxParallelSlots;
    }

    let customProxiesEnc = typeof base.customProxiesEnc === 'string' ? base.customProxiesEnc : '';
    if (src.clearCustomProxies === true || src.customProxiesAction === 'clear') {
      customProxiesEnc = '';
    } else if (src.customProxiesAction === 'keep') {
      customProxiesEnc = typeof base.customProxiesEnc === 'string' ? base.customProxiesEnc : '';
    } else if (src.customProxiesAction === 'replace') {
      const replacement = typeof src.customProxiesInput === 'string' && (src.customProxiesInput.trim().length > 0 || !src.customProxiesEnc)
        ? src.customProxiesInput
        : (typeof src.customProxiesEnc === 'string' ? src.customProxiesEnc : '');
      customProxiesEnc = replacement.trim();
    } else if (src.customProxiesRevealed === true && typeof src.customProxiesInput === 'string') {
      customProxiesEnc = src.customProxiesInput.trim();
    } else if (typeof src.customProxiesInput === 'string' && src.customProxiesInput.trim().length > 0) {
      customProxiesEnc = src.customProxiesInput.trim();
    } else if (typeof src.customProxiesEnc === 'string' && src.customProxiesEnc.trim().length > 0) {
      customProxiesEnc = src.customProxiesEnc.trim();
    }

    let customProxyUrlEnc = typeof base.customProxyUrlEnc === 'string' ? base.customProxyUrlEnc : '';
    if (src.clearCustomProxyUrl === true || src.customProxyUrlAction === 'clear') {
      customProxyUrlEnc = '';
    } else if (src.customProxyUrlAction === 'keep') {
      customProxyUrlEnc = typeof base.customProxyUrlEnc === 'string' ? base.customProxyUrlEnc : '';
    } else if (src.customProxyUrlAction === 'replace') {
      const replacement = typeof src.customProxyUrlInput === 'string' && (src.customProxyUrlInput.trim().length > 0 || !src.customProxyUrlEnc)
        ? src.customProxyUrlInput
        : (typeof src.customProxyUrlEnc === 'string' ? src.customProxyUrlEnc : '');
      customProxyUrlEnc = replacement.trim();
    } else if (typeof src.customProxyUrlInput === 'string' && src.customProxyUrlInput.trim().length > 0) {
      customProxyUrlEnc = src.customProxyUrlInput.trim();
    } else if (typeof src.customProxyUrlEnc === 'string' && src.customProxyUrlEnc.trim().length > 0) {
      customProxyUrlEnc = src.customProxyUrlEnc.trim();
    }
    customProxyUrlEnc = sanitizeProxyUrlValue(customProxyUrlEnc);

    const explicitlyClearedProxies = src.clearCustomProxies === true
      || src.customProxiesAction === 'clear'
      || src.clearCustomProxyUrl === true
      || src.customProxyUrlAction === 'clear';
    let smartProxyConfig = typeof src.smartProxyConfig === 'string'
      ? src.smartProxyConfig
      : (explicitlyClearedProxies ? '' : (typeof base.smartProxyConfig === 'string' ? base.smartProxyConfig : ''));
    if (
      !explicitlyClearedProxies
      && smartProxyConfig.trim().length > 0
      && customProxiesEnc.trim().length === 0
      && customProxyUrlEnc.trim().length === 0
    ) {
      const migrated = splitLegacySmartProxyConfig(smartProxyConfig);
      customProxiesEnc = migrated.customProxiesEnc;
      customProxyUrlEnc = migrated.customProxyUrlEnc;
      smartProxyConfig = '';
    }

    const baseRefreshMinutes = clampConfigInt(base.proxyUrlRefreshMinutes, DEFAULTS.globalSettings.mega.proxyUrlRefreshMinutes, 5, 1440);
    return {
      maxConcurrentFiles: clampConfigInt(src.maxConcurrentFiles ?? base.maxConcurrentFiles, 12, 1, 100),
      maxDiskGb: clampConfigInt(src.maxDiskGb ?? base.maxDiskGb, 80, 5, 250),
      maxActiveMegaDownloads: clampConfigInt(src.maxActiveMegaDownloads ?? base.maxActiveMegaDownloads, 2, 1, 24),
      directConcurrency: clampConfigInt(src.directConcurrency ?? base.directConcurrency, 8, 1, 16),
      proxyConcurrency: proxyMaxParallelSlots,
      directChunkSizeMb: clampConfigInt(src.directChunkSizeMb ?? base.directChunkSizeMb, 16, 2, 32),
      preferVoeNative: src.preferVoeNative !== undefined ? src.preferVoeNative === true : base.preferVoeNative === true,
      byseViaVoeChain: src.byseViaVoeChain !== undefined ? src.byseViaVoeChain === true : base.byseViaVoeChain === true,
      realDebridApiKey,
      smartProxyEnabled,
      smartProxyConfig,
      downloadMode,
      customProxiesEnc,
      customProxyUrlEnc,
      proxyUrlRefreshMinutes: clampConfigInt(src.proxyUrlRefreshMinutes ?? baseRefreshMinutes, baseRefreshMinutes, 5, 1440),
      usePublicProxyFallback: src.usePublicProxyFallback !== undefined ? src.usePublicProxyFallback !== false : base.usePublicProxyFallback !== false,
      proxyMaxParallelSlots,
      proxyAutoImportMdd: src.proxyAutoImportMdd !== undefined ? src.proxyAutoImportMdd === true : base.proxyAutoImportMdd === true,
      recheck509Minutes: clampConfigInt(src.recheck509Minutes ?? base.recheck509Minutes, 60, 1, 1440),
      tempDir: typeof src.tempDir === 'string' ? src.tempDir.trim() : (typeof base.tempDir === 'string' ? base.tempDir.trim() : ''),
      stageDir: typeof src.stageDir === 'string' ? src.stageDir.trim() : (typeof base.stageDir === 'string' ? base.stageDir.trim() : ''),
      cloudDropBridge
    };
  }

  saveRendererGlobalSettings(globalSettings) {
    const snapshot = this._clone(globalSettings || {});
    return this._enqueueWrite(async () => {
      const current = this.load();
      const currentGlobalSettings = current.globalSettings || {};
      const currentFolderMonitor = currentGlobalSettings.folderMonitor || {};
      const incomingFolderMonitor = snapshot.folderMonitor || {};
      const nextMega = this._normalizeMegaSettings(snapshot.mega, currentGlobalSettings.mega);
      current.globalSettings = {
        ...currentGlobalSettings,
        ...snapshot,
        speedUnits: 'decimal',
        pendingQueue: currentGlobalSettings.pendingQueue ?? null,
        uploadRecovery: currentGlobalSettings.uploadRecovery ?? null,
        lastBrowseDirectory: currentGlobalSettings.lastBrowseDirectory || '',
        cloudLogSync: this._clone(currentGlobalSettings.cloudLogSync || {}),
        historyRetention: currentGlobalSettings.historyRetention || 'all',
        mega: nextMega,
        folderMonitor: {
          ...currentFolderMonitor,
          ...incomingFolderMonitor,
          paused: currentFolderMonitor.paused === true,
          pausedAt: currentFolderMonitor.pausedAt ?? null
        }
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    });
  }

  updateGlobalSettings(updater, options = {}) {
    if (typeof updater !== 'function') throw new TypeError('updater must be a function');
    return this._enqueueWrite(async () => {
      const current = options.skipPendingQueue === true ? this._loadCoreSnapshot() : this.load();
      const currentGlobalSettings = current.globalSettings || {};
      const nextGlobal = await updater(this._clone(currentGlobalSettings), current);
      if (!nextGlobal || typeof nextGlobal !== 'object' || Array.isArray(nextGlobal)) return undefined;
      current.globalSettings = {
        ...currentGlobalSettings,
        ...nextGlobal,
        speedUnits: 'decimal'
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    }, options);
  }

  saveMegaSettings(megaSettingsOrUpdater) {
    const isUpdater = typeof megaSettingsOrUpdater === 'function';
    const snapshot = isUpdater ? null : this._clone(megaSettingsOrUpdater || {});
    return this._enqueueWrite(async () => {
      const current = this.load();
      const currentGlobalSettings = current.globalSettings || {};
      const incoming = isUpdater
        ? await megaSettingsOrUpdater(this._clone(currentGlobalSettings.mega || {}))
        : snapshot;
      current.globalSettings = {
        ...currentGlobalSettings,
        mega: this._normalizeMegaSettings(incoming, currentGlobalSettings.mega)
      };
      await this._guardHosters(current, false);
      return this._commit(current);
    });
  }

  saveCloudLogSettings(settings) {
    const snapshot = this._clone(settings);
    return this._enqueueWrite(async () => {
      const current = this.load();
      current.globalSettings.cloudLogSync = snapshot;
      await this._guardHosters(current, false);
      return this._commit(current);
    });
  }

  saveRemoteSettings() {
    return this._enqueueWrite(async () => {
      const current = this.load();
      await this._guardHosters(current, false);
      await this._commit(current);
      return { enabled: false, retired: true, token: '' };
    });
  }

  replaceSettings(config) {
    return this._enqueueWrite(async () => {
      let pendingQueue = null;
      let uploadRecovery = null;
      let history = [];
      try {
        const current = this.load();
        pendingQueue = current.globalSettings?.pendingQueue ?? null;
        uploadRecovery = current.globalSettings?.uploadRecovery ?? null;
        history = this._clone(current.history || []);
      } catch {
        for (const file of [this.filePath, this.filePath + '.bak', this.filePath + '.pre-history-split.bak']) {
          try {
            const raw = await fs.promises.readFile(file, 'utf8');
            if (!raw || raw.trim().length < 2) continue;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            pendingQueue = parsed.globalSettings?.pendingQueue ?? null;
            uploadRecovery = parsed.globalSettings?.uploadRecovery ?? null;
            if (!this._historyMigrated && Array.isArray(parsed.history)) history = this._clone(parsed.history);
            break;
          } catch {}
        }
      }
      const globalSettings = this._clone(config.globalSettings);
      if (globalSettings && typeof globalSettings === 'object' && globalSettings.mega && typeof globalSettings.mega === 'object') {
        globalSettings.mega = this._normalizeMegaSettings(globalSettings.mega, {});
      }
      globalSettings.pendingQueue = pendingQueue;
      globalSettings.uploadRecovery = uploadRecovery;
      this._loadedFromFallbackOrEmpty = false;
      this._clearRotationCursorsTimer();
      this._pendingRotationCursors = null;
      this._rotationCursorsSeq += 1;
      this._rotationCursorsDurableSeq = this._rotationCursorsSeq;
      return this._commit({
        hosters: this._clone(config.hosters),
        hosterSettings: this._clone(config.hosterSettings),
        globalSettings,
        history,
        rotationCursors: {}
      }, { hostersIntentional: true, replaceAll: true });
    }, { skipRefresh: true });
  }

  async loadHistorySnapshot(knownRevision) {
    const history = await this.loadHistory();
    const cache = this._historyCache;
    if (!this._historyMigrated || !cache || history.length !== cache.length
      || history.some((batch, index) => batch !== cache[index])) {
      return { revision: null, history };
    }
    const revision = this._historyGeneration + ':' + this._historyCacheKey;
    return revision === knownRevision ? { revision, unchanged: true } : { revision, history };
  }

  async loadHistory() {
    if (this._historyMigrated) {
      await this._historyWriteQueue;
      const generation = this._historyGeneration;
      if (this._historyReadInFlight && this._historyReadInFlight.generation === generation) {
        const shared = await this._historyReadInFlight.promise;
        return shared.slice();
      }
      const promise = this._readHistoryFile();
      const inFlight = { generation, promise };
      this._historyReadInFlight = inFlight;
      try {
        return await promise;
      } finally {
        if (this._historyReadInFlight === inFlight) this._historyReadInFlight = null;
      }
    }
    const config = this.load();
    return config.history || [];
  }

  async _atomicWrite(data, preNormalizedCache = null, options = {}) {
    const nextCache = preNormalizedCache || (await this._normalizeAndDecrypt(JSON.parse(data))).config;
    const tmpPath = this._nextTmpPath(this.filePath);
    const backupPath = this.filePath + '.bak';
    const backupTmpPath = this._nextTmpPath(backupPath);
    const skipFsync = options.skipFsync === true;
    const skipBackup = options.skipBackup === true;
    const fileHandle = await fs.promises.open(tmpPath, 'w');
    let writeError = null;
    try {
      await fileHandle.writeFile(data, 'utf-8');
      if (!skipFsync) await fileHandle.sync();
    } catch (error) {
      writeError = error;
    }
    try { await fileHandle.close(); } catch {}
    if (writeError) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw writeError;
    }
    if (!skipBackup && options.syncBackupWithNext === true) {
      try {
        const backupHandle = await fs.promises.open(backupTmpPath, 'w');
        let backupWriteError = null;
        try {
          await backupHandle.writeFile(data, 'utf-8');
          if (!skipFsync) await backupHandle.sync();
        } catch (error) {
          backupWriteError = error;
        }
        try { await backupHandle.close(); } catch {}
        if (backupWriteError) {
          await fs.promises.unlink(backupTmpPath).catch(() => {});
        } else {
          await this._renameWithRetry(backupTmpPath, backupPath).catch(async () => {
            await fs.promises.unlink(backupTmpPath).catch(() => {});
          });
        }
      } catch {}
    } else if (!skipBackup) {
      try {
        const current = await fs.promises.readFile(this.filePath, 'utf-8');
        if (current && current.trim().length > 2) {
          const parsedCurrent = JSON.parse(current);
          if (parsedCurrent && typeof parsedCurrent === 'object' && !Array.isArray(parsedCurrent)) {
            const backupHandle = await fs.promises.open(backupTmpPath, 'w');
            let backupWriteError = null;
            try {
              await backupHandle.writeFile(current, 'utf-8');
              if (!skipFsync) await backupHandle.sync();
            } catch (error) {
              backupWriteError = error;
            }
            try { await backupHandle.close(); } catch {}
            if (backupWriteError) {
              await fs.promises.unlink(backupTmpPath).catch(() => {});
            } else {
              await this._renameWithRetry(backupTmpPath, backupPath).catch(async () => {
                await fs.promises.unlink(backupTmpPath).catch(() => {});
              });
            }
          }
        }
      } catch {}
    }
    try {
      await this._renameWithRetry(tmpPath, this.filePath);
    } catch (error) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw error;
    }
    let nextCacheKey = '';
    try {
      const st = await fs.promises.stat(this.filePath);
      nextCacheKey = `${st.mtimeMs}:${st.size}`;
    } catch {}
    this._cache = nextCache;
    this._cacheKey = nextCacheKey;
    this._loadedFromFallbackOrEmpty = false;
    this._updateSecretRevision(this._cache);
    this._lastConfigCheck = Date.now();
  }

  appendHistory(entry) {
    if (this._historyMigrated) {
      return this._enqueueHistoryWrite(async () => {
        const gs = this._cache ? this._cache.globalSettings : this.load().globalSettings;
        const retention = (gs && gs.historyRetention) || 'all';
        if (String(retention) === 'all' && this._historyFileVerified) {
          const spliced = await this._appendHistoryRawSplice(entry);
          if (spliced) return;
        }
        const arr = await this._readHistoryFile();
        const serializedEntry = JSON.stringify(entry);
        arr.push(JSON.parse(serializedEntry === undefined ? 'null' : serializedEntry));
        const pruned = applyHistoryRetention(arr, retention, Date.now());
        return this._writeHistoryFileAtomic(pruned);
      });
    }
    return this._enqueueWrite(async () => {
      const config = this.load();
      config.history.push(entry);
      const retention = (config.globalSettings && config.globalSettings.historyRetention) || 'all';
      config.history = applyHistoryRetention(config.history, retention, Date.now());
      return this._commit(config);
    });
  }

  pruneHistory(retention, opts = {}) {
    const dryRun = !!opts.dryRun;
    if (this._historyMigrated) {
      return this._enqueueHistoryWrite(async () => {
        const current = await this._readHistoryFile();
        const beforeBatches = current.length;
        const beforeRows = countHistoryRows(current);
        const pruned = applyHistoryRetention(current, retention, Date.now());
        const result = {
          removedBatches: beforeBatches - pruned.length,
          removedRows: beforeRows - countHistoryRows(pruned),
          keptBatches: pruned.length,
          keptRows: countHistoryRows(pruned)
        };
        if (dryRun) return result;
        return this._enqueueWrite(async () => {
          const config = this.load();
          const previousGlobalSettings = this._clone(config.globalSettings || {});
          config.globalSettings = { ...previousGlobalSettings, historyRetention: String(retention || 'all') };
          await this._guardHosters(config, false);
          await this._commit(config);
          try {
            await this._writeHistoryFileAtomic(pruned);
          } catch (historyError) {
            config.globalSettings = previousGlobalSettings;
            try {
              await this._commit(config);
            } catch (rollbackError) {
              throw new AggregateError([historyError, rollbackError], 'Verlauf und Aufbewahrung konnten nicht konsistent gespeichert werden');
            }
            throw historyError;
          }
          return result;
        });
      });
    }
    return this._enqueueWrite(async () => {
      const config = this.load();
      const beforeBatches = config.history.length;
      const beforeRows = countHistoryRows(config.history);
      const pruned = applyHistoryRetention(config.history, retention, Date.now());
      const result = {
        removedBatches: beforeBatches - pruned.length,
        removedRows: beforeRows - countHistoryRows(pruned),
        keptBatches: pruned.length,
        keptRows: countHistoryRows(pruned)
      };
      if (dryRun) return result;
      config.history = pruned;
      if (config.globalSettings) config.globalSettings.historyRetention = String(retention || 'all');
      return this._commit(config).then(() => result);
    });
  }

  clearHistory() {
    if (this._historyMigrated) {
      return this._enqueueHistoryWrite(() => this._writeHistoryFileAtomic([]));
    }
    return this._enqueueWrite(async () => {
      const config = this.load();
      config.history = [];
      return this._commit(config);
    });
  }

  _clearRotationCursorsTimer() {
    if (this._rotationCursorsTimer) {
      clearTimeout(this._rotationCursorsTimer);
      this._rotationCursorsTimer = null;
    }
  }

  scheduleRotationCursorsSave(cursors, delayMs = 60_000, onError = null) {
    const normalized = (cursors && typeof cursors === 'object' && !Array.isArray(cursors)) ? this._clone(cursors) : {};
    this._pendingRotationCursors = normalized;
    this._rotationCursorsSeq += 1;
    if (this._cache) {
      this._cache.rotationCursors = this._clone(normalized);
    }
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 60_000;
    if (waitMs === 0) {
      this._clearRotationCursorsTimer();
      return this.flushRotationCursors({ durable: false }).catch(error => {
        if (typeof onError === 'function') onError(error);
      });
    }
    if (!this._rotationCursorsTimer) {
      this._rotationCursorsTimer = setTimeout(() => {
        this._rotationCursorsTimer = null;
        void this.flushRotationCursors({ durable: false }).catch(error => {
          if (typeof onError === 'function') onError(error);
        });
      }, waitMs);
      this._rotationCursorsTimer.unref?.();
    }
    return Promise.resolve();
  }

  flushRotationCursors(options = {}) {
    this._clearRotationCursorsTimer();
    const durable = options.durable === true;
    const hasPending = this._pendingRotationCursors !== null;
    const needsDurableSync = durable && this._rotationCursorsDurableSeq !== this._rotationCursorsSeq;
    if (!hasPending && !needsDurableSync) return Promise.resolve(false);
    const snapshot = hasPending
      ? this._clone(this._pendingRotationCursors)
      : this._clone(this.load().rotationCursors || {});
    const seq = this._rotationCursorsSeq;
    return this.saveRotationCursors(snapshot, {
      durable,
      allowDuringQuiesce: options.allowDuringQuiesce === true,
      _flushSeq: seq
    }).then(() => true);
  }

  saveRotationCursors(cursors, options = {}) {
    const normalized = (cursors && typeof cursors === 'object' && !Array.isArray(cursors)) ? this._clone(cursors) : {};
    const durable = options.durable === true;
    const flushSeq = Number.isInteger(options._flushSeq) ? options._flushSeq : null;
    if (flushSeq === null) {
      this._clearRotationCursorsTimer();
      this._pendingRotationCursors = null;
      this._rotationCursorsSeq += 1;
    }
    const targetSeq = flushSeq !== null ? flushSeq : this._rotationCursorsSeq;
    return this._enqueueWrite(async () => {
      const config = this.load();
      const latestCursors = this._pendingRotationCursors !== null
        ? this._clone(this._pendingRotationCursors)
        : normalized;
      const committedSeq = this._pendingRotationCursors !== null ? this._rotationCursorsSeq : targetSeq;
      config.rotationCursors = latestCursors;
      await this._guardHosters(config, false);
      await this._commit(config, {
        isRotationCursorCommit: true,
        skipFsync: !durable,
        skipBackup: !durable
      });
      if (durable) {
        this._rotationCursorsDurableSeq = Math.max(this._rotationCursorsDurableSeq, committedSeq);
      }
      if (this._rotationCursorsSeq === committedSeq) {
        this._pendingRotationCursors = null;
      }
    }, {
      coalesceKey: durable ? undefined : 'rotation-cursors',
      allowDuringQuiesce: options.allowDuringQuiesce === true
    });
  }
}

module.exports = ConfigStore;
module.exports.HOSTER_ACCOUNT_TEMPLATES = HOSTER_ACCOUNT_TEMPLATES;
module.exports.HOSTER_NAMES = HOSTER_NAMES;
module.exports.HOSTER_ADD_OPTIONS = HOSTER_ADD_OPTIONS;
module.exports.HISTORY_RETENTION_OPTIONS = HISTORY_RETENTION_OPTIONS;
module.exports.applyHistoryRetention = applyHistoryRetention;
module.exports.countHistoryRows = countHistoryRows;
module.exports.normalizeHosterSettingsEntry = normalizeHosterSettingsEntry;
