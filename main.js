const { monitorEventLoopDelay, PerformanceObserver } = require('perf_hooks');
const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme, Tray, Menu, nativeImage, powerMonitor, powerSaveBlocker, screen } = require('electron');
const { relaunchWithThreadpoolSize } = require('./lib/threadpool-relaunch');
const _hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!_hasSingleInstanceLock) {
  app.exit(0);
  return;
} else if (relaunchWithThreadpoolSize(app)) {
  app.exit(0);
  process.exit(0);
}
const PROCESS_START_MS = Date.now();
const { createStartupWindow, createStartupQuery, createStartupDiagnostics, summarizeStartupPixels, createNativeStartupLog } = require('./lib/startup-renderer');
const { healWindowsProcessPriority } = require('./lib/process-priority');
nativeTheme.themeSource = 'dark';
const path = require('path');
const os = require('os');
const net = require('node:net');
const dns = require('node:dns');
const { pathToFileURL } = require('node:url');
const fs = require('fs');
const { Agent: UndiciAgent, fetch: undiciFetch } = require('undici');
const startupDiagnostics = createStartupDiagnostics({
  fs, path, directory: app.getPath('userData'),
  metadata: { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, osRelease: require('os').release(), remoteSession: /^RDP-/i.test(process.env.SESSIONNAME || ''), packaged: app.isPackaged }
});
app.once('before-quit', () => startupDiagnostics.write('process-quit-requested'));
void healWindowsProcessPriority({
  onHealed: info => startupDiagnostics.write('process-priority-healed', info)
}).catch(() => {});
const ConfigStore = require('./lib/config-store');
const UploadManager = require('./lib/upload-manager');
const { createProgressBatch } = require('./lib/upload-progress');
const { createSourceFileCleanup, createCompletedSourceSelfHealer } = require('./lib/source-file-cleanup');
const { createEarlySourceCleanup } = require('./lib/early-source-cleanup');
const { normalizeFile: normalizeCleanupFile } = require('./lib/source-cleanup-policy');
const SourceDeleteJournal = require('./lib/source-delete-journal');
const hostersModule = require('./lib/hosters');
const { HOSTER_CONFIGS } = hostersModule;
const VidmolyUploader = require('./lib/vidmoly-upload');
const VoeUploader = require('./lib/voe-upload');
const DoodstreamUploader = require('./lib/doodstream-upload');
const { createDoodstreamOtpCoordinator, selectUploadAuth } = require('./lib/account-auth');
const { STORAGE_RECHECK_INTERVAL_MS, createAccountCooldownController, createAccountPicker, createStorageRecheck, selectFallbackAccount, isStorageExhaustedMessage } = require('./lib/account-rotation');
const ClouddropUploader = require('./lib/clouddrop-upload');
const clouddropLease = require('./lib/clouddrop-lease');
const { shutdownUploadWorkerPool, setUploadWorkerLogger } = require('./lib/upload-worker-host');
const megaDownloader = require('./lib/mega-downloader');
const { CloudLogSync } = require('./lib/cloud-log-sync');
const { checkForUpdate, prepareUpdate, verifyPreparedUpdate, launchVerifiedUpdate, launchPreparedUpdate, cleanupPreparedUpdate, sweepStaleUpdateDirs, abortUpdate, createUpdateAnnouncementState } = require('./lib/updater');
const backupCrypto = require('./lib/backup-crypto');
const { createOnlineBackupAsync, downloadOnlineBackup, downloadRecoveryPublicKey, normalizeOnlineBackupRetention } = require('./lib/online-backup');
const { createOnlineBackupKeyring } = require('./lib/online-backup-keyring');
const { createOnlineBackupManager } = require('./lib/online-backup-manager');
const { createPortableSettingsSnapshot, prepareImportedSettings } = require('./lib/settings-backup');
const { createSettingsImportGate } = require('./lib/settings-import-gate');
const FolderMonitor = require('./lib/folder-monitor');
const { walkFolderAsync } = require('./lib/file-discovery');
const { maybeRotateLogFile, maybeRotateLogFileAsync } = require('./lib/log-rotation');
const { hosterLogToFileEnabled } = require('./lib/log-policy');
const { formatUploadLogLine, iterateUploadLogEntries, summarizeBatchPlan, formatUploadPlanLogLine } = require('./lib/upload-log');
const { createInternalLogPathResolver, createInternalLogWriter, createUploadAuditWriter, createBufferedInternalLogFlusher, getLogOpenDirectory } = require('./lib/upload-audit');
const { selectOrphanTmps } = require('./lib/orphan-tmp');
const { sanitizeConfig, buildSupportBundleText, collectSecretValues, compileRedactor, applyPatternRedaction, redactLogText, valueScrub, collectFile, collectFileSnapshot, REDACTED } = require('./lib/support-bundle');
const webhookNotify = require('./lib/webhook-notify');
const { buildWebhookRequest, isAllAborted } = webhookNotify;
const stats = require('./lib/stats');
const { UploadStatistics } = require('./lib/upload-statistics');
const { createCollectors } = require('./lib/diagnostics-collectors');
const { buildSessionReport, buildSessionReportCsv } = require('./lib/session-report');
const { inspectImportEntries, inspectReadableImportPath } = require('./lib/import-preflight');
const { normalizeAutomationSettings, automationCompletionKey, createAutomationCompletionWriter, isPathWithinAutomationFolder, normalizeAutomationCompletion, normalizeAutomationDismissal } = require('./lib/automation-control');
const { McpService } = require('./lib/mcp-service');
const { createMcpApp } = require('./lib/mcp-app');
const { requiresMcpConfirmation } = require('./lib/mcp-tools');
const { McpAccessError } = require('./lib/mcp-access');
const { runtimePerformance } = require('./lib/performance-monitor');
const { RuntimeProfile } = require('./lib/runtime-profile');
const runtimeProfile = new RuntimeProfile();
const { SystemMetrics } = require('./lib/system-metrics');
const { parseMegaUrls, resolveMegaMetadata, redactMegaUrl } = require('./lib/mega-metadata');
const { MegaSmartProxyManager, parseProxyLine, parseProxyConfig } = require('./lib/mega-smart-proxy');
const { fetchByseAccountStorage, isByseStorageFull, clearByseStorageCache } = require('./lib/byse-account-storage');
const { getVoeStorageBytes, isVoeStorageFull } = require('./lib/voe-account-storage');
const { MegaStageCoordinator } = require('./lib/mega-stage-coordinator');
const {
  CloudDropBridgeClient,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  normalizeHosterList,
  resolveBridgeSelectedHosters,
  buildBridgeHosterLabels,
  normalizeCloudDropBridgeSettings,
  validateCloudDropBridgeBaseUrl,
  redactBridgeSecrets
} = require('./lib/clouddrop-bridge');
const systemMetrics = new SystemMetrics({ shouldCollect: () => mcpService?.active === true });
runtimePerformance.observeSyncFileOperations(fs);
const { McpUpdate } = require('./lib/mcp-update');
const SELF_GATED_IPC_CHANNELS = new Set([
  'cloud-log:status',
  'cloud-log:configure',
  'cloud-log:backfill',
  'clouddrop-bridge:status',
  'clouddrop-bridge:set-hosters',
  'clouddrop-bridge:test',
  'test-webhook',
  'online-backup:list-managed',
  'online-backup:create-managed',
  'online-backup:copy-managed',
  'online-backup:delete-managed',
  'online-backup:restore',
  'app:finish-close',
  'import-mega-proxy-file',
  'import-mdd-proxy-list',
  'cancel-mega-proxy-test',
  'test-mega-proxies',
  'mcp:status',
  'mcp:check',
  'mcp:configure',
  'mcp:rotate',
  'mcp:copy-code',
  'mcp:add-grant',
  'mcp:update-grant'
]);
const mcpLocalHandlers = new Map();
const mcpRawHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => {
  const guardedHandler = (event, ...args) => {
    if (!SELF_GATED_IPC_CHANNELS.has(channel) && !isTrustedOnlineBackupIpcEvent(event)) {
      throw new Error('ACCESS_DENIED');
    }
    return handler(event, ...args);
  };
  mcpLocalHandlers.set(channel, guardedHandler);
  return mcpRawHandle(channel, guardedHandler);
};
let mcpService = null;
const mcpRendererRequests = new Map();

const _eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
_eventLoopDelay.enable();
let _eldLastLog = 0;
let _eldLastResourcesLog = 0;
let _lastCpu = process.cpuUsage();
let _lastCpuT = Date.now();
let _gcCount = 0;
let _gcTotalMs = 0;
let _gcMaxMs = 0;
let _gcObserver = null;
try {
  _gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      _gcCount++;
      _gcTotalMs += entry.duration;
      if (entry.duration > _gcMaxMs) _gcMaxMs = entry.duration;
    }
  });
  _gcObserver.observe({ entryTypes: ['gc'] });
} catch {}

function _resetEventLoopDelayMetrics() {
  try { _eventLoopDelay.reset(); } catch {}
  _gcCount = 0;
  _gcTotalMs = 0;
  _gcMaxMs = 0;
  try { _lastCpu = process.cpuUsage(); } catch {}
  _lastCpuT = Date.now();
  _eldLastLog = Date.now();
}

const _perfOn = process.env.MHU_PERF !== '0';
let _lastIpcChannel = '';
let _driftInterval = null;
if (_perfOn) {
  let _driftTick = Date.now();
  _driftInterval = setInterval(() => {
    const now = Date.now();
    const drift = now - _driftTick - 100;
    _driftTick = now;
    if (drift >= 100) {
      try { logInfo(`main-longtask blocked=${drift}ms lastIpc=${_lastIpcChannel || '-'} gc=${_gcCount} gcMax=${_gcMaxMs.toFixed(0)}ms`); } catch {}
    }
  }, 100);
  _driftInterval.unref?.();

  const IPC_SLOW_MS = 50;
  const _ipcLog = (m) => { try { logInfo(m); } catch {} };
  const _rawHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => _rawHandle(channel, function (evt, ...args) {
    _lastIpcChannel = channel;
    const t0 = performance.now();
    let p;
    try { p = fn.call(this, evt, ...args); }
    catch (e) { _ipcLog(`ipc ${channel} sync-throw wall=${(performance.now() - t0).toFixed(0)}ms`); throw e; }
    const sync = performance.now() - t0;
    runtimePerformance.record(`ipc-sync.${channel.replace(/[^a-z0-9_.:-]/gi, '').toLowerCase()}`, sync);
    if (p && typeof p.then === 'function') {
      return Promise.resolve(p).finally(() => {
        const total = performance.now() - t0;
        runtimePerformance.record(`ipc.${channel.replace(/[^a-z0-9_.:-]/gi, '').toLowerCase()}`, total);
        if (total >= IPC_SLOW_MS) _ipcLog(`ipc ${channel} wall=${total.toFixed(0)}ms sync=${sync.toFixed(0)}ms`);
      });
    }
    runtimePerformance.record(`ipc.${channel.replace(/[^a-z0-9_.:-]/gi, '').toLowerCase()}`, sync);
    if (sync >= IPC_SLOW_MS) _ipcLog(`ipc ${channel} wall=${sync.toFixed(0)}ms sync`);
    return p;
  });
  const _rawOn = ipcMain.on.bind(ipcMain);
  ipcMain.on = (channel, fn) => _rawOn(channel, function (evt, ...args) {
    _lastIpcChannel = channel;
    const t0 = performance.now();
    try { return fn.call(this, evt, ...args); }
    finally { const dt = performance.now() - t0; if (dt >= IPC_SLOW_MS) _ipcLog(`ipc ${channel} wall=${dt.toFixed(0)}ms sync-on`); }
  });
}

let mainWindow;
let _uploadPowerSaveBlockerId = null;
const ALLOWED_SHUTDOWN_MODES = new Set(['nothing', 'sleep', 'shutdown', 'restart']);
let shutdownMode = 'nothing';
let shutdownTimer = null;
let closeFlushApproved = false;
let closeFlushRequested = false;
let closeHandshakeReady = false;
let closeFlushTimer = null;
let restartAfterClosePreparation = false;
let quitTeardownStarted = false;
let closePreparationAttempt = 0;
let closeQuiesceOwnerAttempt = null;
let lastRestoredCloseAttempt = null;
let closeFolderMonitorWasRunning = false;
let closeCloudDropBridgeWasRunning = false;
let cloudDropBridgeStarted = false;
let lastCloudDropBridgeLogKey = '';
let folderMonitorLifecycleGeneration = 0;
let folderMonitorRendererGeneration = 0;
let folderMonitorRendererReadyGeneration = null;
let folderMonitorStartupReconcile = null;
let preparedUpdate = null;
let updatePreparationPromise = null;
let updateQuitPending = false;
let preparedUpdateLaunchStarted = false;
let mcpUpdateHandoff = null;
let mcpUpdateResuming = false;
let updateCheckInterval = null;
const updateAnnouncementState = createUpdateAnnouncementState();
let _lastImportPath = null;
let dropTargetWindow = null;
let tray = null;
let _lastTrayTooltip = null;
let _cachedLogSettings = null;
const configStore = new ConfigStore(app);
const uploadStatistics = new UploadStatistics(path.join(app.getPath('userData'), 'upload-statistics.json'));
let statisticsReady;
let statisticsTimer;
const mcpUpdate = new McpUpdate({
  directory: app.getPath('userData'), version: () => app.getVersion(),
  canUpdate: () => mcpService?.capabilities().includes('updates') === true,
  supported: async () => app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE
    && await fs.promises.stat(path.join(path.dirname(process.execPath), 'Uninstall Multi-Hoster-Upload.exe')).then(stat => stat.isFile(), () => false),
  check: () => checkForUpdate({ forceRefresh: true }),
  prepare: (checkResult, progress) => {
    if (updatePreparationPromise || preparedUpdate || updateQuitPending) {
      throw new McpAccessError('UPDATE_BUSY');
    }
    return prepareUpdate(progress, { checkResult });
  },
  verify: verifyPreparedUpdate,
  park: async () => {
    const snapshot = await internalUpdateRenderer('update-park');
    const resume = { ...snapshot, monitorRunning: folderMonitor.running };
    return resume;
  },
  drain: async guard => {
    uploadManager?.finishAfterActive();
    await stopFolderMonitor();
    const deadline = Date.now() + 2 * 60 * 60 * 1000;
    for (;;) {
      if (!uploadManager && !activeUploadProducerTrackers.size) break;
      guard();
      if (Date.now() > deadline) throw new McpAccessError('UPDATE_DRAIN_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    await waitForConfigStoreWrites();
  },
  handoff: async prepared => {
    if (!closeHandshakeReady || updatePreparationPromise || preparedUpdate) throw new McpAccessError('UPDATE_BUSY');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (closeLaunchAttempt !== null) return;
        restoreClosePreparation(closePreparationAttempt);
        rejectPendingUpdate(new Error('Update close timeout'));
      }, MCP_UPDATE_CLOSE_TIMEOUT_MS);
      mcpUpdateHandoff = { resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } };
      preparedUpdate = prepared;
      updateQuitPending = true;
      if (!requestClosePreparation()) rejectPendingUpdate(new Error('Update close unavailable'));
    });
  },
  restore: async snapshot => {
    mcpUpdateResuming = true;
    try {
      if (snapshot?.wasUploading && !isAutomationPaused()) await internalUpdateRenderer('update-resume', snapshot);
      const settings = configStore.load().globalSettings?.folderMonitor;
      if (snapshot?.monitorRunning && settings?.enabled && !isAutomationPaused()) await startFolderMonitor(settings);
    } finally { mcpUpdateResuming = false; }
  }
});

function internalUpdateRenderer(action, args = {}) {
  return mcpRendererAction(action, args, { signal: new AbortController().signal, deadline: Date.now() + 120000, internalUpdate: true });
}
const cloudLogWrites = new Set();
let cloudLogSettingsCache = null;
const cloudLogSync = new CloudLogSync({
  directory: path.join(app.getPath('userData'), 'cloud-log-sync'),
  loadSettings: () => cloudLogSettingsCache || (cloudLogSettingsCache = configStore.load().globalSettings?.cloudLogSync || {}),
  saveSettings: async settings => {
    await configStore.saveCloudLogSettings(settings);
    cloudLogSettingsCache = settings;
  }
});
cloudLogSync.on('status', status => safeSend('cloud-log:status', status));
const CLOUDDROP_BRIDGE_HOSTER_ORDER = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
const pendingCloudDropBridgeEnqueues = new Map();

function redactBridgeMessage(value) {
  const text = String(value || '');
  if (!text) return '';
  const redacted = typeof redactBridgeSecrets === 'function' ? redactBridgeSecrets(text) : text;
  return redacted.replace(/(https?:\/\/mega\.nz\/[^\s#]+)#[^\s"'`<>]+/gi, '$1#[redacted]');
}

let _cachedRedactionProxyUrlInput = { url: '', proxies: '', legacy: '', urls: [] };
let _cachedMainRedactorRevision = null;
let _cachedMainRedactorFields = null;
let _cachedMainRedactor = null;

function _extractSecretFieldSnapshot(cfg) {
  const gs = cfg.globalSettings && typeof cfg.globalSettings === 'object' ? cfg.globalSettings : null;
  const mega = gs && gs.mega && typeof gs.mega === 'object' ? gs.mega : null;
  const out = [
    typeof gs?.webhookUrl === 'string' ? gs.webhookUrl : '',
    typeof gs?.cloudLogSync?.apiKey === 'string' ? gs.cloudLogSync.apiKey : '',
    typeof mega?.realDebridApiKey === 'string' ? mega.realDebridApiKey : '',
    typeof mega?.cloudDropBridge?.token === 'string' ? mega.cloudDropBridge.token : '',
    typeof mega?.customProxiesEnc === 'string' ? mega.customProxiesEnc : '',
    typeof mega?.customProxyUrlEnc === 'string' ? mega.customProxyUrlEnc : '',
    typeof mega?.smartProxyConfig === 'string' ? mega.smartProxyConfig : ''
  ];
  const hosters = cfg.hosters && typeof cfg.hosters === 'object' ? cfg.hosters : null;
  if (hosters) {
    for (const key of Object.keys(hosters)) {
      const list = hosters[key];
      if (!Array.isArray(list)) continue;
      for (const acc of list) {
        if (!acc || typeof acc !== 'object') continue;
        out.push(
          typeof acc.apiKey === 'string' ? acc.apiKey : '',
          typeof acc.password === 'string' ? acc.password : '',
          typeof acc.username === 'string' ? acc.username : ''
        );
      }
    }
  }
  return out;
}

function _sameFieldSnapshot(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getCachedMainSecretRedactor() {
  try {
    const cfg = configStore?._cache;
    if (!cfg || typeof cfg !== 'object') return null;
    const hasSecretRevision = typeof configStore?.getSecretRevision === 'function';
    const currentRevision = hasSecretRevision ? configStore.getSecretRevision() : null;
    if (hasSecretRevision) {
      if (_cachedMainRedactor && _cachedMainRedactorRevision === currentRevision) {
        return _cachedMainRedactor;
      }
    } else {
      const fields = _extractSecretFieldSnapshot(cfg);
      if (_cachedMainRedactor && _sameFieldSnapshot(fields, _cachedMainRedactorFields)) {
        return _cachedMainRedactor;
      }
      _cachedMainRedactorFields = fields;
    }
    const redactionConfig = {
      hosters: cfg.hosters,
      globalSettings: cfg.globalSettings
        ? {
            ...cfg.globalSettings,
            pendingQueue: null,
            uploadRecovery: null
          }
        : undefined
    };
    const secrets = collectSecretValues(redactionConfig);
    _cachedMainRedactor = compileRedactor(secrets, { keepUsername: false, redactPaths: false });
    _cachedMainRedactorRevision = currentRevision;
    return _cachedMainRedactor;
  } catch {
    return null;
  }
}

function getConfiguredProxyUrlsForRedaction() {
  try {
    const mega = configStore?._cache?.globalSettings?.mega;
    if (!mega || typeof mega !== 'object') return [];
    const url = typeof mega.customProxyUrlEnc === 'string' ? mega.customProxyUrlEnc : '';
    const proxies = typeof mega.customProxiesEnc === 'string' ? mega.customProxiesEnc : '';
    const legacy = typeof mega.smartProxyConfig === 'string' ? mega.smartProxyConfig : '';
    if (
      _cachedRedactionProxyUrlInput.url === url
      && _cachedRedactionProxyUrlInput.proxies === proxies
      && _cachedRedactionProxyUrlInput.legacy === legacy
    ) {
      return _cachedRedactionProxyUrlInput.urls;
    }
    const urls = [];
    const addUrl = (candidate) => {
      const clean = normalizeIncomingProxyUrl(candidate);
      if (clean && clean.length >= 8 && !urls.includes(clean)) urls.push(clean);
    };
    if (url) addUrl(url);
    for (const raw of [proxies, legacy]) {
      if (!raw || !/https?:\/\//i.test(raw)) continue;
      if (typeof parseProxyConfig === 'function') {
        const parsed = parseProxyConfig(raw);
        if (Array.isArray(parsed?.listUrls)) {
          for (const item of parsed.listUrls) addUrl(item);
        }
      }
    }
    _cachedRedactionProxyUrlInput = { url, proxies, legacy, urls };
    return urls;
  } catch {
    return [];
  }
}

function redactUploadManagerLogMessage(value, extraProxyUrls) {
  let raw = '';
  if (typeof value === 'string') {
    raw = value;
  } else if (value && typeof value === 'object') {
    const tag = value.tag ? `[${String(value.tag)}] ` : '';
    const msg = value.message ?? value.msg ?? '';
    if (msg) {
      raw = `${tag}${String(msg)}`;
    } else {
      try { raw = `${tag}${JSON.stringify(value)}`; } catch { raw = `${tag}${String(value)}`; }
    }
  } else if (value !== null && value !== undefined) {
    raw = String(value);
  }
  if (!raw) return '';
  const redactor = getCachedMainSecretRedactor();
  let text = redactor && typeof redactor.replaceSecrets === 'function'
    ? redactor.replaceSecrets(raw, REDACTED)
    : raw;
  const configuredUrls = getConfiguredProxyUrlsForRedaction();
  let proxyUrls = configuredUrls;
  if (Array.isArray(extraProxyUrls) && extraProxyUrls.length > 0) {
    proxyUrls = [...configuredUrls, ...extraProxyUrls];
  } else if (typeof extraProxyUrls === 'string' && extraProxyUrls.trim()) {
    proxyUrls = [...configuredUrls, extraProxyUrls.trim()];
  }
  for (const rawUrl of proxyUrls) {
    if (typeof rawUrl !== 'string') continue;
    const trimmed = rawUrl.trim();
    if (trimmed.length >= 8 && text.includes(trimmed)) {
      text = text.split(trimmed).join('<redacted-proxy-url>');
    }
    if (trimmed.startsWith('#')) {
      const stripped = trimmed.replace(/^#\s*/, '').trim();
      if (stripped.length >= 8 && text.includes(stripped)) {
        text = text.split(stripped).join('<redacted-proxy-url>');
      }
    }
  }
  text = text
    .replace(/(\/folder\/[A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)(\/file\/[A-Za-z0-9_-]+)/gi, '$1#<redacted>$3')
    .replace(/(\/(?:file|folder)\/[A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)/gi, '$1#<redacted>')
    .replace(/(mega:\/\/[^\s#]+)#[^\s"'`<>]+/gi, '$1#[redacted]')
    .replace(/(https?:\/\/mega\.(?:nz|co\.nz)\/[^\s#]+)#[^\s"'`<>]+/gi, '$1#[redacted]')
    .replace(/#!(?:F!)?([A-Za-z0-9_-]+)![A-Za-z0-9_-]+/g, '#!$1![redacted]');
  return applyPatternRedaction(text, { keepUsername: false, redactPaths: false });
}

function logCloudDropBridge(level, message, err) {
  const safeMsg = redactBridgeMessage(message);
  const safeErr = err ? ` :: ${redactBridgeMessage(err instanceof Error ? (err.message || String(err)) : String(err))}` : '';
  const tag = level ? `[CLOUDDROP-BRIDGE][${String(level).toUpperCase()}]` : '[CLOUDDROP-BRIDGE]';
  debugLog(`${tag} ${safeMsg}${safeErr}`);
}

function sendCloudDropBridgeNotice(payload) {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return false;
  return safeSend('clouddrop-bridge:notice', {
    jobId: String(payload?.jobId || ''),
    sourceLabel: redactBridgeMessage(String(payload?.sourceLabel || '').trim()),
    queuedCount: Number(payload?.queuedCount) || 0,
    duplicateCount: Number(payload?.duplicateCount) || 0,
    skippedCount: Number(payload?.skippedCount) || 0,
    errorCount: Number(payload?.errorCount) || 0,
    started: payload?.started === true,
    tone: typeof payload?.tone === 'string' ? payload.tone : 'info',
    error: payload?.error ? redactBridgeMessage(payload.error) : null
  });
}

function rejectPendingCloudDropBridgeEnqueues(reason) {
  if (pendingCloudDropBridgeEnqueues.size === 0) return;
  const err = new Error(reason || 'App-Fenster ist nicht verfügbar');
  for (const pending of Array.from(pendingCloudDropBridgeEnqueues.values())) {
    try { pending.reject(err); } catch {}
  }
  pendingCloudDropBridgeEnqueues.clear();
}

function startCloudDropBridgeWhenReady() {
  if (quitTeardownStarted || closeFlushRequested || !closeHandshakeReady) return;
  if (cloudDropBridgeStarted) return;
  cloudDropBridgeStarted = true;
  Promise.resolve(cloudDropBridge.start()).catch(error => {
    cloudDropBridgeStarted = false;
    logCloudDropBridge('error', 'start failed', error);
  });
}

function stopCloudDropBridge() {
  cloudDropBridgeStarted = false;
  try { cloudDropBridge.stop(); } catch {}
}

function reconfigureCloudDropBridge() {
  if (quitTeardownStarted || closeFlushRequested || !closeHandshakeReady) return;
  cloudDropBridgeStarted = true;
  try { cloudDropBridge.reconfigure(); } catch {}
}

function getCloudDropBridgeAvailableHosters(cfg) {
  const pools = buildAccountPools(cfg || { hosters: configStore.getHosters() });
  const poolKeys = Object.keys(pools).filter(h => h !== 'clouddrop.cc');
  const ordered = CLOUDDROP_BRIDGE_HOSTER_ORDER.filter(h => poolKeys.includes(h));
  for (const h of poolKeys) {
    if (!ordered.includes(h)) ordered.push(h);
  }
  return ordered;
}

function getCloudDropBridgeSettings(cfg) {
  const raw = cfg
    ? (cfg.globalSettings?.mega && typeof cfg.globalSettings.mega === 'object' ? cfg.globalSettings.mega.cloudDropBridge : null)
    : configStore.getCloudDropBridgeSettings();
  const rawBaseUrl = typeof raw?.baseUrl === 'string' ? raw.baseUrl : '';
  const normalized = normalizeCloudDropBridgeSettings(raw || {});
  const fallbackName = String(os.hostname() || '').trim().slice(0, 64) || 'MHU-Client';
  return {
    ...DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
    ...(normalized && typeof normalized === 'object' ? normalized : {}),
    rawBaseUrl,
    clientName: (normalized && typeof normalized.clientName === 'string' && normalized.clientName.trim())
      ? normalized.clientName.trim().slice(0, 64)
      : fallbackName
  };
}

function buildCloudDropBridgeHostersState(cfg) {
  const snapshot = cfg ? null : configStore.getCloudDropBridgeSnapshot();
  const activeHosters = getCloudDropBridgeAvailableHosters(cfg || { hosters: snapshot.hosters });
  const bridge = getCloudDropBridgeSettings(cfg || { globalSettings: { mega: { cloudDropBridge: snapshot.cloudDropBridge } } });
  const selectedHosters = resolveBridgeSelectedHosters(bridge.hosters, activeHosters);
  const hosterLabels = buildBridgeHosterLabels(activeHosters);
  const status = typeof cloudDropBridge !== 'undefined' && cloudDropBridge ? cloudDropBridge.getStatus() : null;
  return {
    activeHosters,
    selectedHosters,
    hosterLabels,
    hostersRev: Number(status?.hostersRev || 0),
    hostersUpdatedAt: bridge.hostersUpdatedAt || status?.hostersUpdatedAt || null
  };
}

function buildCloudDropBridgeStatusPayload(baseStatus) {
  const status = baseStatus || cloudDropBridge.getStatus();
  let hosterState = {
    activeHosters: [],
    selectedHosters: [],
    hosterLabels: {},
    hostersRev: Number(status?.hostersRev || 0),
    hostersUpdatedAt: status?.hostersUpdatedAt || null
  };
  try {
    hosterState = buildCloudDropBridgeHostersState();
  } catch {}
  return {
    ...status,
    activeHosters: hosterState.activeHosters,
    selectedHosters: hosterState.selectedHosters,
    hosterLabels: hosterState.hosterLabels,
    hostersRev: Number(status?.hostersRev ?? hosterState.hostersRev ?? 0),
    hostersUpdatedAt: hosterState.hostersUpdatedAt || status?.hostersUpdatedAt || null
  };
}

function emitCloudDropBridgeHostersUpdated(source = 'local', extra = {}) {
  const state = buildCloudDropBridgeHostersState();
  const payload = {
    activeHosters: state.activeHosters,
    selectedHosters: state.selectedHosters,
    hosterLabels: state.hosterLabels,
    hostersRev: extra.hostersRev !== undefined ? Number(extra.hostersRev) : state.hostersRev,
    hostersUpdatedAt: extra.hostersUpdatedAt !== undefined ? extra.hostersUpdatedAt : state.hostersUpdatedAt,
    source
  };
  safeSend('clouddrop-bridge:hosters-updated', payload);
  return payload;
}

const MEGA_DOWNLOAD_MODES = new Set(['auto', 'proxy-swarm', 'hybrid', 'direct-only']);
const MEGA_PROXY_FILE_MAX_BYTES = 5 * 1024 * 1024;
const PUBLIC_IP_CACHE_TTL_MS = 5 * 60 * 1000;
const MDD_PROXY_CACHE_TTL_MS = 5 * 1000;
let _cachedPublicIp = { ip: null, fetchedAt: 0 };
let _cachedMddProxyInfo = null;
let _activeMegaProxyTestController = null;
let _activeMegaResolveLinksController = null;

function normalizeMegaDownloadMode(value, smartProxyEnabled) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (MEGA_DOWNLOAD_MODES.has(normalized)) return normalized;
  }
  return smartProxyEnabled === false ? 'direct-only' : 'auto';
}

function resolveMegaProxySlots(src, existing) {
  const incomingSlots = src?.proxyMaxParallelSlots;
  if (incomingSlots !== null && incomingSlots !== undefined && !(typeof incomingSlots === 'string' && incomingSlots.trim() === '')) {
    return clampMegaInt(incomingSlots, 32, 4, 64);
  }
  const existingSlots = existing?.proxyMaxParallelSlots;
  if (existingSlots !== null && existingSlots !== undefined && !(typeof existingSlots === 'string' && existingSlots.trim() === '')) {
    return clampMegaInt(existingSlots, 32, 4, 64);
  }
  const legacyIncoming = Number(src?.proxyConcurrency);
  if (Number.isFinite(legacyIncoming) && legacyIncoming > 16) {
    return clampMegaInt(legacyIncoming, 32, 4, 64);
  }
  const legacyExisting = Number(existing?.proxyConcurrency);
  if (Number.isFinite(legacyExisting) && legacyExisting > 16) {
    return clampMegaInt(legacyExisting, 32, 4, 64);
  }
  return 32;
}

function normalizeProxyAction(action) {
  if (typeof action !== 'string') return '';
  const value = action.trim().toLowerCase();
  if (value === 'keep' || value === 'replace' || value === 'clear') return value;
  return '';
}

function normalizeIncomingProxyText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

function normalizeIncomingProxyUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
}

function extractProxyListUrlLine(trimmed) {
  if (typeof trimmed !== 'string' || !trimmed) return '';
  if (/^#\s*https?:\/\//i.test(trimmed)) {
    const candidate = trimmed.replace(/^#\s*/, '').trim();
    if (!candidate || /\s/.test(candidate)) return '';
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return candidate;
      }
    } catch {}
    return '';
  }
  if (/^https?:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hasPath = Boolean(parsed.pathname && parsed.pathname !== '/');
      const hasQuery = Boolean(parsed.search);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname && (hasPath || hasQuery)) {
        return trimmed;
      }
    } catch {}
  }
  return '';
}

function extractLegacyProxyListUrl(rawConfig) {
  if (typeof rawConfig !== 'string' || !rawConfig.trim()) return '';
  if (typeof parseProxyConfig === 'function') {
    const parsed = parseProxyConfig(rawConfig);
    if (Array.isArray(parsed?.listUrls) && parsed.listUrls.length > 0) {
      return String(parsed.listUrls[0] || '').trim();
    }
  }
  const lines = rawConfig.replace(/^\uFEFF/, '').split(/[\r\n]+/);
  for (const line of lines) {
    const found = extractProxyListUrlLine(line.trim());
    if (found) return found;
  }
  return '';
}

function maskProxyListUrl(rawUrl) {
  const cleaned = normalizeIncomingProxyUrl(rawUrl);
  if (!cleaned) return { hasUrl: false, host: '', masked: '' };
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const host = parsed.host || '';
      if (host) {
        return {
          hasUrl: true,
          host,
          masked: `${parsed.protocol}//${host}/<redacted>`
        };
      }
    }
  } catch {}
  return { hasUrl: true, host: '', masked: '<redacted>' };
}

function summarizeProxyText(rawText) {
  const protocols = { http: 0, https: 0, socks5: 0 };
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { validCount: 0, listUrlCount: 0, listUrls: [], invalidCount: 0, hasAuth: false, protocols, normalizedText: '' };
  }
  const lines = rawText.replace(/^\uFEFF/, '').split(/[\r\n]+/);
  const seenKeys = new Set();
  const seenListUrls = new Set();
  const validLines = [];
  const listUrls = [];
  const normalizedLines = [];
  let invalidCount = 0;
  let hasAuth = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const listUrl = extractProxyListUrlLine(trimmed);
    if (listUrl) {
      if (!seenListUrls.has(listUrl)) {
        seenListUrls.add(listUrl);
        listUrls.push(listUrl);
        normalizedLines.push(`#${listUrl}`);
      }
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    const parsed = parseProxyLine(trimmed);
    if (!parsed) {
      invalidCount += 1;
      continue;
    }
    if (seenKeys.has(parsed.key)) continue;
    seenKeys.add(parsed.key);
    validLines.push(trimmed);
    normalizedLines.push(trimmed);
    if (parsed.protocol === 'https') protocols.https += 1;
    else if (parsed.protocol === 'socks5') protocols.socks5 += 1;
    else protocols.http += 1;
    if (parsed.username || parsed.password) hasAuth = true;
  }
  return {
    validCount: validLines.length,
    listUrlCount: listUrls.length,
    listUrls,
    invalidCount,
    hasAuth,
    protocols,
    normalizedText: normalizedLines.join('\n')
  };
}

function getMddProxyListPath() {
  let appDataDir = process.env.APPDATA || '';
  if (!appDataDir) {
    try { appDataDir = app.getPath('appData'); } catch { appDataDir = ''; }
  }
  if (!appDataDir) return '';
  return path.join(appDataDir, 'Multi-Debrid-Downloader', 'runtime', 'proxy-list-online-backup.txt');
}

let _mddProxyRefreshInFlight = null;

function _refreshMddProxyInfoAsync() {
  const filePath = getMddProxyListPath();
  if (!filePath) return Promise.resolve({ detected: false, count: 0 });
  if (_mddProxyRefreshInFlight) return _mddProxyRefreshInFlight;
  const now = Date.now();
  _mddProxyRefreshInFlight = (async () => {
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      _cachedMddProxyInfo = { filePath, mtimeMs: 0, size: 0, checkedAt: Date.now(), detected: false, count: 0 };
      return { detected: false, count: 0 };
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MEGA_PROXY_FILE_MAX_BYTES) {
      _cachedMddProxyInfo = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: Date.now(), detected: false, count: 0 };
      return { detected: false, count: 0 };
    }
    if (_cachedMddProxyInfo && _cachedMddProxyInfo.filePath === filePath && _cachedMddProxyInfo.mtimeMs === stat.mtimeMs && _cachedMddProxyInfo.size === stat.size) {
      _cachedMddProxyInfo.checkedAt = now;
      return { detected: _cachedMddProxyInfo.detected, count: _cachedMddProxyInfo.count };
    }
    try {
      const rawText = await fs.promises.readFile(filePath, 'utf8');
      const summary = summarizeProxyText(rawText);
      const count = summary.validCount > 0 ? summary.validCount : summary.listUrlCount;
      const detected = count > 0;
      _cachedMddProxyInfo = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: Date.now(), detected, count };
      return { detected, count };
    } catch {
      _cachedMddProxyInfo = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: Date.now(), detected: false, count: 0 };
      return { detected: false, count: 0 };
    }
  })().finally(() => {
    _mddProxyRefreshInFlight = null;
  });
  return _mddProxyRefreshInFlight;
}

function inspectMddProxyListSync() {
  const filePath = getMddProxyListPath();
  if (!filePath) return { detected: false, count: 0 };
  const now = Date.now();
  if (_cachedMddProxyInfo && _cachedMddProxyInfo.filePath === filePath) {
    if ((now - _cachedMddProxyInfo.checkedAt) >= MDD_PROXY_CACHE_TTL_MS) {
      void _refreshMddProxyInfoAsync();
    }
    return { detected: _cachedMddProxyInfo.detected, count: _cachedMddProxyInfo.count };
  }
  void _refreshMddProxyInfoAsync();
  return { detected: false, count: 0 };
}

function getUrlOriginSafe(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return new URL(value.trim()).origin;
  } catch {
    return '';
  }
}

function validateIncomingCloudDropBridgeBaseUrl(incomingMega) {
  if (!incomingMega || typeof incomingMega !== 'object') return { ok: true };
  const bridge = incomingMega.cloudDropBridge;
  if (!bridge || typeof bridge !== 'object') return { ok: true };
  if (!Object.prototype.hasOwnProperty.call(bridge, 'baseUrl')) return { ok: true };
  if (bridge.baseUrl === undefined || bridge.baseUrl === null) return { ok: true };
  if (typeof bridge.baseUrl === 'string' && bridge.baseUrl.trim() === '') return { ok: true };
  const validated = validateCloudDropBridgeBaseUrl(bridge.baseUrl);
  if (!validated) {
    return { ok: false, error: 'Ungültige CloudDrop-Server-URL' };
  }
  return { ok: true, baseUrl: validated };
}

function prepareIncomingMegaBridgeSettings(incomingMega, existingMega) {
  if (!incomingMega || typeof incomingMega !== 'object') return incomingMega;
  const existingBridge = normalizeCloudDropBridgeSettings((existingMega && existingMega.cloudDropBridge) || {});
  const incomingBridge = incomingMega.cloudDropBridge && typeof incomingMega.cloudDropBridge === 'object'
    ? incomingMega.cloudDropBridge
    : null;
  if (!incomingBridge && incomingMega.clearCloudDropBridgeToken !== true) {
    return { ...incomingMega, cloudDropBridge: existingBridge };
  }
  const explicitClearToken = incomingMega.clearCloudDropBridgeToken === true || incomingBridge?.clearToken === true;
  const rawToken = typeof incomingBridge?.token === 'string' ? incomingBridge.token.trim() : '';
  const candidateBaseUrl = incomingBridge?.baseUrl !== undefined
    ? (validateCloudDropBridgeBaseUrl(incomingBridge.baseUrl) || existingBridge.baseUrl)
    : existingBridge.baseUrl;
  const originChanged = Boolean(
    existingBridge.baseUrl
    && candidateBaseUrl
    && getUrlOriginSafe(candidateBaseUrl) !== getUrlOriginSafe(existingBridge.baseUrl)
  );
  const clearToken = explicitClearToken || (originChanged && !rawToken);
  const existingUpdatedMs = existingBridge.hostersUpdatedAt ? Date.parse(existingBridge.hostersUpdatedAt) : NaN;
  const incomingUpdatedMs = typeof incomingBridge?.hostersUpdatedAt === 'string'
    ? Date.parse(incomingBridge.hostersUpdatedAt)
    : NaN;
  const acceptIncomingHosters = Array.isArray(incomingBridge?.hosters) && (
    (Number.isFinite(incomingUpdatedMs) && (!Number.isFinite(existingUpdatedMs) || incomingUpdatedMs > existingUpdatedMs))
    || (!Number.isFinite(existingUpdatedMs) && existingBridge.hosters.length === 0 && incomingBridge.hosters.length > 0)
  );
  const bridgePatch = {
    ...(incomingBridge || {}),
    clearToken,
    token: clearToken ? '' : (rawToken || existingBridge.token || '')
  };
  if (!acceptIncomingHosters) {
    bridgePatch.hosters = existingBridge.hosters;
    bridgePatch.hostersUpdatedAt = existingBridge.hostersUpdatedAt;
  }
  const mergedBridge = normalizeCloudDropBridgeSettings(bridgePatch, existingBridge);
  return {
    ...incomingMega,
    clearCloudDropBridgeToken: clearToken,
    cloudDropBridge: {
      ...mergedBridge,
      clearToken
    }
  };
}

function validateIncomingMegaProxyReplacement(incomingMega) {
  if (!incomingMega || typeof incomingMega !== 'object') return { ok: true };
  const proxiesAction = normalizeProxyAction(incomingMega.customProxiesAction);
  if (proxiesAction === 'replace') {
    const rawReplacement = typeof incomingMega.customProxiesInput === 'string'
      ? incomingMega.customProxiesInput
      : (typeof incomingMega.customProxiesEnc === 'string' ? incomingMega.customProxiesEnc : '');
    const normalized = normalizeIncomingProxyText(rawReplacement);
    if (normalized) {
      const summary = summarizeProxyText(normalized);
      if (summary.validCount === 0 && summary.listUrlCount === 0) {
        return {
          ok: false,
          code: 'INVALID_PROXY_LIST',
          invalidCount: summary.invalidCount,
          error: 'Keine gültigen Proxy-Einträge erkannt. Gespeicherte Proxy-Liste wurde nicht überschrieben.'
        };
      }
    }
  }
  const urlAction = normalizeProxyAction(incomingMega.customProxyUrlAction);
  const shouldCheckUrl = urlAction === 'replace'
    || (urlAction === '' && incomingMega.clearCustomProxyUrl !== true && typeof incomingMega.customProxyUrlInput === 'string' && incomingMega.customProxyUrlInput.trim().length > 0);
  if (shouldCheckUrl) {
    const rawUrlReplacement = typeof incomingMega.customProxyUrlInput === 'string'
      ? incomingMega.customProxyUrlInput
      : (typeof incomingMega.customProxyUrlEnc === 'string' ? incomingMega.customProxyUrlEnc : '');
    const normalizedUrl = normalizeIncomingProxyUrl(rawUrlReplacement);
    if (normalizedUrl) {
      let validUrl = false;
      if (!/\s/.test(normalizedUrl)) {
        try {
          const parsed = new URL(normalizedUrl);
          validUrl = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
        } catch {}
      }
      if (!validUrl) {
        return {
          ok: false,
          code: 'INVALID_PROXY_URL',
          error: 'Ungültige Proxy-Listen-URL (nur http:// oder https:// erlaubt).'
        };
      }
    }
  }
  return { ok: true };
}

function prepareIncomingMegaSettings(incomingMega, existingMega, options = {}) {
  const existing = existingMega && typeof existingMega === 'object' ? existingMega : {};
  const basePrepared = prepareIncomingMegaBridgeSettings(incomingMega, existing);
  if (!basePrepared || typeof basePrepared !== 'object') return basePrepared;

  const src = { ...basePrepared };
  const existingCustomProxies = typeof existing.customProxiesEnc === 'string' ? existing.customProxiesEnc : '';
  const existingCustomProxyUrl = typeof existing.customProxyUrlEnc === 'string' ? existing.customProxyUrlEnc : '';
  const existingLegacyConfig = typeof existing.smartProxyConfig === 'string' ? existing.smartProxyConfig : '';

  const proxiesAction = normalizeProxyAction(src.customProxiesAction);
  let customProxiesEnc = existingCustomProxies;
  let clearCustomProxies = false;
  let proxiesChangedExplicitly = false;
  if (proxiesAction === 'clear') {
    customProxiesEnc = '';
    clearCustomProxies = true;
    proxiesChangedExplicitly = true;
  } else if (proxiesAction === 'replace') {
    if (options.allowInvalidProxyReplacement !== true) {
      const check = validateIncomingMegaProxyReplacement(src);
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = check.code;
        err.invalidCount = check.invalidCount;
        throw err;
      }
    }
    const rawReplacement = typeof src.customProxiesInput === 'string'
      ? src.customProxiesInput
      : (typeof src.customProxiesEnc === 'string' ? src.customProxiesEnc : '');
    customProxiesEnc = normalizeIncomingProxyText(rawReplacement);
    clearCustomProxies = customProxiesEnc.length === 0;
    proxiesChangedExplicitly = true;
  } else if (proxiesAction === 'keep') {
    customProxiesEnc = existingCustomProxies;
  } else if (src.clearCustomProxies === true) {
    customProxiesEnc = '';
    clearCustomProxies = true;
    proxiesChangedExplicitly = true;
  } else if (typeof src.customProxiesInput === 'string' && src.customProxiesInput.trim().length > 0) {
    customProxiesEnc = normalizeIncomingProxyText(src.customProxiesInput);
    proxiesChangedExplicitly = true;
  } else if (typeof src.customProxiesEnc === 'string' && src.customProxiesEnc.trim().length > 0) {
    customProxiesEnc = normalizeIncomingProxyText(src.customProxiesEnc);
    proxiesChangedExplicitly = true;
  }

  const urlAction = normalizeProxyAction(src.customProxyUrlAction);
  let customProxyUrlEnc = existingCustomProxyUrl;
  let clearCustomProxyUrl = false;
  let urlChangedExplicitly = false;
  if (urlAction === 'clear') {
    customProxyUrlEnc = '';
    clearCustomProxyUrl = true;
    urlChangedExplicitly = true;
  } else if (urlAction === 'replace') {
    if (options.allowInvalidProxyReplacement !== true) {
      const check = validateIncomingMegaProxyReplacement(src);
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = check.code;
        throw err;
      }
    }
    const rawReplacement = typeof src.customProxyUrlInput === 'string'
      ? src.customProxyUrlInput
      : (typeof src.customProxyUrlEnc === 'string' ? src.customProxyUrlEnc : '');
    customProxyUrlEnc = normalizeIncomingProxyUrl(rawReplacement);
    clearCustomProxyUrl = customProxyUrlEnc.length === 0;
    urlChangedExplicitly = true;
  } else if (urlAction === 'keep') {
    customProxyUrlEnc = existingCustomProxyUrl;
  } else if (src.clearCustomProxyUrl === true) {
    customProxyUrlEnc = '';
    clearCustomProxyUrl = true;
    urlChangedExplicitly = true;
  } else if (typeof src.customProxyUrlInput === 'string' && src.customProxyUrlInput.trim().length > 0) {
    customProxyUrlEnc = normalizeIncomingProxyUrl(src.customProxyUrlInput);
    urlChangedExplicitly = true;
  } else if (typeof src.customProxyUrlEnc === 'string' && src.customProxyUrlEnc.trim().length > 0) {
    customProxyUrlEnc = normalizeIncomingProxyUrl(src.customProxyUrlEnc);
    urlChangedExplicitly = true;
  }

  const downloadMode = normalizeMegaDownloadMode(
    src.downloadMode !== undefined ? src.downloadMode : existing.downloadMode,
    src.smartProxyEnabled !== undefined ? src.smartProxyEnabled : existing.smartProxyEnabled
  );
  const proxyMaxParallelSlots = resolveMegaProxySlots(src, existing);
  const proxyUrlRefreshMinutes = clampMegaInt(
    src.proxyUrlRefreshMinutes !== undefined ? src.proxyUrlRefreshMinutes : existing.proxyUrlRefreshMinutes,
    15,
    5,
    1440
  );
  const usePublicProxyFallback = src.usePublicProxyFallback !== undefined
    ? src.usePublicProxyFallback !== false
    : existing.usePublicProxyFallback !== false;
  const proxyAutoImportMdd = src.proxyAutoImportMdd !== undefined
    ? src.proxyAutoImportMdd === true
    : existing.proxyAutoImportMdd === true;
  const maxActiveMegaDownloads = clampMegaInt(
    src.maxActiveMegaDownloads !== undefined ? src.maxActiveMegaDownloads : existing.maxActiveMegaDownloads,
    2,
    1,
    24
  );

  const smartProxyConfig = (proxiesChangedExplicitly || urlChangedExplicitly || customProxiesEnc || customProxyUrlEnc)
    ? ''
    : existingLegacyConfig;

  delete src.customProxiesAction;
  delete src.customProxiesInput;
  delete src.customProxyUrlAction;
  delete src.customProxyUrlInput;
  delete src.customProxyCount;
  delete src.customProxiesCount;
  delete src.hasCustomProxies;
  delete src.customProxiesListUrlCount;
  delete src.customProxiesHasAuth;
  delete src.customProxiesProtocols;
  delete src.hasCustomProxyUrl;
  delete src.customProxyUrlMasked;
  delete src.customProxyUrlHost;
  delete src.mddProxyListDetected;
  delete src.hasMddProxyList;
  delete src.mddProxyListCount;
  delete src.realDebridEnabled;
  delete src.hasRealDebridApiKey;

  return {
    ...src,
    downloadMode,
    smartProxyEnabled: downloadMode !== 'direct-only',
    proxyMaxParallelSlots,
    proxyConcurrency: proxyMaxParallelSlots,
    proxyUrlRefreshMinutes,
    usePublicProxyFallback,
    proxyAutoImportMdd,
    maxActiveMegaDownloads,
    customProxiesEnc,
    clearCustomProxies,
    customProxyUrlEnc,
    clearCustomProxyUrl,
    smartProxyConfig
  };
}

function hasMegaProxyConfigChanged(prevMega, nextMega) {
  const prev = prevMega && typeof prevMega === 'object' ? prevMega : {};
  const next = nextMega && typeof nextMega === 'object' ? nextMega : {};
  const prevMode = normalizeMegaDownloadMode(prev.downloadMode, prev.smartProxyEnabled);
  const nextMode = normalizeMegaDownloadMode(next.downloadMode, next.smartProxyEnabled);
  return prevMode !== nextMode
    || (prev.customProxiesEnc || '') !== (next.customProxiesEnc || '')
    || (prev.customProxyUrlEnc || '') !== (next.customProxyUrlEnc || '')
    || (prev.smartProxyConfig || '') !== (next.smartProxyConfig || '')
    || clampMegaInt(prev.proxyUrlRefreshMinutes, 15, 5, 1440) !== clampMegaInt(next.proxyUrlRefreshMinutes, 15, 5, 1440)
    || (prev.usePublicProxyFallback !== false) !== (next.usePublicProxyFallback !== false)
    || resolveMegaProxySlots(prev, null) !== resolveMegaProxySlots(next, null);
}

let sharedMegaSmartProxyManager = null;
let sharedMegaSmartProxyConfigKey = '';
const _retiredMegaProxyManagers = new Set();

function _closeMegaProxyManagerHard(mgr) {
  if (!mgr) return Promise.resolve();
  try {
    if (typeof mgr.destroy === 'function') {
      return Promise.resolve(mgr.destroy()).catch(() => {});
    }
    if (typeof mgr.close === 'function') {
      return Promise.resolve(mgr.close()).catch(() => {});
    }
  } catch {}
  return Promise.resolve();
}

function flushRetiredMegaProxyManagers({ forceClose = false } = {}) {
  const pending = [];
  for (const mgr of Array.from(_retiredMegaProxyManagers)) {
    if (!forceClose && typeof mgr.retire === 'function') continue;
    _retiredMegaProxyManagers.delete(mgr);
    pending.push(_closeMegaProxyManagerHard(mgr));
  }
  return Promise.all(pending);
}

function getMegaProxyConfigKey(mega) {
  const cfg = mega && typeof mega === 'object' ? mega : {};
  const downloadMode = normalizeMegaDownloadMode(cfg.downloadMode, cfg.smartProxyEnabled);
  return JSON.stringify({
    downloadMode,
    smartProxyEnabled: downloadMode !== 'direct-only',
    customProxiesEnc: typeof cfg.customProxiesEnc === 'string' ? cfg.customProxiesEnc : '',
    customProxyUrlEnc: typeof cfg.customProxyUrlEnc === 'string' ? cfg.customProxyUrlEnc : '',
    smartProxyConfig: typeof cfg.smartProxyConfig === 'string' ? cfg.smartProxyConfig : '',
    proxyUrlRefreshMinutes: clampMegaInt(cfg.proxyUrlRefreshMinutes, 15, 5, 1440),
    usePublicProxyFallback: cfg.usePublicProxyFallback !== false,
    proxyMaxParallelSlots: resolveMegaProxySlots(cfg, null)
  });
}

function destroySharedMegaProxyManager(options = {}) {
  const forceClose = options && options.forceClose === true;
  const stale = sharedMegaSmartProxyManager;
  sharedMegaSmartProxyManager = null;
  sharedMegaSmartProxyConfigKey = '';
  if (forceClose) {
    const tasks = [];
    if (stale) {
      _retiredMegaProxyManagers.delete(stale);
      tasks.push(_closeMegaProxyManagerHard(stale));
    }
    tasks.push(flushRetiredMegaProxyManagers({ forceClose: true }));
    return Promise.all(tasks);
  }
  if (!stale) return Promise.resolve();
  if (typeof stale.retire === 'function') {
    _retiredMegaProxyManagers.add(stale);
    try {
      return Promise.resolve(stale.retire())
        .catch(() => {})
        .finally(() => {
          if (stale._closed === true) _retiredMegaProxyManagers.delete(stale);
        });
    } catch {
      return Promise.resolve();
    }
  }
  if (uploadManager && uploadManager.running) {
    if (stale._autoRefreshTimer) {
      try { clearInterval(stale._autoRefreshTimer); } catch {}
      stale._autoRefreshTimer = null;
    }
    _retiredMegaProxyManagers.add(stale);
    return Promise.resolve();
  }
  return _closeMegaProxyManagerHard(stale);
}

function getOrCreateSharedMegaProxyManager(megaCfg) {
  const cfg = megaCfg && typeof megaCfg === 'object' ? megaCfg : {};
  const downloadMode = normalizeMegaDownloadMode(cfg.downloadMode, cfg.smartProxyEnabled);
  const smartProxyEnabled = downloadMode !== 'direct-only';
  if (!smartProxyEnabled) {
    if (sharedMegaSmartProxyManager) {
      void destroySharedMegaProxyManager();
    }
    return null;
  }
  const nextKey = getMegaProxyConfigKey(cfg);
  if (sharedMegaSmartProxyManager && sharedMegaSmartProxyConfigKey === nextKey) {
    return sharedMegaSmartProxyManager;
  }
  if (sharedMegaSmartProxyManager) {
    void destroySharedMegaProxyManager();
  }
  const proxyMaxParallelSlots = resolveMegaProxySlots(cfg, null);
  sharedMegaSmartProxyManager = new MegaSmartProxyManager({
    customProxies: typeof cfg.customProxiesEnc === 'string' ? cfg.customProxiesEnc : '',
    customProxyUrl: typeof cfg.customProxyUrlEnc === 'string' ? cfg.customProxyUrlEnc : '',
    proxyUrlRefreshMinutes: clampMegaInt(cfg.proxyUrlRefreshMinutes, 15, 5, 1440),
    usePublicProxyFallback: cfg.usePublicProxyFallback !== false,
    rawProxyConfig: typeof cfg.smartProxyConfig === 'string' ? cfg.smartProxyConfig : '',
    prewarmTargetHealthy: Math.max(16, Math.min(64, proxyMaxParallelSlots))
  });
  sharedMegaSmartProxyConfigKey = nextKey;
  return sharedMegaSmartProxyManager;
}

function notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal) {
  const proxyChanged = hasMegaProxyConfigChanged(prevMega, nextGlobal?.mega);
  if (proxyChanged) {
    void destroySharedMegaProxyManager();
  }
  if (!uploadManager) return;
  try {
    uploadManager.updateSettings(null, nextGlobal);
  } catch (error) {
    debugLog(`mega settings runtime update failed: ${error.message}`);
  }
  if (!proxyChanged) return;
  try {
    const replacement = getOrCreateSharedMegaProxyManager(nextGlobal?.mega);
    if (uploadManager._megaOptions) {
      uploadManager._megaOptions.proxyManager = replacement;
    }
    if (uploadManager._megaProxyManager && !uploadManager._ownsMegaProxyManager) {
      uploadManager._megaProxyManager = null;
      uploadManager._megaProxyConfigKey = '';
    } else if (typeof uploadManager.invalidateMegaProxyManager === 'function') {
      uploadManager.invalidateMegaProxyManager();
    } else if (typeof uploadManager.resetMegaProxyManager === 'function') {
      uploadManager.resetMegaProxyManager();
    } else if (uploadManager._megaProxyManager && uploadManager._ownsMegaProxyManager) {
      const stale = uploadManager._megaProxyManager;
      uploadManager._megaProxyManager = null;
      uploadManager._ownsMegaProxyManager = false;
      uploadManager._megaProxyConfigKey = '';
      if (typeof stale.retire === 'function') {
        _retiredMegaProxyManagers.add(stale);
        void Promise.resolve(stale.retire()).catch(() => {}).finally(() => {
          if (stale._closed === true) _retiredMegaProxyManagers.delete(stale);
        });
      } else if (typeof uploadManager._closeProxyManagerSafe === 'function') {
        void uploadManager._closeProxyManagerSafe(stale);
      } else if (typeof stale.destroy === 'function') {
        void Promise.resolve(stale.destroy()).catch(() => {});
      } else if (typeof stale.close === 'function') {
        void Promise.resolve(stale.close()).catch(() => {});
      }
    }
  } catch (error) {
    debugLog(`mega proxy manager invalidation failed: ${error.message}`);
  }
}

async function resolveServerPublicIp(parentSignal) {
  const now = Date.now();
  if (_cachedPublicIp.ip && (now - _cachedPublicIp.fetchedAt) < PUBLIC_IP_CACHE_TTL_MS) {
    return _cachedPublicIp.ip;
  }
  const endpoints = [
    { url: 'https://api.ipify.org?format=json', json: true },
    { url: 'https://icanhazip.com', json: false }
  ];
  for (const endpoint of endpoints) {
    if (parentSignal?.aborted) return _cachedPublicIp.ip || null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    const onParentAbort = () => ctl.abort();
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const res = await fetch(endpoint.url, {
        method: 'GET',
        headers: { accept: endpoint.json ? 'application/json' : 'text/plain' },
        signal: ctl.signal
      });
      if (!res.ok) continue;
      let candidate = '';
      if (endpoint.json) {
        const body = await res.json();
        candidate = typeof body?.ip === 'string' ? body.ip.trim() : '';
      } else {
        candidate = (await res.text()).trim();
      }
      if (candidate && net.isIP(candidate) > 0) {
        _cachedPublicIp = { ip: candidate, fetchedAt: Date.now() };
        return candidate;
      }
    } catch {
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }
  return _cachedPublicIp.ip || null;
}

async function waitForCloudDropBridgeRendererReady(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && closeHandshakeReady) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && closeHandshakeReady);
}

async function dispatchCloudDropBridgeEnqueue(payload, timeoutMs = 60000) {
  const ready = await waitForCloudDropBridgeRendererReady(15000);
  if (!ready) throw new Error('App-Oberfläche ist noch nicht bereit');
  const requestId = require('node:crypto').randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCloudDropBridgeEnqueues.delete(requestId);
      reject(new Error('Zeitüberschreitung beim Übernehmen in die Warteschlange'));
    }, timeoutMs);
    pendingCloudDropBridgeEnqueues.set(requestId, {
      resolve(reply) {
        clearTimeout(timer);
        pendingCloudDropBridgeEnqueues.delete(requestId);
        resolve(reply);
      },
      reject(err) {
        clearTimeout(timer);
        pendingCloudDropBridgeEnqueues.delete(requestId);
        reject(err);
      }
    });
    if (!safeSend('clouddrop-bridge:enqueue', { requestId, ...payload })) {
      clearTimeout(timer);
      pendingCloudDropBridgeEnqueues.delete(requestId);
      reject(new Error('App-Fenster ist nicht verfügbar'));
    }
  });
}

function sanitizeBridgeDetails(entries, allowCloudDrop = false) {
  if (!Array.isArray(entries)) return [];
  return entries.map(entry => {
    const item = {
      filename: redactBridgeMessage(typeof entry?.filename === 'string' ? entry.filename : ''),
      outcome: typeof entry?.outcome === 'string' ? entry.outcome : 'unknown',
      hosters: Array.isArray(entry?.hosters)
        ? entry.hosters.filter(h => typeof h === 'string' && (allowCloudDrop || h !== 'clouddrop.cc'))
        : []
    };
    if (typeof entry?.reason === 'string' && entry.reason.trim()) {
      item.reason = redactBridgeMessage(entry.reason.trim());
    }
    return item;
  });
}

async function handleCloudDropBridgeJob(job) {
  const jobId = typeof job?.jobId === 'string' ? job.jobId : '';
  const sourceLabel = String(job?.sourceLabel || '').trim();
  const rawFiles = Array.isArray(job?.files) ? job.files : [];
  const bridgeSettings = getCloudDropBridgeSettings();
  const effectiveSkipDuplicates = typeof job?.skipDuplicates === 'boolean'
    ? job.skipDuplicates
    : (bridgeSettings.skipDuplicates === true);
  const effectiveAutoStart = typeof job?.autoStart === 'boolean'
    ? job.autoStart
    : (bridgeSettings.autoStart !== false);

  logCloudDropBridge(
    'info',
    `job received jobId=${jobId || '-'} source="${sourceLabel}" inputCount=${rawFiles.length} autoStart=${effectiveAutoStart} skipDuplicates=${effectiveSkipDuplicates}`
  );

  try {
    const cfg = configStore.load();
    const availableHosters = getCloudDropBridgeAvailableHosters(cfg);
    const configuredPoolKeys = Object.keys(buildAccountPools(cfg)).map(h => String(h).trim().toLowerCase());
    const hasJobHosters = Array.isArray(job?.hosters) && job.hosters.length > 0;

    let effectiveTargetHosters = [];
    let allowCloudDrop = false;
    if (hasJobHosters) {
      const requested = [...new Set(
        job.hosters
          .filter(h => typeof h === 'string')
          .map(h => h.trim().toLowerCase())
          .filter(Boolean)
      )];
      const allowedSet = new Set(availableHosters);
      if (requested.includes('clouddrop.cc') && configuredPoolKeys.includes('clouddrop.cc')) {
        allowedSet.add('clouddrop.cc');
        allowCloudDrop = true;
      }
      effectiveTargetHosters = requested.filter(h => allowedSet.has(h));
      if (effectiveTargetHosters.length === 0) {
        const errMsg = 'Keiner der angeforderten Ziel-Hoster ist konfiguriert.';
        logCloudDropBridge('warn', `job=${jobId || '-'} failed: ${errMsg}`);
        sendCloudDropBridgeNotice({
          jobId,
          sourceLabel,
          queuedCount: 0,
          duplicateCount: 0,
          skippedCount: rawFiles.length,
          errorCount: 1,
          started: false,
          tone: 'error',
          error: errMsg
        });
        return {
          status: 'failed',
          resolvedCount: 0,
          queuedCount: 0,
          duplicateCount: 0,
          skippedCount: rawFiles.length,
          started: false,
          error: errMsg,
          details: []
        };
      }
    } else {
      effectiveTargetHosters = resolveBridgeSelectedHosters(bridgeSettings.hosters, availableHosters);
      if (effectiveTargetHosters.length === 0) {
        const errMsg = 'Keine Ziel-Hoster mit aktivem Account konfiguriert.';
        logCloudDropBridge('warn', `job=${jobId || '-'} failed: ${errMsg}`);
        sendCloudDropBridgeNotice({
          jobId,
          sourceLabel,
          queuedCount: 0,
          duplicateCount: 0,
          skippedCount: rawFiles.length,
          errorCount: 1,
          started: false,
          tone: 'error',
          error: errMsg
        });
        return {
          status: 'failed',
          resolvedCount: 0,
          queuedCount: 0,
          duplicateCount: 0,
          skippedCount: rawFiles.length,
          started: false,
          error: errMsg,
          details: []
        };
      }
    }

    const rawUrls = [];
    const details = [];
    let skippedCount = 0;
    let errorCount = 0;
    let firstResolveError = null;

    for (const entry of rawFiles) {
      const megaUrl = entry && typeof entry.megaUrl === 'string' ? entry.megaUrl.trim() : '';
      if (!megaUrl) {
        skippedCount += 1;
        errorCount += 1;
        if (!firstResolveError) firstResolveError = 'Fehlender Mega-Link im Auftrag.';
        details.push({
          filename: typeof entry?.filename === 'string' ? entry.filename : '',
          outcome: 'error',
          hosters: [],
          reason: 'Fehlender Mega-Link im Auftrag'
        });
        continue;
      }
      if (parseMegaUrls(megaUrl).length === 0) {
        skippedCount += 1;
        errorCount += 1;
        if (!firstResolveError) firstResolveError = 'Ungültiger Mega-Link im Auftrag.';
        details.push({
          filename: typeof entry?.filename === 'string' && entry.filename.trim()
            ? entry.filename.trim()
            : redactBridgeMessage(megaUrl),
          outcome: 'error',
          hosters: [],
          reason: 'Ungültiger Mega-Link'
        });
        continue;
      }
      rawUrls.push(megaUrl);
    }

    if (rawUrls.length === 0) {
      const errMsg = 'Keine gültigen Mega-Links im Auftrag enthalten.';
      logCloudDropBridge('warn', `job=${jobId || '-'} failed: ${errMsg} errors=${errorCount}`);
      sendCloudDropBridgeNotice({
        jobId,
        sourceLabel,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: rawFiles.length,
        errorCount: Math.max(errorCount, 1),
        started: false,
        tone: 'error',
        error: errMsg
      });
      return {
        status: 'failed',
        resolvedCount: 0,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: rawFiles.length,
        started: false,
        error: errMsg,
        details: sanitizeBridgeDetails(details, allowCloudDrop)
      };
    }

    const resolvedResult = await resolveMegaLinksForImport(rawUrls.join('\n'), {
      bestEffort: true,
      allowCloudDrop,
      skipDuplicateScan: !effectiveSkipDuplicates,
      concurrency: 6,
      timeoutMs: 15000
    });
    const resolvedFiles = Array.isArray(resolvedResult?.files) ? resolvedResult.files : [];
    const resolveErrors = Array.isArray(resolvedResult?.errors) ? resolvedResult.errors : [];
    const resolvedCount = resolvedFiles.length;

    for (const errItem of resolveErrors) {
      errorCount += 1;
      skippedCount += 1;
      const safeReason = redactBridgeMessage(errItem?.error || 'Mega-Link konnte nicht aufgelöst werden');
      if (!firstResolveError) firstResolveError = safeReason;
      details.push({
        filename: redactBridgeMessage(errItem?.rawUrl || ''),
        outcome: 'error',
        hosters: [],
        reason: safeReason
      });
    }

    if (resolvedCount === 0) {
      const errMsg = firstResolveError || 'Mega-Links konnten nicht aufgelöst werden.';
      logCloudDropBridge(
        'error',
        `job=${jobId || '-'} resolved=0 duplicates=0 skipped=${Math.max(skippedCount, rawFiles.length)} errors=${Math.max(errorCount, 1)} error="${errMsg}"`
      );
      sendCloudDropBridgeNotice({
        jobId,
        sourceLabel,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: Math.max(skippedCount, rawFiles.length),
        errorCount: Math.max(errorCount, 1),
        started: false,
        tone: 'error',
        error: errMsg
      });
      return {
        status: 'failed',
        resolvedCount: 0,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: Math.max(skippedCount, rawFiles.length),
        started: false,
        error: errMsg,
        details: sanitizeBridgeDetails(details, allowCloudDrop)
      };
    }

    const filesToEnqueue = [];
    let duplicateCount = 0;

    for (const file of resolvedFiles) {
      if (!file.isVideo || file.isSample) {
        skippedCount += 1;
        details.push({
          filename: file.fileName || '',
          outcome: file.isSample ? 'skipped-sample' : 'skipped-non-video',
          hosters: [],
          reason: file.isSample ? 'Sample-Datei übersprungen' : 'Keine Videodatei'
        });
        continue;
      }
      if (effectiveSkipDuplicates) {
        const fileDuplicateHosterSet = new Set(
          (Array.isArray(file.duplicateHosters) ? file.duplicateHosters : [])
            .map(h => String(h || '').trim().toLowerCase())
            .filter(h => h && (allowCloudDrop || h !== 'clouddrop.cc'))
        );
        const remainingHosters = effectiveTargetHosters.filter(h => !fileDuplicateHosterSet.has(h));
        const matchedTargetHosters = effectiveTargetHosters.filter(h => fileDuplicateHosterSet.has(h));
        if (remainingHosters.length === 0) {
          duplicateCount += 1;
          skippedCount += 1;
          details.push({
            filename: file.fileName || '',
            outcome: 'duplicate',
            hosters: matchedTargetHosters,
            reason: 'Bereits auf allen Ziel-Hostern hochgeladen'
          });
          continue;
        }
        filesToEnqueue.push({
          ...file,
          bridgeHosters: remainingHosters
        });
        continue;
      }
      filesToEnqueue.push({
        ...file,
        bridgeHosters: [...effectiveTargetHosters]
      });
    }

    logCloudDropBridge(
      errorCount > 0 ? 'warn' : 'info',
      `job=${jobId || '-'} resolved=${resolvedCount} toEnqueue=${filesToEnqueue.length} duplicates=${duplicateCount} skipped=${skippedCount} errors=${errorCount} targetHosters=[${effectiveTargetHosters.join(',')}]`
    );

    if (filesToEnqueue.length === 0) {
      const zeroStatus = errorCount > 0 ? 'partial' : 'completed';
      sendCloudDropBridgeNotice({
        jobId,
        sourceLabel,
        queuedCount: 0,
        duplicateCount,
        skippedCount,
        errorCount,
        started: false,
        tone: errorCount > 0 ? 'warning' : 'info',
        error: firstResolveError
      });
      logCloudDropBridge(
        errorCount > 0 ? 'warn' : 'info',
        `job=${jobId || '-'} finished without enqueue status=${zeroStatus} queued=0 duplicates=${duplicateCount} skipped=${skippedCount} errors=${errorCount}`
      );
      return {
        status: zeroStatus,
        resolvedCount,
        queuedCount: 0,
        duplicateCount,
        skippedCount,
        started: false,
        error: firstResolveError,
        details: sanitizeBridgeDetails(details, allowCloudDrop)
      };
    }

    const reply = await dispatchCloudDropBridgeEnqueue({
      jobId,
      sourceLabel,
      files: filesToEnqueue,
      hosters: effectiveTargetHosters,
      autoStart: effectiveAutoStart,
      skipDuplicates: effectiveSkipDuplicates
    });

    if (!reply || reply.ok !== true) {
      const enqueueErr = redactBridgeMessage(reply?.error || 'Übernahme in die Warteschlange fehlgeschlagen.');
      logCloudDropBridge('error', `job=${jobId || '-'} enqueue failed: ${enqueueErr}`);
      return {
        status: 'failed',
        resolvedCount,
        queuedCount: 0,
        duplicateCount,
        skippedCount: skippedCount + filesToEnqueue.length,
        started: false,
        error: enqueueErr,
        details: sanitizeBridgeDetails(details, allowCloudDrop)
      };
    }

    const queuedCount = Number(reply.queuedCount) || 0;
    const totalDuplicateCount = duplicateCount + (Number(reply.duplicateCount) || 0);
    const totalSkippedCount = skippedCount + (Number(reply.skippedCount) || 0);
    const taskCount = reply.taskCount === undefined || reply.taskCount === null ? null : Number(reply.taskCount);
    const started = reply.started === true && (taskCount === null || taskCount > 0);
    const replyError = reply.error ? redactBridgeMessage(reply.error) : null;
    const finalError = replyError || (errorCount > 0 ? firstResolveError : null);
    const combinedDetails = sanitizeBridgeDetails([...details, ...(Array.isArray(reply.details) ? reply.details : [])], allowCloudDrop);

    let status = 'completed';
    if (finalError && queuedCount === 0 && !started) {
      status = (resolvedCount > 0 && totalDuplicateCount > 0 && !replyError) ? 'partial' : 'failed';
    } else if (finalError || errorCount > 0) {
      status = 'partial';
    }

    logCloudDropBridge(
      status === 'failed' ? 'error' : (status === 'partial' ? 'warn' : 'info'),
      `job=${jobId || '-'} completed status=${status} queued=${queuedCount} duplicates=${totalDuplicateCount} skipped=${totalSkippedCount} errors=${errorCount} started=${started}${finalError ? ` error="${finalError}"` : ''}`
    );

    return {
      status,
      resolvedCount,
      queuedCount,
      duplicateCount: totalDuplicateCount,
      skippedCount: totalSkippedCount,
      started,
      error: finalError,
      details: combinedDetails
    };
  } catch (error) {
    const safeError = redactBridgeMessage(error?.message || String(error || 'Unbekannter Fehler'));
    logCloudDropBridge('error', `job=${jobId || '-'} exception`, error);
    sendCloudDropBridgeNotice({
      jobId,
      sourceLabel,
      queuedCount: 0,
      duplicateCount: 0,
      skippedCount: rawFiles.length,
      errorCount: 1,
      started: false,
      tone: 'error',
      error: safeError
    });
    return {
      status: 'failed',
      resolvedCount: 0,
      queuedCount: 0,
      duplicateCount: 0,
      skippedCount: rawFiles.length,
      started: false,
      error: safeError,
      details: []
    };
  }
}

async function handleCloudDropBridgePreferencesUpdate(prefs) {
  if (!prefs || typeof prefs !== 'object') return null;
  const cfg = configStore.load();
  const activeHosters = getCloudDropBridgeAvailableHosters(cfg);
  const currentBridge = getCloudDropBridgeSettings(cfg);
  const currentEffective = resolveBridgeSelectedHosters(currentBridge.hosters, activeHosters);
  const incomingRaw = Array.isArray(prefs.selectedHosters)
    ? prefs.selectedHosters
    : (Array.isArray(prefs.defaultHosters)
      ? prefs.defaultHosters
      : (Array.isArray(prefs.hosters) ? prefs.hosters : []));
  const normalizedIncoming = normalizeHosterList(incomingRaw);
  const activeSet = new Set(activeHosters);
  const filtered = normalizedIncoming.filter(h => activeSet.has(h));
  const rev = Number.isFinite(Number(prefs.rev)) ? Math.max(0, Math.floor(Number(prefs.rev))) : 0;
  const incomingUpdatedAt = typeof prefs.updatedAt === 'string' && Number.isFinite(Date.parse(prefs.updatedAt))
    ? new Date(Date.parse(prefs.updatedAt)).toISOString()
    : new Date().toISOString();

  if (activeHosters.length > 0 && filtered.length === 0) {
    return {
      applied: false,
      selectedHosters: currentEffective,
      activeHosters,
      hostersUpdatedAt: currentBridge.hostersUpdatedAt,
      needsReconcileHeartbeat: true
    };
  }

  const nextSelected = activeHosters.length > 0 ? filtered : normalizedIncoming;
  const needsReconcileHeartbeat = filtered.length !== normalizedIncoming.length;

  if (
    rev === 0
    && currentBridge.hostersUpdatedAt
    && Date.parse(incomingUpdatedAt) <= Date.parse(currentBridge.hostersUpdatedAt)
  ) {
    return {
      applied: false,
      selectedHosters: currentEffective,
      activeHosters,
      hostersUpdatedAt: currentBridge.hostersUpdatedAt,
      needsReconcileHeartbeat: false
    };
  }

  const sameEffective = nextSelected.length === currentEffective.length
    && nextSelected.every((h, idx) => currentEffective[idx] === h);
  const sameStored = Array.isArray(currentBridge.hosters)
    && currentBridge.hosters.length === nextSelected.length
    && currentBridge.hosters.every((h, idx) => nextSelected[idx] === h);

  if (!sameEffective || !sameStored) {
    if (closeFlushRequested || quitTeardownStarted) {
      return {
        applied: false,
        selectedHosters: currentEffective,
        activeHosters,
        hostersUpdatedAt: currentBridge.hostersUpdatedAt,
        needsReconcileHeartbeat: false
      };
    }
    await configStore.saveMegaSettings((existingMega) => {
      const existing = existingMega && typeof existingMega === 'object' ? existingMega : {};
      const existingBridge = normalizeCloudDropBridgeSettings(existing.cloudDropBridge || {});
      return {
        ...existing,
        cloudDropBridge: {
          ...existingBridge,
          hosters: nextSelected,
          hostersUpdatedAt: incomingUpdatedAt
        }
      };
    });
  }

  cloudDropBridge.applySyncedHostersSnapshot(nextSelected, rev, incomingUpdatedAt, activeHosters);
  emitCloudDropBridgeHostersUpdated('clouddrop', {
    hostersRev: rev,
    hostersUpdatedAt: incomingUpdatedAt
  });
  logCloudDropBridge('info', `Hoster-Auswahl von CloudDrop synchronisiert (rev=${rev}): [${nextSelected.join(',')}]`);

  return {
    applied: true,
    selectedHosters: nextSelected,
    activeHosters,
    hostersUpdatedAt: incomingUpdatedAt,
    needsReconcileHeartbeat
  };
}

const cloudDropBridge = new CloudDropBridgeClient({
  getSettings: () => getCloudDropBridgeSettings(),
  getRuntimeInfo: () => {
    const { hosters, cloudDropBridge: settings } = configStore.getCloudDropBridgeSnapshot();
    const cfg = { hosters, globalSettings: { mega: { cloudDropBridge: settings } } };
    const availableHosters = getCloudDropBridgeAvailableHosters(cfg);
    const bridge = getCloudDropBridgeSettings(cfg);
    const selectedHosters = resolveBridgeSelectedHosters(bridge.hosters, availableHosters);
    return {
      appVersion: app.getVersion(),
      availableHosters,
      defaultHosters: selectedHosters,
      hosterLabels: buildBridgeHosterLabels(availableHosters),
      hostersUpdatedAt: bridge.hostersUpdatedAt || null
    };
  },
  onJob: handleCloudDropBridgeJob,
  onPreferencesUpdate: handleCloudDropBridgePreferencesUpdate,
  logger: {
    info: msg => logCloudDropBridge('info', msg),
    warn: msg => logCloudDropBridge('warn', msg),
    error: (msg, err) => logCloudDropBridge('error', msg, err),
    debug: msg => logCloudDropBridge('debug', msg)
  }
});
cloudDropBridge.on('status', status => {
  const connected = status?.state === 'connected';
  const stateKey = `${status?.state || ''}|${connected}|${status?.lastError || ''}`;
  if (stateKey !== lastCloudDropBridgeLogKey) {
    lastCloudDropBridgeLogKey = stateKey;
    logCloudDropBridge(
      status?.lastError ? 'warn' : 'info',
      `status state=${status?.state || 'unknown'} connected=${connected}${status?.lastError ? ` error="${status.lastError}"` : ''}`
    );
  }
  safeSend('clouddrop-bridge:status', buildCloudDropBridgeStatusPayload(status));
});
configStore.setPerfLog((m) => { try { logInfo(m); } catch {} });
const onlineBackupKeyring = createOnlineBackupKeyring({
  filePath: path.join(app.getPath('userData'), 'online-backup-keys.json')
});
const onlineBackupManager = createOnlineBackupManager({
  loadRecoveryPublicKey: downloadRecoveryPublicKey,
  createBackup: createOnlineBackupAsync,
  keyring: onlineBackupKeyring,
  loadSettings: async () => {
    await waitForConfigStoreWrites();
    return createPortableSettingsSnapshot(configStore.load());
  },
  appVersion: () => app.getVersion(),
  copyText: value => clipboard.writeText(value)
});
let uploadManager = null;
let lastSessionSummary = null;
let sourceDeleteJournal = null;
let completedSourceSelfHealer = null;
const pendingUploadFinalizations = new Map();
const pendingQueuePersists = new Map();

async function waitForUploadManagerRelease(manager, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (uploadManager !== manager) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function requestUploadFinalization(summary, preserveQueue = false) {
  const finalizationId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingUploadFinalizations.delete(finalizationId);
      resolve(false);
    }, 15000);
    pendingUploadFinalizations.set(finalizationId, {
      resolve(value) {
        clearTimeout(timer);
        pendingUploadFinalizations.delete(finalizationId);
        resolve(value);
      }
    });
    safeSend('upload-batch-done', { summary, finalizationId, preserveQueue });
  });
}
function requestQueuePersist(timeoutMs = 15000) {
  const requestId = `queue-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingQueuePersists.delete(requestId);
      resolve(false);
    }, timeoutMs);
    pendingQueuePersists.set(requestId, (value) => {
      clearTimeout(timer);
      pendingQueuePersists.delete(requestId);
      resolve(value === true);
    });
    if (!safeSend('persist-upload-queue', { requestId })) pendingQueuePersists.get(requestId)(false);
  });
}
const activeUploadProducerTrackers = new Set();
const settingsImportGate = createSettingsImportGate(() => !!(uploadManager || activeUploadProducerTrackers.size > 0));

function assertConfigWriteAllowed() {
  if (mcpUpdate.blocksTransfers() && !mcpUpdateResuming) throw new Error('MCP-Update wird vorbereitet');
  if (!settingsImportGate.canStartUpload()) throw new Error('Einstellungen werden gerade importiert');
}

async function waitForConfigStoreWrites() {
  await Promise.all([...cloudLogWrites]);
  await cloudLogSync.flushLocal();
  await configStore.drainWrites();
  await uploadStatistics.flush();
  await configStore.drainAutomationCompletionWrites();
  await configStore.drainAutomationDismissalWrites();
}

const ONLINE_BACKUP_RENDERER_URL = pathToFileURL(path.join(__dirname, 'renderer', 'index.html'));
const DROP_TARGET_RENDERER_URL = pathToFileURL(path.join(__dirname, 'renderer', 'drop-target.html'));

function isExpectedRendererUrl(value, expectedUrl) {
  try {
    const candidate = new URL(value);
    return candidate.protocol === expectedUrl.protocol
      && candidate.username === expectedUrl.username
      && candidate.password === expectedUrl.password
      && candidate.host === expectedUrl.host
      && candidate.pathname === expectedUrl.pathname;
  } catch {
    return false;
  }
}

function isExpectedOnlineBackupRendererUrl(value) {
  try {
    const candidate = new URL(value);
    return isExpectedRendererUrl(value, ONLINE_BACKUP_RENDERER_URL) && candidate.hash === '';
  } catch {
    return false;
  }
}

function getActiveDialogWindow() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function attachWindowNavigationGuards(win, expectedUrl) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isExpectedRendererUrl(navigationUrl, expectedUrl)) {
      event.preventDefault();
      debugLog(`security: blocked will-navigate to ${String(navigationUrl || '').slice(0, 120)}`);
    }
  });
  win.webContents.on('will-redirect', (event, navigationUrl) => {
    if (!isExpectedRendererUrl(navigationUrl, expectedUrl)) {
      event.preventDefault();
      debugLog(`security: blocked will-redirect to ${String(navigationUrl || '').slice(0, 120)}`);
    }
  });
}

function isTrustedDropTargetIpcEvent(event) {
  try {
    if (!dropTargetWindow || dropTargetWindow.isDestroyed()) return false;
    const webContents = dropTargetWindow.webContents;
    if (!webContents || webContents.isDestroyed()) return false;
    const mainFrame = webContents.mainFrame;
    if (!mainFrame || event?.sender !== webContents || event.senderFrame !== mainFrame) return false;
    if (mainFrame.url !== webContents.getURL()) return false;
    return isExpectedRendererUrl(mainFrame.url, DROP_TARGET_RENDERER_URL);
  } catch {
    return false;
  }
}

function isTrustedOnlineBackupIpcEvent(event) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const webContents = mainWindow.webContents;
    if (!webContents || webContents.isDestroyed()) return false;
    const mainFrame = webContents.mainFrame;
    if (!mainFrame || event?.sender !== webContents || event.senderFrame !== mainFrame) return false;
    if (mainFrame.url !== webContents.getURL()) return false;
    return isExpectedOnlineBackupRendererUrl(mainFrame.url);
  } catch {
    return false;
  }
}

function invokeTrustedOnlineBackupIpc(event, operation) {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, error: 'Online-Sicherungsanfrage wurde abgewiesen' };
  }
  return operation();
}

function requireCanonicalOnlineBackupId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) {
    throw new Error('Online-Sicherungs-ID ist ungültig');
  }
  const decoded = Buffer.from(id, 'base64url');
  if (decoded.length !== 16 || decoded.toString('base64url') !== id) {
    throw new Error('Online-Sicherungs-ID ist ungültig');
  }
  return id;
}

function clearCloseFlushTimer() {
  if (closeFlushTimer) clearTimeout(closeFlushTimer);
  closeFlushTimer = null;
}

const CLOSE_STORAGE_TIMEOUT_MS = 120000;
const CLOSE_RENDERER_ACK_TIMEOUT_MS = 5000;
const CLOSE_RENDERER_FLUSH_TIMEOUT_MS = 245000;
const MCP_UPDATE_CLOSE_TIMEOUT_MS = 900000;
let closeLaunchAttempt = null;

function waitForCloseOperation(promise, timeoutMs) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Speichern vor dem Beenden hat zu lange gedauert')), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function trackUploadProducer(manager) {
  let settled = false;
  let resolveProducer;
  const promise = new Promise(resolve => { resolveProducer = resolve; });
  const tracker = {
    manager,
    promise,
    finish() {
      if (settled) return;
      settled = true;
      activeUploadProducerTrackers.delete(tracker);
      resolveProducer();
    }
  };
  activeUploadProducerTrackers.add(tracker);
  return tracker;
}

function isClosePreparationActive(attempt) {
  return closeFlushRequested && !closeFlushApproved && attempt === closePreparationAttempt;
}

function acquireCloseQuiesce(attempt) {
  if (!isClosePreparationActive(attempt)) return false;
  if (closeQuiesceOwnerAttempt !== null && closeQuiesceOwnerAttempt !== attempt) return false;
  closeQuiesceOwnerAttempt = attempt;
  configStore.setWritesQuiesced(true);
  return true;
}

function releaseCloseQuiesce(attempt) {
  if (closeQuiesceOwnerAttempt !== attempt) return false;
  closeQuiesceOwnerAttempt = null;
  configStore.setWritesQuiesced(false);
  return true;
}

function rejectPendingUpdate(error) {
  if (!preparedUpdate && !updateQuitPending) return false;
  const stalePrepared = preparedUpdate;
  preparedUpdate = null;
  updateQuitPending = false;
  preparedUpdateLaunchStarted = false;
  if (stalePrepared) void cleanupPreparedUpdate(stalePrepared);
  if (mcpUpdateHandoff) { const pending = mcpUpdateHandoff; mcpUpdateHandoff = null; pending.reject(error); }
  safeSend('app:update-progress', {
    stage: 'error',
    error: error && error.message ? error.message : String(error || 'Einstellungen konnten vor dem Update nicht gespeichert werden')
  });
  return true;
}

function restoreClosePreparation(attempt, clearRestart = true) {
  if (closeLaunchAttempt === attempt) return false;
  if (!isClosePreparationActive(attempt)) return lastRestoredCloseAttempt === attempt;
  closeFlushApproved = false;
  closeFlushRequested = false;
  clearCloseFlushTimer();
  releaseCloseQuiesce(attempt);
  try {
    if (typeof cloudLogSync.reopen === 'function') cloudLogSync.reopen();
  } catch (error) {
    debugLog(`cloud-log close recovery reopen failed: ${error.message}`);
  }
  lastRestoredCloseAttempt = attempt;
  if (clearRestart) restartAfterClosePreparation = false;
  if (closeFolderMonitorWasRunning) {
    closeFolderMonitorWasRunning = false;
    try {
      const settings = configStore.load().globalSettings?.folderMonitor;
      if (settings?.enabled && settings.folderPath) {
        void startFolderMonitor(settings).catch(error => debugLog(`folder-monitor close recovery failed: ${error.message}`));
      }
    } catch (error) {
      debugLog(`folder-monitor close recovery config load failed: ${error.message}`);
    }
  }
  if (closeCloudDropBridgeWasRunning) {
    closeCloudDropBridgeWasRunning = false;
    startCloudDropBridgeWhenReady();
  }
  rejectPendingUpdate(new Error('Das Update wurde nicht gestartet, weil die Einstellungen vor dem Beenden nicht gespeichert werden konnten'));
  return true;
}

function armCloseFlushTimer(attempt, timeoutMs) {
  clearCloseFlushTimer();
  closeFlushTimer = setTimeout(() => {
    closeFlushTimer = null;
    restoreClosePreparation(attempt);
  }, timeoutMs);
}

function requestClosePreparation() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed() || !closeHandshakeReady) return false;
  if (closeFlushRequested) return true;
  const attempt = ++closePreparationAttempt;
  closeFlushRequested = true;
  clearShutdownTimer();
  if (!updateQuitPending) {
    try { abortUpdate(); } catch {}
  }
  closeFolderMonitorWasRunning = !!folderMonitor.running;
  closeCloudDropBridgeWasRunning = closeCloudDropBridgeWasRunning || cloudDropBridgeStarted || cloudDropBridge.getStatus()?.enabled === true;
  try { stopFolderMonitor(); } catch {}
  stopCloudDropBridge();
  try { if (uploadManager) uploadManager.cancel({ forShutdown: true }); } catch {}
  (async () => {
    try {
      await waitForCloseOperation(Promise.all(Array.from(activeUploadProducerTrackers, tracker => tracker.promise)), CLOSE_STORAGE_TIMEOUT_MS);
      if (attempt !== closePreparationAttempt || !closeFlushRequested) return;
      safeSend('app:prepare-close', attempt);
      armCloseFlushTimer(attempt, CLOSE_RENDERER_ACK_TIMEOUT_MS);
    } catch {
      restoreClosePreparation(attempt);
    }
  })();
  return true;
}

const nativeStartupLog = _hasSingleInstanceLock ? createNativeStartupLog({ fs, path, directory: app.getPath('userData'), commandLine: app.commandLine }) : null;
const startupIncidentKeys = new Set();
if (nativeStartupLog) {
  startupDiagnostics.write('native-logging', { enabled: nativeStartupLog.enabled });
  const nativeLogMaintenance = setInterval(() => { void runtimePerformance.measure('log.native.maintain', () => nativeStartupLog.maintainAsync()); }, 30000);
  nativeLogMaintenance.unref();
  process.once('exit', () => nativeStartupLog.maintain());
}
if (_hasSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
  app.on('child-process-gone', (_event, details) => {
    startupDiagnostics.write('child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode });
    _writeCrashLogAsync('CHILD PROCESS GONE', new Error(details.reason || 'unknown'), details);
    debugLog(`CHILD PROCESS GONE: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
  });
}

async function recordStartupIncident(reason) {
  const key = `${mainWindow?.id || 0}:${folderMonitorRendererGeneration}:${reason}`;
  if (!nativeStartupLog || startupIncidentKeys.has(key)) return;
  startupIncidentKeys.add(key);
  try {
    let secrets = [];
    try { secrets = collectSecretValues(configStore.load()); } catch {}
    const text = await buildSupportBundleText({
      header: { Version: app.getVersion(), Electron: process.versions.electron, CreatedAt: new Date().toISOString(), Reason: reason, OS: require('os').release() },
      sanitizedConfig: { included: false },
      secrets,
      files: [
        { label: 'startup-diagnostics.jsonl (previous)', path: startupDiagnostics.filePath + '.1', maxBytes: 1024 * 1024 },
        { label: 'startup-diagnostics.jsonl', path: startupDiagnostics.filePath, maxBytes: 1024 * 1024 },
        { label: 'native Chromium errors (previous)', path: nativeStartupLog.nativePath + '.previous', maxBytes: 1024 * 1024 },
        { label: 'native Chromium errors', path: nativeStartupLog.nativePath, maxBytes: 1024 * 1024 }
      ]
    });
    const saved = await nativeStartupLog.saveReportAsync(text);
    startupDiagnostics.write(saved ? 'startup-report-saved' : 'startup-report-unavailable', { reason });
  } catch {
    startupDiagnostics.write('startup-report-unavailable', { reason });
  }
}
// Rotation memory that survives batch-done → new UploadManager within the
// same app session. Without this, clicking "Retry failed" after a batch
// ended would burn the full retry budget on accounts we already know are
// dead. Cleared on app restart (which is the user's signal for "try fresh").
let _sessionAccountPauseRevision = 0;
function _accountPauseSnapshot(records, cause = 'snapshot') {
  return {
    version: 2,
    revision: _sessionAccountPauseRevision,
    now: Date.now(),
    cause,
    accounts: Array.isArray(records) ? records : []
  };
}
function _publishAccountPauseState(records, cause) {
  _sessionAccountPauseRevision++;
  safeSend('session-failed-accounts-changed', _accountPauseSnapshot(records, cause));
}
const _accountCooldowns = createAccountCooldownController({
  onClearAccount: (hoster, accountId) => {
    if (uploadManager && typeof uploadManager.clearFailedAccount === 'function') {
      try { uploadManager.clearFailedAccount(hoster, accountId); } catch {}
    }
  },
  onChange: _publishAccountPauseState
});
const _recheckFullAccounts = createStorageRecheck({
  cooldowns: _accountCooldowns,
  readStorage: readAccountStorage,
  onRecovered: (hoster, accountId) => rotLog(`main: account has free space again ${hoster} ${accountId}`),
  onError: (hoster, accountId, error) => rotLog(`main: storage recheck failed ${hoster} ${accountId}: ${error?.message || error}`)
});
let _storageRecheckInterval = null;
const _sessionAccountOverrides = new Map(); // hoster -> account object

// Per-job log collector: backs the right-click "Log anzeigen" modal so the
// user can see the full rot-log + status trail for a single file without
// grepping account-rotation.log. Ring buffer per job keeps memory bounded.
const _jobLogCollector = new Map(); // jobId -> Array<entry>
const _MAX_LOG_ENTRIES_PER_JOB = 200;
// Cap the total number of jobs we keep history for — without this the Map
// keeps growing across batch-done boundaries (only start-upload clears it).
// 1000 jobs × 200 entries × ~100 bytes ≈ 20 MB worst case, bounded.
const _MAX_TRACKED_JOBS = 1000;
function _appendJobLog(jobId, entry) {
  if (!jobId) return;
  let arr = _jobLogCollector.get(jobId);
  if (!arr) {
    arr = [];
    _jobLogCollector.set(jobId, arr);
    // Evict oldest tracked job (insertion order) once we're past the cap.
    // Map iteration is insertion-ordered in spec, so .keys().next() is FIFO.
    if (_jobLogCollector.size > _MAX_TRACKED_JOBS) {
      const oldestId = _jobLogCollector.keys().next().value;
      if (oldestId !== undefined) _jobLogCollector.delete(oldestId);
    }
  }
  if (arr.length >= _MAX_LOG_ENTRIES_PER_JOB) arr.shift();
  arr.push(entry);
}
const folderMonitor = new FolderMonitor();
const HEALTH_CHECK_TIMEOUT = 25000;
const doodstreamHealthCoordinator = createDoodstreamOtpCoordinator({
  createUploader: () => new DoodstreamUploader()
});

const LOG_RETRY_BUFFER_MAX_BYTES = 5 * 1024 * 1024;
const CRASH_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEBUG_LOG_MAX_BYTES = 25 * 1024 * 1024;
const ROT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const INTERNAL_LOG_MAX_BACKUPS = 2;
const _resolveInternalLogPath = createInternalLogPathResolver({
  fs,
  path,
  userDataPath: app.getPath('userData')
});
let _resolvedDebugLogPath = null;
let _resolvedCrashLogPath = null;
let _debugLogConsecutiveFailures = 0;
const TRANSIENT_LOG_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);
const DEBUG_LOG_RETRY_DELAYS_MS = [100, 250, 500];

function _capLogBufferBytes(buffer, maxBytes = LOG_RETRY_BUFFER_MAX_BYTES) {
  let total = 0;
  for (let i = buffer.length - 1; i >= 0; i--) {
    total += Buffer.byteLength(String(buffer[i] || ''), 'utf8');
    if (total > maxBytes) {
      buffer.splice(0, i + 1);
      return;
    }
  }
}

function _isDirWritableSync(dir, testFileName) {
  const probePath = path.join(dir, `.mhu-probe-${process.pid}-${Date.now()}`);
  try {
    const fd = fs.openSync(probePath, 'wx');
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(probePath); } catch {}
  } catch {
    return false;
  }
  if (testFileName) {
    const existingPath = path.join(dir, testFileName);
    if (fs.existsSync(existingPath)) {
      try {
        const fd = fs.openSync(existingPath, 'a');
        try { fs.closeSync(fd); } catch {}
      } catch {
        return false;
      }
    }
  }
  return true;
}

function getDebugLogPath() {
  if (_resolvedDebugLogPath) return _resolvedDebugLogPath;
  const preferredDir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  const preferredPath = path.join(preferredDir, 'upload-debug.log');
  if (_isDirWritableSync(preferredDir, 'upload-debug.log')) {
    _resolvedDebugLogPath = preferredPath;
    return _resolvedDebugLogPath;
  }
  const fallback = _resolveInternalLogPath('upload-debug.log');
  _resolvedDebugLogPath = fallback || preferredPath;
  return _resolvedDebugLogPath;
}

function getCrashLogPath() {
  if (_resolvedCrashLogPath) return _resolvedCrashLogPath;
  const preferredDir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  const preferredPath = path.join(preferredDir, 'crash.log');
  if (_isDirWritableSync(preferredDir, 'crash.log')) {
    _resolvedCrashLogPath = preferredPath;
    return _resolvedCrashLogPath;
  }
  const fallback = _resolveInternalLogPath('crash.log');
  _resolvedCrashLogPath = fallback || preferredPath;
  return _resolvedCrashLogPath;
}

const _debugLogBuffer = [];
let _debugLogInFlight = '';
let _debugLogFlushTimer = null;
let _debugLogWriting = false;
let _debugLogWrite = Promise.resolve();

const _rotLogWriter = createInternalLogWriter({
  fs,
  path,
  fileName: 'account-rotation.log',
  resolveInternalLogPath: _resolveInternalLogPath,
  rotateLogFile: maybeRotateLogFile,
  rotateLogFileAsync: maybeRotateLogFileAsync,
  maxBytes: ROT_LOG_MAX_BYTES,
  maxBackups: INTERNAL_LOG_MAX_BACKUPS,
  reportError: (label, error) => debugLog(`${label} append failed: ${error.message}`)
});

function _flushDebugLog() {
  if (_debugLogWriting || _debugLogBuffer.length === 0) return _debugLogWrite;
  const chunk = _debugLogBuffer.splice(0).join('');
  _debugLogInFlight = chunk;
  _debugLogWriting = true;
  _debugLogWrite = runtimePerformance.measure('log.debug.write', async () => {
    try {
      const target = getDebugLogPath();
      let written = false;
      let lastErr = null;
      for (let attempt = 0; attempt <= DEBUG_LOG_RETRY_DELAYS_MS.length; attempt += 1) {
        if (attempt > 0) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, DEBUG_LOG_RETRY_DELAYS_MS[attempt - 1]);
            timer.unref?.();
          });
        }
        try {
          await maybeRotateLogFileAsync(target, DEBUG_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
          await fs.promises.appendFile(target, chunk, 'utf-8');
          written = true;
          break;
        } catch (err) {
          lastErr = err;
          if (!TRANSIENT_LOG_FS_CODES.has(err?.code)) break;
        }
      }
      if (written) {
        _debugLogConsecutiveFailures = 0;
        if (_debugLogInFlight === chunk) _debugLogInFlight = '';
      } else {
        _debugLogConsecutiveFailures += 1;
        const isTransient = TRANSIENT_LOG_FS_CODES.has(lastErr?.code);
        const shouldFallback = !isTransient || _debugLogConsecutiveFailures >= 3;
        let wroteFallback = false;
        if (shouldFallback) {
          const fallback = _resolveInternalLogPath('upload-debug.log');
          if (fallback && fallback !== _resolvedDebugLogPath) {
            _resolvedDebugLogPath = fallback;
            const note = `[${new Date().toISOString()}] debug-log fallback activated (code=${lastErr?.code || 'unknown'} failures=${_debugLogConsecutiveFailures})\n`;
            try {
              await maybeRotateLogFileAsync(fallback, DEBUG_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
              await fs.promises.appendFile(fallback, note + chunk, 'utf-8');
              wroteFallback = true;
              _debugLogConsecutiveFailures = 0;
              if (_debugLogInFlight === chunk) _debugLogInFlight = '';
            } catch {}
          }
        }
        if (!wroteFallback) {
          if (_debugLogInFlight === chunk) {
            _debugLogInFlight = '';
            _debugLogBuffer.unshift(chunk);
            _capLogBufferBytes(_debugLogBuffer);
          }
          if (!_debugLogFlushTimer) {
            _debugLogFlushTimer = setTimeout(() => { _debugLogFlushTimer = null; _flushDebugLog(); }, 1000);
            _debugLogFlushTimer.unref?.();
          }
        }
      }
    } finally {
      _debugLogWriting = false;
    }
    if (_debugLogBuffer.length && !_debugLogFlushTimer) setImmediate(_flushDebugLog);
  });
  return _debugLogWrite;
}

function _flushDebugLogSync() {
  const pending = (_debugLogInFlight || '') + _debugLogBuffer.join('');
  if (!pending) return;
  _debugLogInFlight = '';
  _debugLogBuffer.length = 0;
  const target = getDebugLogPath();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) _sleepSyncMs(attempt * 50);
    try {
      maybeRotateLogFile(target, DEBUG_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
      fs.appendFileSync(target, pending, 'utf-8');
      return;
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_LOG_FS_CODES.has(err?.code)) break;
    }
  }
  const fallback = _resolveInternalLogPath('upload-debug.log');
  if (fallback && fallback !== target) {
    if (!TRANSIENT_LOG_FS_CODES.has(lastErr?.code)) _resolvedDebugLogPath = fallback;
    try {
      maybeRotateLogFile(fallback, DEBUG_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
      fs.appendFileSync(fallback, pending, 'utf-8');
    } catch {}
  }
}

function debugLog(msg) {
  try {
    const ts = new Date().toISOString();
    _debugLogBuffer.push(`[${ts}] ${msg}\n`);
    if (!_debugLogFlushTimer) {
      _debugLogFlushTimer = setTimeout(() => {
        _debugLogFlushTimer = null;
        _flushDebugLog();
      }, 500);
      _debugLogFlushTimer.unref?.();
    }
  } catch {}
}

let _logVerbose = false;
function setLogVerbose(v) { _logVerbose = !!v; try { require('./lib/doodstream-upload').setDebugVerbose(_logVerbose); } catch {} }
function _ctxTag(ctx) {
  if (!ctx || typeof ctx !== 'object') return '';
  const tags = [];
  if (ctx.batch) tags.push(`b:${String(ctx.batch).slice(0, 8)}`);
  if (ctx.job) tags.push(`j:${String(ctx.job).slice(-8)}`);
  if (ctx.hoster) tags.push(ctx.hoster);
  if (ctx.attempt !== undefined && ctx.attempt !== null) tags.push(`a:${ctx.attempt}`);
  return tags.length ? `[${tags.join(' ')}] ` : '';
}
function _split(a, b) {
  if (typeof a === 'string') return { ctx: null, msg: a, extra: b };
  return { ctx: a, msg: b, extra: arguments[2] };
}
function logDebug(a, b) {
  if (!_logVerbose) return;
  const s = _split(a, b);
  debugLog(`[DEBUG] ${_ctxTag(s.ctx)}${s.msg}`);
}
function logInfo(a, b) {
  const s = _split(a, b);
  debugLog(`[INFO ] ${_ctxTag(s.ctx)}${s.msg}`);
}
function logError(a, b, c) {
  let ctx, msg, err;
  if (typeof a === 'string') { ctx = null; msg = a; err = b; }
  else { ctx = a; msg = b; err = c; }
  const errStr = err ? ` :: ${err.stack || err.message || err}` : '';
  debugLog(`[ERROR] ${_ctxTag(ctx)}${msg}${errStr}`);
}
function logMarker(label, fields) {
  let extra = '';
  if (fields && typeof fields === 'object') {
    extra = ' ' + Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ');
  }
  debugLog(`────── ${label}${extra} ──────`);
}

function _maybeLogEventLoopDelay(activeJobs) {
  const now = Date.now();
  if (now - _eldLastLog < 5000) return;
  _eldLastLog = now;
  try {
    const ns = 1e6;
    const mean = (_eventLoopDelay.mean / ns).toFixed(1);
    const max = (_eventLoopDelay.max / ns).toFixed(1);
    const p99 = (_eventLoopDelay.percentile(99) / ns).toFixed(1);
    const stddev = (_eventLoopDelay.stddev / ns).toFixed(1);
    let resStr = '';
    if (_logVerbose || now - _eldLastResourcesLog >= 30000) {
      _eldLastResourcesLog = now;
      try {
        const info = process.getActiveResourcesInfo();
        const hist = {};
        for (const t of info) hist[t] = (hist[t] || 0) + 1;
        const top = Object.entries(hist).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}:${v}`).join(',');
        resStr = ` resources=${info.length} {${top}}`;
      } catch {}
    }
    let cpuStr = '';
    try {
      const d = process.cpuUsage(_lastCpu);
      const wall = now - _lastCpuT;
      const pct = wall > 0 ? Math.round((d.user + d.system) / 1000 / wall * 100) : 0;
      const mem = process.memoryUsage();
      const rss = Math.round(mem.rss / 1048576);
      const heap = Math.round(mem.heapUsed / 1048576);
      const ext = Math.round(mem.external / 1048576);
      const ab = Math.round((mem.arrayBuffers || 0) / 1048576);
      cpuStr = ` cpu=${pct}%core rss=${rss}MB heap=${heap}MB ext=${ext}MB ab=${ab}MB`;
      _lastCpu = process.cpuUsage();
      _lastCpuT = now;
    } catch {}
    let gcStr = '';
    try {
      gcStr = ` gc=${_gcCount} gcTotal=${_gcTotalMs.toFixed(0)}ms gcMax=${_gcMaxMs.toFixed(0)}ms`;
      _gcCount = 0; _gcTotalMs = 0; _gcMaxMs = 0;
    } catch {}
    let upStr = '';
    try {
      if (uploadManager && typeof uploadManager.getDiagnostics === 'function') {
        const d = uploadManager.getDiagnostics();
        const byHoster = Object.entries(d.activeByHoster || {}).map(([h, c]) => `${h.replace(/\..*$/, '')}:${c}`).join(',');
        upStr = ` active-by-hoster={${byHoster}} transient-errs=${d.transientErrors || 0} pending=${d.pending || 0}`;
      }
    } catch {}
    logInfo(`eventloop-delay active=${activeJobs} mean=${mean}ms p99=${p99}ms max=${max}ms stddev=${stddev}ms threadpool=${process.env.UV_THREADPOOL_SIZE || 4}${cpuStr}${gcStr}${resStr}${upStr}`);
    _eventLoopDelay.reset();
  } catch {}
}

function getRotLogPath() {
  return _rotLogWriter.getPath();
}
const _rotLogBuffer = [];
let _rotLogFlushTimer = null;
const _rotLogFlusher = createBufferedInternalLogFlusher({
  buffer: _rotLogBuffer,
  writer: _rotLogWriter,
  schedule: setImmediate,
  reportError: (label, error) => debugLog(`${label} append failed: ${error.message}`)
});

function _flushRotLog() {
  void _rotLogFlusher.flush('rot-log').then(written => {
    if (written === false) debugLog('rot-log append failed: no writable target');
  });
}

function getAllLogPaths() {
  const upload = getEffectiveUploadLogPath();
  const debugPath = getDebugLogPath();
  const crashLog = getCrashLogPath();
  const internalDirectory = path.join(app.getPath('userData'), 'logs');
  const rot = _rotLogWriter.getActivePath() || path.join(internalDirectory, 'account-rotation.log');
  const doodstreamDebug = typeof DoodstreamUploader.getDoodstreamLogPath === 'function'
    ? DoodstreamUploader.getDoodstreamLogPath()
    : path.join(app.getPath('userData'), 'doodstream-debug.log');
  const dir = path.dirname(debugPath);
  return {
    fileuploader: upload,
    uploadAudit: _uploadAuditWriter.getActivePath() || path.join(internalDirectory, 'upload-audit.log'),
    debug: debugPath,
    accountRotation: rot,
    doodstreamDebug,
    crashLog,
    logDir: dir
  };
}

function sanitizeSingleLogLine(value) {
  return String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trimEnd();
}

function rotLog(msg, ts) {
  try {
    const iso = new Date(ts || Date.now()).toISOString();
    const safeMsg = sanitizeSingleLogLine(msg);
    const line = `[${iso}] ${safeMsg}\n`;
    _rotLogBuffer.push(line);
    if (!_rotLogFlushTimer) {
      _rotLogFlushTimer = setTimeout(() => { _rotLogFlushTimer = null; _flushRotLog(); }, 500);
      _rotLogFlushTimer.unref?.();
    }
    _debugLogBuffer.push(`[${iso}] [ROT] ${safeMsg}\n`);
    if (!_debugLogFlushTimer) {
      _debugLogFlushTimer = setTimeout(() => { _debugLogFlushTimer = null; _flushDebugLog(); }, 500);
      _debugLogFlushTimer.unref?.();
    }
  } catch {}
}

const _quitAbortController = new AbortController();
let _webhookDispatcher = null;

function _isResolvedIpBlockedForWebhook(address) {
  const ip = String(address || '').trim();
  if (!ip) return true;
  if (typeof webhookNotify.isPrivateOrLoopbackHost === 'function') {
    return webhookNotify.isPrivateOrLoopbackHost(ip);
  }
  const host = net.isIP(ip) === 6 ? `[${ip}]` : ip;
  const check = webhookNotify.validateWebhookUrl(`http://${host}/`);
  return !check || !check.ok;
}

function _safeWebhookDnsLookup(hostname, options, callback) {
  const opts = typeof options === 'object' && options !== null ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) {
      callback(err);
      return;
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0) {
      callback(new Error('Webhook-Ziel konnte nicht aufgelöst werden'));
      return;
    }
    for (const entry of list) {
      if (_isResolvedIpBlockedForWebhook(entry?.address)) {
        callback(new Error('Lokale oder private Webhook-Ziele sind nicht zulässig'));
        return;
      }
    }
    if (opts.all) {
      callback(null, list);
    } else {
      callback(null, list[0].address, list[0].family);
    }
  });
}

function getSafeWebhookDispatcher() {
  if (_webhookDispatcher) return _webhookDispatcher;
  if (typeof webhookNotify.createSafeWebhookDispatcher === 'function') {
    _webhookDispatcher = webhookNotify.createSafeWebhookDispatcher();
  } else {
    _webhookDispatcher = new UndiciAgent({
      connect: { lookup: _safeWebhookDnsLookup }
    });
  }
  return _webhookDispatcher;
}

function _sleepMs(ms, signal = _quitAbortController.signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function _scrubWebhookErrorText(value) {
  const text = String(value || '');
  if (typeof webhookNotify.scrubWebhookToken === 'function') return webhookNotify.scrubWebhookToken(text);
  return text.replace(/(\/api\/webhooks\/\d+\/)[\w-]+/gi, '$1[redacted]');
}

function _parseWebhookRetryAfterMs(headerValue, fallbackMs, maxMs = 60_000) {
  if (typeof webhookNotify.parseRetryAfterMs === 'function') {
    return webhookNotify.parseRetryAfterMs(headerValue, fallbackMs, maxMs);
  }
  const raw = String(headerValue || '').trim();
  if (!raw) return fallbackMs;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(maxMs, Math.max(fallbackMs, Math.ceil(sec * 1000)));
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - Date.now());
    return Math.min(maxMs, Math.max(fallbackMs, delta));
  }
  return fallbackMs;
}

function _validateWebhookTargetUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) return { ok: false, error: 'Webhook-URL fehlt', isDiscord: false };
  try {
    const parsed = new URL(trimmed);
    const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (/^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/i.test(normalizedHost)) {
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'Discord-Webhooks erfordern https', isDiscord: false };
      }
      if (!/^\/api\/webhooks\/\d+\/[\w-]+\/?$/.test(parsed.pathname)) {
        return { ok: false, error: 'Ungültiger Discord-Webhook-Pfad', isDiscord: false };
      }
    }
  } catch {}
  if (typeof webhookNotify.validateWebhookUrl === 'function') {
    return webhookNotify.validateWebhookUrl(trimmed);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Ungültige Webhook-URL', isDiscord: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Ungültige Webhook-URL (nur http/https erlaubt)', isDiscord: false };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook-URL darf keine Zugangsdaten enthalten', isDiscord: false };
  }
  return { ok: true, url: parsed.toString(), isDiscord: false };
}

function validateIncomingWebhookUrl(globalSettings) {
  if (!globalSettings || typeof globalSettings !== 'object') return { ok: true };
  if (!Object.prototype.hasOwnProperty.call(globalSettings, 'webhookUrl')) return { ok: true };
  const raw = typeof globalSettings.webhookUrl === 'string' ? globalSettings.webhookUrl.trim() : '';
  if (!raw) return { ok: true };
  const validated = _validateWebhookTargetUrl(raw);
  if (!validated || !validated.ok || typeof validated.url !== 'string') {
    return { ok: false, error: (validated && validated.error) || 'Ungültige Webhook-URL' };
  }
  return { ok: true, url: validated.url };
}

async function _postWebhookWithRetry(req, maxAttempts) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (quitTeardownStarted || _quitAbortController.signal.aborted) {
      return { ok: false, error: 'Aborted' };
    }
    try {
      const requestSignal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([AbortSignal.timeout(10_000), _quitAbortController.signal])
        : AbortSignal.timeout(10_000);
      const res = await undiciFetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        dispatcher: getSafeWebhookDispatcher(),
        signal: requestSignal
      });
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 429) {
        const waitMs = _parseWebhookRetryAfterMs(res.headers.get('retry-after'), 2000 * attempt, 60_000);
        debugLog(`webhook: 429 rate-limited, retrying in ${waitMs}ms (attempt ${attempt}/${maxAttempts})`);
        if (attempt < maxAttempts) {
          const slept = await _sleepMs(waitMs);
          if (!slept) return { ok: false, error: 'Aborted' };
          continue;
        }
        return { ok: false, status: 429 };
      }
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status };
      }
      if (res.status >= 300 && res.status < 500) {
        debugLog(`webhook: client or redirect HTTP ${res.status} - not retrying`);
        return { ok: false, status: res.status };
      }
      debugLog(`webhook: server error HTTP ${res.status} (attempt ${attempt}/${maxAttempts})`);
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      debugLog(`webhook: send error: ${_scrubWebhookErrorText(err && err.message ? err.message : err)} (attempt ${attempt}/${maxAttempts})`);
    }
    if (attempt < maxAttempts) {
      const slept = await _sleepMs(2000 * attempt);
      if (!slept) return { ok: false, error: 'Aborted' };
    }
  }
  return { ok: false, error: _scrubWebhookErrorText(lastErr && lastErr.message ? lastErr.message : String(lastErr)) };
}

async function sendBatchWebhook(summary, durationSec, extra) {
  try {
    const gs = configStore.load().globalSettings || {};
    const url = String(gs.webhookUrl || '').trim();
    if (!url) return { ok: false, skipped: true };
    const validated = _validateWebhookTargetUrl(url);
    if (!validated || !validated.ok || typeof validated.url !== 'string') {
      const errMsg = _scrubWebhookErrorText((validated && validated.error) || 'Ungültige Webhook-URL');
      debugLog(`webhook: blocked invalid target: ${errMsg}`);
      return { ok: false, error: errMsg };
    }
    const req = buildWebhookRequest(validated.url, summary, {
      durationSec: Math.max(0, Number(durationSec) || 0),
      appVersion: app.getVersion(),
      machineName: require('os').hostname() || 'unknown-host',
      mention: gs.webhookMention || '',
      language: gs.language || 'en',
      aborted: !!(extra && extra.aborted),
      timestamp: new Date().toISOString()
    });
    const result = await _postWebhookWithRetry(req, 3);
    if (result.ok) debugLog(`webhook: sent batch-done notification (HTTP ${result.status})`);
    else debugLog(`webhook: gave up after retries (${result.status || result.error || 'unknown'})`);
    return result;
  } catch (err) {
    const safeMsg = _scrubWebhookErrorText(err && err.message ? err.message : err);
    debugLog(`webhook: build failed: ${safeMsg}`);
    return { ok: false, error: safeMsg };
  }
}

function safeSend(channel, data) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return false;
  try {
    mainWindow.webContents.send(channel, data);
    return true;
  } catch (err) {
    debugLog(`safeSend(${channel}) failed: ${err && err.message ? err.message : err}`);
    return false;
  }
}

function _formatCrashLogLine(prefix, err, extra) {
  const ts = new Date().toISOString();
  let extraStr = '';
  if (extra) {
    try { extraStr = ' :: ' + JSON.stringify(extra); } catch { extraStr = ' :: ' + String(extra); }
  }
  const detail = redactUploadManagerLogMessage(`${err && err.stack ? err.stack : (err && err.message) || String(err)}${extraStr}`);
  return `[${ts}] ${prefix} ${detail}\n`;
}

function _appendCrashLogSyncWithFallback(text) {
  const primary = getCrashLogPath();
  try {
    maybeRotateLogFile(primary, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
    fs.appendFileSync(primary, text, 'utf-8');
    return true;
  } catch {}
  const fallback = _resolveInternalLogPath('crash.log', [primary]);
  if (!fallback) return false;
  try {
    maybeRotateLogFile(fallback, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
    fs.appendFileSync(fallback, text, 'utf-8');
    _resolvedCrashLogPath = fallback;
    return true;
  } catch {
    return false;
  }
}

function _writeCrashLog(prefix, err, extra) {
  try {
    const line = _formatCrashLogLine(prefix, err, extra);
    try {
      const target = getDebugLogPath();
      fs.appendFileSync(target, line, 'utf-8');
    } catch {}
    _appendCrashLogSyncWithFallback(line);
  } catch {}
}

const _crashLogAsyncBuffer = [];
let _crashLogInFlight = '';
let _crashLogAsyncFlushTimer = null;
let _crashLogAsyncWriting = false;

function _flushCrashLogAsync() {
  if (_crashLogAsyncWriting || _crashLogAsyncBuffer.length === 0) return;
  const chunk = _crashLogAsyncBuffer.splice(0).join('');
  _crashLogInFlight = chunk;
  _crashLogAsyncWriting = true;
  const primaryPath = getCrashLogPath();
  (async () => {
    try {
      await maybeRotateLogFileAsync(primaryPath, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
      await fs.promises.appendFile(primaryPath, chunk, 'utf-8');
      if (_crashLogInFlight === chunk) _crashLogInFlight = '';
      return;
    } catch {}
    const fallbackPath = _resolveInternalLogPath('crash.log', [primaryPath]);
    if (fallbackPath) {
      try {
        await maybeRotateLogFileAsync(fallbackPath, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
        await fs.promises.appendFile(fallbackPath, chunk, 'utf-8');
        _resolvedCrashLogPath = fallbackPath;
        if (_crashLogInFlight === chunk) _crashLogInFlight = '';
        return;
      } catch {}
    }
    if (_crashLogInFlight === chunk) {
      _crashLogInFlight = '';
      _crashLogAsyncBuffer.unshift(chunk);
      _capLogBufferBytes(_crashLogAsyncBuffer);
    }
  })()
    .finally(() => {
      _crashLogAsyncWriting = false;
      if (_crashLogAsyncBuffer.length && !_crashLogAsyncFlushTimer) {
        _crashLogAsyncFlushTimer = setTimeout(() => {
          _crashLogAsyncFlushTimer = null;
          _flushCrashLogAsync();
        }, 1000);
        _crashLogAsyncFlushTimer.unref?.();
      }
    });
}

function _flushCrashLogSync() {
  const pending = (_crashLogInFlight || '') + _crashLogAsyncBuffer.join('');
  if (!pending) return;
  _crashLogInFlight = '';
  _crashLogAsyncBuffer.length = 0;
  _appendCrashLogSyncWithFallback(pending);
}

function _writeCrashLogAsync(prefix, err, extra) {
  try {
    const line = _formatCrashLogLine(prefix, err, extra);
    _crashLogAsyncBuffer.push(line);
    _capLogBufferBytes(_crashLogAsyncBuffer);
    if (!_crashLogAsyncFlushTimer) {
      _crashLogAsyncFlushTimer = setTimeout(() => {
        _crashLogAsyncFlushTimer = null;
        _flushCrashLogAsync();
      }, 250);
      _crashLogAsyncFlushTimer.unref?.();
    }
  } catch {}
}

setUploadWorkerLogger(message => debugLog(redactUploadManagerLogMessage(message)));

process.on('unhandledRejection', (reason) => {
  debugLog(`UNHANDLED REJECTION: ${redactUploadManagerLogMessage(reason && reason.stack ? reason.stack : reason)}`);
  _writeCrashLogAsync('UNHANDLED REJECTION', reason);
});

process.on('uncaughtException', (err, origin) => {
  _writeCrashLog('UNCAUGHT EXCEPTION (' + origin + ')', err);
  debugLog(`UNCAUGHT EXCEPTION (${origin}): ${redactUploadManagerLogMessage(err && err.stack ? err.stack : err)}`);
});

process.on('exit', (code) => {
  if (code !== 0) {
    try { _writeCrashLog('PROCESS EXIT', `code=${code}`); } catch {}
  }
});

process.on('warning', (warning) => {
  debugLog(`PROCESS WARNING: ${redactUploadManagerLogMessage(`${warning.name} ${warning.message}`)}`);
});

function _flushAllLogsAndStateSync() {
  try { cloudLogSync.flushLocalSync?.(); } catch {}
  try { uploadStatistics.flushSync?.(); } catch {}
  try { systemMetrics.stop(); } catch {}
  try { _flushCrashLogSync(); } catch {}
  try { _flushDebugLogSync(); } catch {}
  try { _flushUploadLogSync(); } catch {}
  try { _rotLogFlusher.flushSync('rot-log'); } catch {}
}

let _signalShutdownStarted = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      if (_signalShutdownStarted) return;
      _signalShutdownStarted = true;
      _writeCrashLog('SIGNAL ' + sig, `process received ${sig}`);
      try { _quitAbortController.abort(); } catch {}
      clearShutdownTimer();
      releaseUploadPowerSaveBlocker();
      try { uploadManager?.cancel(); } catch {}
      try { void destroySharedMegaProxyManager({ forceClose: true }); } catch {}
      try { void megaDownloader.closeDirectAgent?.(); } catch {}
      try { void megaDownloader.teardownMegaWorkers?.(); } catch {}
      try { void megaDownloader.teardownCryptoWorkerPool?.(); } catch {}
      try { void megaDownloader.teardownSparseWorker?.(); } catch {}
      try { void clouddropLease.shutdownLeasePool?.(); } catch {}
      try { void shutdownUploadWorkerPool?.(); } catch {}
      _flushAllLogsAndStateSync();
      closeFlushApproved = true;
      const forceTimer = setTimeout(() => process.exit(0), 2000);
      forceTimer.unref?.();
      try { app.quit(); } catch { process.exit(0); }
    });
  } catch {}
}

function withTimeout(promiseOrFactory, timeoutMs, label) {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const timeoutErr = new Error(`${label} Timeout`);
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
    timer.unref?.();

    const target = typeof promiseOrFactory === 'function'
      ? Promise.resolve().then(() => promiseOrFactory(controller.signal))
      : Promise.resolve(promiseOrFactory);

    target
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function normalizeApiError(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback;
  const msg = String(payload.msg || payload.message || '').trim();
  if (msg) return msg;
  if (payload.status) return `API Status ${payload.status}`;
  return fallback;
}

function getDefaultLogFilePath() {
  // In packaged builds the exe dir is %LOCALAPPDATA%\Programs\Multi-Hoster-Upload
  // — a hidden, install-managed location that NSIS may even prune on
  // uninstall. Default to the user's Desktop so the file is actually
  // findable; fall back to userData if Desktop isn't available, and
  // finally to the project dir in dev mode.
  if (app.isPackaged) {
    try {
      const desktop = app.getPath('desktop');
      if (desktop) return path.join(desktop, 'fileuploader.log');
    } catch {}
    try {
      return path.join(app.getPath('userData'), 'fileuploader.log');
    } catch {}
    return path.join(path.dirname(process.execPath), 'fileuploader.log');
  }
  return path.join(__dirname, 'fileuploader.log');
}

// The log flush paths resolve the log file ~8x/second during uploads. Going
// through configStore.load() there meant re-reading + cloning the whole config
// (incl. an 8 MB+ history) on every flush — a major long-running main-thread
// drag. logFilePath/logMode change only when the user saves settings, so cache
// the two strings and invalidate on those saves (see _invalidateLogSettings).
function _setLogSettingsSnapshot(globalSettings) {
  const settings = globalSettings || {};
  _cachedLogSettings = {
    logFilePath: String(settings.logFilePath || '').trim(),
    logMode: settings.logMode || 'single'
  };
}
function _getLogSettings() {
  return _cachedLogSettings || { logFilePath: '', logMode: 'single' };
}
function _invalidateLogSettings(globalSettings) {
  _setLogSettingsSnapshot(globalSettings);
  _invalidateUploadLogTargetCache();
  _invalidateUploadLogEvidenceCache();
}

function getBaseLogFilePath() {
  const customPath = _getLogSettings().logFilePath;
  return customPath || getDefaultLogFilePath();
}

// Log-mode bookkeeping. Three modes (see lib/log-mode.js): single, daily, session.
// The session-id is stamped ONCE at main-process startup so every write of a
// given session lands in the same file. A close→reopen of the app starts a new
// main process, so a new SESSION_ID, so a new session file. A 6-digit random is
// appended as a cheap hedge against same-minute restart collisions.
const { resolveLogFileName, formatSessionStamp, formatDateStamp, stripModeStampFromFileName, isManagedUploadLogFileName } = require('./lib/log-mode');
const SESSION_ID = formatSessionStamp(new Date(), String(Math.floor(100000 + Math.random() * 900000)));
let _activeLogKey = null;   // remembers (mode + date-or-session) so cache rolls correctly
let _activeLogPath = null;

function getLogFilePath() {
  const mode = _getLogSettings().logMode;
  const base = getBaseLogFilePath();
  const dir = path.dirname(base);
  const ext = path.extname(base);
  const name = path.basename(base, ext);
  const now = new Date();
  // Cache key changes when the user toggles mode mid-run OR when the daily date
  // rolls over at midnight — so the cached path can't be served stale.
  const datePart = mode === 'daily' ? formatDateStamp(now) : '';
  const key = `${mode}|${datePart}|${SESSION_ID}|${base}`;
  if (_activeLogKey !== key) {
    _activeLogPath = path.join(dir, resolveLogFileName({ baseName: name, ext, mode, date: now, sessionId: SESSION_ID }));
    _activeLogKey = key;
  }
  return _activeLogPath;
}

function buildFallbackLogName(dir) {
  // Match the active log-mode's naming so the fallback file is consistent with
  // what the primary write would have produced.
  const mode = _getLogSettings().logMode;
  return path.join(dir, resolveLogFileName({ baseName: 'fileuploader', ext: '.log', mode, date: new Date(), sessionId: SESSION_ID }));
}

function getSafeDesktopDir() {
  try {
    const desktop = app.getPath('desktop');
    if (desktop && fs.existsSync(desktop)) return desktop;
  } catch {}
  return null;
}

let _uploadLogFallbackWarned = false;
// Buffer upload-log lines so a burst of completing jobs (e.g. 20 files finishing
// within a second) becomes one file write instead of 20 sync writes.
const _uploadLogBuffer = [];
let _uploadLogInFlight = '';
let _uploadLogInFlightSeq = 0;
let _uploadLogFlushTimer = null;
let _uploadLogWriting = false;
let _uploadLogWrite = Promise.resolve();
let _uploadLogQueuedSeq = 0;
let _uploadLogFlushedSeq = 0;

// Cache the resolved upload-log target across flushes — mkdirSync + path
// assembly on every 500ms flush during uploads is wasted work once we've
// confirmed a writable directory. Invalidated when the user changes the log
// path or when the daily-log date rolls over.
let _cachedUploadLogTarget = null;
let _cachedUploadLogKey = '';

function _invalidateUploadLogTargetCache() {
  _cachedUploadLogTarget = null;
  _cachedUploadLogKey = '';
}

function getEffectiveUploadLogPath() {
  const primary = getLogFilePath();
  return _cachedUploadLogKey === primary && _cachedUploadLogTarget ? _cachedUploadLogTarget.path : primary;
}

function _toExcludedPathSet(excluded) {
  if (excluded instanceof Set) return excluded;
  if (Array.isArray(excluded)) return new Set(excluded);
  return excluded ? new Set([excluded]) : new Set();
}

function _resolveUploadLogTarget(excludedPath) {
  const excluded = _toExcludedPathSet(excludedPath);
  const primary = getLogFilePath();
  const key = primary;
  if (_cachedUploadLogKey === key && _cachedUploadLogTarget && !excluded.has(_cachedUploadLogTarget.path)) return _cachedUploadLogTarget;

  const commit = (t) => {
    _cachedUploadLogTarget = t;
    _cachedUploadLogKey = key;
    return t;
  };

  if (!excluded.has(primary)) {
    try {
      fs.mkdirSync(path.dirname(primary), { recursive: true });
      return commit({ path: primary, isFallback: false });
    } catch (err) {
      debugLog(`uploadLog primary dir unavailable (${err.message})`);
    }
  }
  const desktop = getSafeDesktopDir();
  if (desktop) {
    try {
      const p = buildFallbackLogName(desktop);
      if (!excluded.has(p)) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        return commit({ path: p, isFallback: true });
      }
    } catch {}
  }
  try {
    const p = buildFallbackLogName(app.getPath('userData'));
    if (excluded.has(p)) return null;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return commit({ path: p, isFallback: true });
  } catch (err) {
    debugLog(`uploadLog: no writable target (${err.message})`);
    return null;
  }
}

const UPLOAD_LOG_MAX_BYTES = 50 * 1024 * 1024;
const UPLOAD_LOG_MAX_BACKUPS = 3;
const UPLOAD_LOG_FALLBACK_FS_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOTDIR', 'ENOENT']);
const _uploadAuditWriter = createUploadAuditWriter({
  fs,
  path,
  resolveInternalLogPath: _resolveInternalLogPath,
  rotateLogFile: maybeRotateLogFile,
  rotateLogFileAsync: maybeRotateLogFileAsync,
  reportError: (label, error) => debugLog(`${label} audit append failed: ${error.message}`)
});

async function _resolveUploadLogTargetAsync(excludedPath) {
  const excluded = _toExcludedPathSet(excludedPath);
  const primary = getLogFilePath();
  if (_cachedUploadLogKey === primary && _cachedUploadLogTarget && !excluded.has(_cachedUploadLogTarget.path)) return _cachedUploadLogTarget;
  const candidates = [{ path: primary, isFallback: false }];
  for (const name of ['desktop', 'userData']) {
    try { candidates.push({ path: buildFallbackLogName(app.getPath(name)), isFallback: true }); } catch {}
  }
  for (const target of candidates) {
    if (excluded.has(target.path)) continue;
    try {
      await fs.promises.mkdir(path.dirname(target.path), { recursive: true });
      _cachedUploadLogTarget = target;
      _cachedUploadLogKey = primary;
      return target;
    } catch (error) { debugLog('uploadLog directory unavailable: ' + error.message); }
  }
  return null;
}

function _flushUploadLog() {
  if (_uploadLogWriting || _uploadLogBuffer.length === 0) return _uploadLogWrite;
  const chunk = _uploadLogBuffer.splice(0).join('');
  const chunkSeq = _uploadLogQueuedSeq;
  _uploadLogInFlight = chunk;
  _uploadLogInFlightSeq = chunkSeq;
  _uploadLogWriting = true;
  _uploadLogWrite = runtimePerformance.measure('log.upload.write', async () => {
    try {
      const excludedPaths = new Set();
      let writtenTarget = null;
      let lastError = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const target = await _resolveUploadLogTargetAsync(excludedPaths);
        if (!target) {
          lastError = lastError || new Error('Upload log directory unavailable');
          break;
        }
        try {
          await fs.promises.mkdir(path.dirname(target.path), { recursive: true });
          await maybeRotateLogFileAsync(target.path, UPLOAD_LOG_MAX_BYTES, UPLOAD_LOG_MAX_BACKUPS, debugLog);
          await fs.promises.appendFile(target.path, chunk, 'utf-8');
          writtenTarget = target;
          break;
        } catch (error) {
          lastError = error;
          debugLog(`uploadLog append failed (${target.path}): ${error.message}`);
          _invalidateUploadLogTargetCache();
          if (UPLOAD_LOG_FALLBACK_FS_CODES.has(error?.code)) {
            excludedPaths.add(target.path);
            continue;
          }
          excludedPaths.add(target.path);
        }
      }
      if (!writtenTarget) throw lastError || new Error('Upload log directory unavailable');
      if (_uploadLogInFlight === chunk) {
        _uploadLogInFlight = '';
        _uploadLogInFlightSeq = 0;
      }
      if (chunkSeq > _uploadLogFlushedSeq) _uploadLogFlushedSeq = chunkSeq;
      _invalidateUploadLogEvidenceCache();
      if (writtenTarget.isFallback && !_uploadLogFallbackWarned) {
        _uploadLogFallbackWarned = true;
        void _persistFallbackLogPath(writtenTarget.path);
        safeSend('upload-log-fallback', { fallbackPath: writtenTarget.path });
      }
    } catch (error) {
      debugLog('uploadLog append failed: ' + error.message);
      _invalidateUploadLogTargetCache();
      if (_uploadLogInFlight === chunk) {
        _uploadLogInFlight = '';
        _uploadLogInFlightSeq = 0;
        _uploadLogBuffer.unshift(chunk);
        _capLogBufferBytes(_uploadLogBuffer);
      }
      if (!_uploadLogFlushTimer) {
        _uploadLogFlushTimer = setTimeout(() => { _uploadLogFlushTimer = null; _flushUploadLog(); }, 1000);
        _uploadLogFlushTimer.unref?.();
      }
    } finally {
      _uploadLogWriting = false;
    }
    if (_uploadLogBuffer.length && !_uploadLogFlushTimer) setImmediate(_flushUploadLog);
  });
  return _uploadLogWrite;
}

function _flushUploadLogSync() {
  const pending = (_uploadLogInFlight || '') + _uploadLogBuffer.join('');
  if (!pending) return;
  const targetSeq = Math.max(_uploadLogQueuedSeq, _uploadLogInFlightSeq);
  _uploadLogInFlight = '';
  _uploadLogInFlightSeq = 0;
  _uploadLogBuffer.length = 0;
  const excludedPaths = new Set();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const target = _resolveUploadLogTarget(excludedPaths);
    if (!target) break;
    try {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.appendFileSync(target.path, pending, 'utf-8');
      if (targetSeq > _uploadLogFlushedSeq) _uploadLogFlushedSeq = targetSeq;
      return;
    } catch {
      excludedPaths.add(target.path);
      _invalidateUploadLogTargetCache();
    }
  }
}

async function flushUploadLogDurably() {
  const targetSeq = _uploadLogQueuedSeq;
  if (_uploadLogFlushedSeq >= targetSeq) return true;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (_uploadLogFlushTimer) {
      clearTimeout(_uploadLogFlushTimer);
      _uploadLogFlushTimer = null;
    }
    await _flushUploadLog();
    if (_uploadLogFlushedSeq >= targetSeq) return true;
  }
  if (_uploadLogBuffer.length && !_uploadLogFlushTimer) {
    _uploadLogFlushTimer = setTimeout(() => { _uploadLogFlushTimer = null; _flushUploadLog(); }, 1000);
    _uploadLogFlushTimer.unref?.();
  }
  return false;
}

async function drainRuntimeLogs() {
  await Promise.all([_flushDebugLog(), _flushUploadLog(), _rotLogWriter.drain(), _uploadAuditWriter.drain(), startupDiagnostics.drain()]);
  await _rotLogFlusher.flush('rot-log');
  await Promise.all([_flushDebugLog(), _flushUploadLog()]);
}

async function _persistFallbackLogPath(workingPath) {
  try {
    if (!settingsImportGate.canStartUpload()) return false;
    let savedPath = null;
    await configStore.updateGlobalSettings((gs) => {
      const mode = gs.logMode || 'single';
      let toSave = workingPath;
      if (mode === 'daily' || mode === 'session') {
        const dir = path.dirname(workingPath);
        const base = path.basename(workingPath);
        toSave = path.join(dir, stripModeStampFromFileName(base));
      }
      if (gs.logFilePath === toSave) return null;
      savedPath = toSave;
      return { ...gs, logFilePath: toSave };
    });
    if (!savedPath) return true;
    const nextGlobal = configStore.load().globalSettings;
    _invalidateUploadLogTargetCache();
    _invalidateLogSettings(nextGlobal);
    safeSend('log-path-auto-updated', { logFilePath: savedPath });
    return true;
  } catch (err) {
    debugLog(`persist fallback logpath failed: ${err.message}`);
    return false;
  }
}

// Whether this hoster's successful links should land in fileuploader.log.
// Reads the LIVE uploadManager.hosterSettings (kept current via
// updateSettings) so a mid-batch toggle takes effect immediately. Falls back
// to the persisted config if no batch is active, then defaults to enabled.
function shouldLogHosterToFile(hoster) {
  const live = uploadManager && uploadManager.hosterSettings ? uploadManager.hosterSettings : null;
  if (live) return hosterLogToFileEnabled(live, hoster);
  try {
    return hosterLogToFileEnabled(configStore.load().hosterSettings, hoster);
  } catch {
    return true;
  }
}

function appendUploadLog(hoster, link, fileName) {
  const line = formatUploadLogLine(new Date(), hoster, link, fileName);
  _uploadLogQueuedSeq += 1;
  _uploadLogBuffer.push(line);
  const cloudLogSourcePath = getEffectiveUploadLogPath();
  const cloudWrite = cloudLogSync.append(cloudLogSourcePath, line).catch(() => {
    debugLog('cloud-log: local queue write failed');
  });
  cloudLogWrites.add(cloudWrite);
  void cloudWrite.finally(() => cloudLogWrites.delete(cloudWrite));
  if (!_uploadLogFlushTimer) {
    _uploadLogFlushTimer = setTimeout(() => {
      _uploadLogFlushTimer = null;
      _flushUploadLog();
    }, 500);
    _uploadLogFlushTimer.unref?.();
  }
}

function createAutomationCompletionRemovalBatcher(options = {}) {
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 3000;
  const maxBatchSize = Number.isFinite(options.maxBatchSize) ? Math.max(1, Math.floor(options.maxBatchSize)) : 100;
  const clearFn = typeof options.clear === 'function' ? options.clear : null;
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (callback, ms) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return handle;
    };
  const cancel = typeof options.cancel === 'function' ? options.cancel : (handle) => clearTimeout(handle);
  const pendingPaths = new Set();
  let timer = null;
  let flushTail = Promise.resolve();

  function clearTimer() {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  }

  function flush() {
    clearTimer();
    if (pendingPaths.size === 0) return flushTail;
    const removals = [...pendingPaths].map(filePath => ({ path: filePath }));
    pendingPaths.clear();
    if (!clearFn) return flushTail;
    const next = flushTail.then(async () => {
      try {
        await clearFn(removals);
      } catch (err) {
        try { onError(err); } catch {}
      }
    });
    flushTail = next;
    return next;
  }

  function add(filePath) {
    if (typeof filePath !== 'string' || !filePath) return;
    if (!clearFn) return;
    pendingPaths.add(filePath);
    if (pendingPaths.size >= maxBatchSize) {
      void flush();
      return;
    }
    if (timer === null) {
      timer = schedule(() => {
        timer = null;
        void flush();
      }, delayMs);
    }
  }

  return Object.freeze({
    add,
    flush,
    pendingCount: () => pendingPaths.size
  });
}

const _automationCompletionRemovalBatcher = createAutomationCompletionRemovalBatcher({
  delayMs: 3000,
  maxBatchSize: 100,
  clear: (removals) => {
    if (typeof configStore.clearAutomationCompletions !== 'function') return Promise.resolve();
    return configStore.clearAutomationCompletions(removals);
  },
  onError: (err) => {
    debugLog(`clearAutomationCompletions failed: ${err && err.message ? err.message : err}`);
  }
});

let _automationCompletionPruneStartupTimer = null;
let _automationCompletionPruneInterval = null;

function clearAutomationCompletionPruneTimers() {
  if (_automationCompletionPruneStartupTimer) {
    clearTimeout(_automationCompletionPruneStartupTimer);
    _automationCompletionPruneStartupTimer = null;
  }
  if (_automationCompletionPruneInterval) {
    clearInterval(_automationCompletionPruneInterval);
    _automationCompletionPruneInterval = null;
  }
}

async function runAutomationCompletionPrune() {
  if (quitTeardownStarted || closeFlushRequested) return null;
  if (typeof configStore.pruneMissingAutomationCompletions !== 'function') return null;
  try {
    const folderSettings = configStore.getGlobalSetting('folderMonitor') || {};
    const result = await configStore.pruneMissingAutomationCompletions({
      watchFolderPath: typeof folderSettings.folderPath === 'string' ? folderSettings.folderPath : '',
      watchFolderRecursive: folderSettings.recursive === true,
      isActivePath: hasActiveLocalUploadPath,
      signal: _quitAbortController.signal
    });
    if (result && result.removed > 0) {
      debugLog(`automation-completions prune: removed=${result.removed} remaining=${result.remaining} checkedPaths=${result.checkedPaths}`);
    }
    return result;
  } catch (error) {
    debugLog(`automation-completions prune failed: ${error && error.message ? error.message : error}`);
    return null;
  }
}

function startAutomationCompletionPruneScheduler() {
  clearAutomationCompletionPruneTimers();
  _automationCompletionPruneStartupTimer = setTimeout(() => {
    _automationCompletionPruneStartupTimer = null;
    void runAutomationCompletionPrune();
  }, 15000);
  _automationCompletionPruneStartupTimer.unref?.();
  _automationCompletionPruneInterval = setInterval(() => {
    void runAutomationCompletionPrune();
  }, 6 * 60 * 60 * 1000);
  _automationCompletionPruneInterval.unref?.();
}

async function appendUploadAuditLine(line, label) {
  return _uploadAuditWriter.append(line, label);
}

async function appendSourceCleanupAudit(event) {
  debugLog(`source-cleanup: ${event.outcome} ${event.file} trigger=${event.trigger || '-'}`);
  if ((event?.outcome === 'deleted' || event?.outcome === 'recovery-deleted') && typeof event.file === 'string' && event.file) {
    _automationCompletionRemovalBatcher.add(event.file);
  }
  return appendUploadAuditLine(`# SOURCE-CLEANUP ${JSON.stringify(event)}\r\n`, 'source-cleanup');
}

async function appendUploadPlanAudit(plan, mode) {
  debugLog(`upload-plan: mode=${mode} files=${plan.fileCount} destinations=${plan.destinationCount} uploads=${plan.plannedUploadCount}`);
  return appendUploadAuditLine(formatUploadPlanLogLine(new Date(), plan, mode), 'upload-plan');
}

function flattenHistoryForExport(history) {
  const rows = [];
  const list = Array.isArray(history) ? history : [];

  for (const batch of list) {
    const batchId = batch && batch.id ? String(batch.id) : '';
    const rawTs = batch && batch.timestamp ? String(batch.timestamp) : '';
    const parsedTs = rawTs ? new Date(rawTs) : null;
    const batchTimestamp = parsedTs && !Number.isNaN(parsedTs.getTime())
      ? parsedTs.toISOString()
      : rawTs;
    const files = Array.isArray(batch && batch.files) ? batch.files : [];

    for (const file of files) {
      const fileName = file && file.name ? String(file.name) : '';
      const filePath = file && file.path ? String(file.path) : '';
      const fileSize = Number.isFinite(Number(file && file.size)) ? Number(file.size) : '';
      const results = Array.isArray(file && file.results) ? file.results : [];

      if (results.length === 0) {
        rows.push({
          batchId,
          batchTimestamp,
          fileName,
          filePath,
          fileSize,
          hoster: '',
          status: '',
          link: '',
          error: ''
        });
        continue;
      }

      for (const result of results) {
        // Only accept real URLs. file_code alone is just an opaque ID and
        // ends up looking like "nur sone Nummerierung" in the CSV.
        const rawLink = result && (result.download_url || result.embed_url) || '';
        const link = /^https?:\/\//i.test(String(rawLink)) ? String(rawLink) : '';
        rows.push({
          batchId,
          batchTimestamp,
          fileName,
          filePath,
          fileSize,
          hoster: result && result.hoster ? String(result.hoster) : '',
          status: result && result.status ? String(result.status) : '',
          link,
          error: result && (result.error || result.message) ? String(result.error || result.message) : ''
        });
      }
    }
  }

  return rows;
}

function toCsvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[\t\r\n]|^\s*[=+\-@]/.test(text)) text = `'${text}`;
  if (!/[",\r\n\t]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function buildHistoryCsv(rows) {
  const header = [
    'Batch ID',
    'Batch Timestamp',
    'File Name',
    'File Path',
    'File Size Bytes',
    'Hoster',
    'Status',
    'Link',
    'Error'
  ];
  const lines = [header.map(toCsvCell).join(',')];
  for (const row of rows) {
    lines.push([
      row.batchId,
      row.batchTimestamp,
      row.fileName,
      row.filePath,
      row.fileSize,
      row.hoster,
      row.status,
      row.link,
      row.error
    ].map(toCsvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

// --- Multi-account helpers ---
function hosterAccountHasCreds(name, account) {
  if (!account) return false;
  if (account.authType === 'api') return !!account.apiKey;
  if (account.authType === 'login') return !!(account.username && account.password);
  // Fallback for old format
  if (name === 'vidmoly.me') return !!(account.username && account.password);
  if (name === 'voe.sx' || name === 'doodstream.com') return !!(account.username && account.password) || !!account.apiKey;
  if (name === 'clouddrop.cc') return !!account.apiKey;
  return !!account.apiKey;
}

function getNextFallbackAccount(config, hosterName, failedAccountId) {
  _accountCooldowns.releaseExpired();
  const failedKeys = new Set([
    ..._accountCooldowns.activeKeys(),
    ...(uploadManager?.getFailedAccountKeys() || [])
  ]);
  const preferred = uploadManager?.getOverride(hosterName) || _sessionAccountOverrides.get(hosterName);
  return selectFallbackAccount({
    accounts: config.hosters?.[hosterName],
    hoster: hosterName,
    currentAccountId: failedAccountId,
    failedKeys,
    preferredAccountId: preferred?.id,
    hasCreds: hosterAccountHasCreds
  });
}

function buildAccountPools(config) {
  const pools = {};
  const all = config && config.hosters ? config.hosters : {};
  for (const [hoster, accounts] of Object.entries(all)) {
    if (!Array.isArray(accounts)) continue;
    const usable = accounts.filter(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
    if (usable.length > 0) pools[hoster] = usable;
  }
  return pools;
}

function buildTaskFromAccount(hoster, account, extra) {
  const auth = selectUploadAuth(hoster, account);
  const task = {
    ...extra,
    hoster,
    accountId: account.id,
    accountLabel: account.label || '',
    authType: account.authType || (auth.apiKey && !auth.username ? 'api' : (auth.username ? 'login' : '')),
    ...auth
  };
  return task;
}

let _rotationCursors = null;
function rotationCursors() {
  if (_rotationCursors === null) {
    const persisted = configStore.load().rotationCursors;
    _rotationCursors = (persisted && typeof persisted === 'object') ? { ...persisted } : {};
  }
  return _rotationCursors;
}

function makeAccountPicker(config) {
  _accountCooldowns.releaseExpired();
  return createAccountPicker({
    hosters: config.hosters,
    hosterSettings: config.hosterSettings,
    hasCreds: hosterAccountHasCreds,
    indices: rotationCursors(),
    cooldownController: _accountCooldowns
  });
}

const ROTATION_CURSORS_DEBOUNCE_MS = 60_000;

function persistRotation(pick) {
  if (!pick.dirty()) return;
  _rotationCursors = { ...rotationCursors(), ...pick.indices() };
  configStore.scheduleRotationCursorsSave(
    _rotationCursors,
    ROTATION_CURSORS_DEBOUNCE_MS,
    error => debugLog(`rotation cursor save failed: ${error.message}`)
  );
}

function buildUploadTasks(config, files, hosters, pick) {
  const tasks = [];
  for (const file of files) {
    for (const hoster of hosters) {
      const account = pick(hoster);
      if (!account) { debugLog(`  skip ${hoster}: no enabled account with creds`); continue; }
      tasks.push(buildTaskFromAccount(hoster, account, { file }));
    }
  }
  return tasks;
}

function buildUploadTasksFromJobs(config, jobs, pick) {
  if (!Array.isArray(jobs)) return [];
  const tasks = [];
  for (const job of jobs) {
    if (!job || !job.file || !job.hoster) continue;
    const account = pick(job.hoster);
    if (!account) { debugLog(`  skip ${job.hoster}: no enabled account`); continue; }
    const isMega = job.sourceType === 'mega' && job.megaMeta && typeof job.megaMeta === 'object';
    tasks.push(buildTaskFromAccount(job.hoster, account, {
      file: job.file,
      jobId: job.id || job.jobId || null,
      sourceCleanupToken: isMega ? null : (job.sourceCleanupToken || null),
      ...(isMega ? {
        sourceType: 'mega',
        megaMeta: job.megaMeta,
        displayName: job.megaMeta.fileName || job.fileName || '',
        remoteResume: job.remoteResume && typeof job.remoteResume === 'object' ? job.remoteResume : null
      } : {})
    }));
  }
  return tasks;
}

function clampMegaInt(val, fallback, min, max) {
  if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeMegaSettingsForRenderer(mega) {
  const src = mega && typeof mega === 'object' ? mega : {};
  const bridge = normalizeCloudDropBridgeSettings(src.cloudDropBridge || {});
  const hasBridgeToken = typeof bridge.token === 'string' && bridge.token.trim().length > 0;
  const hasRdKey = typeof src.realDebridApiKey === 'string' && src.realDebridApiKey.trim().length > 0;
  const downloadMode = normalizeMegaDownloadMode(src.downloadMode, src.smartProxyEnabled);
  const proxyMaxParallelSlots = resolveMegaProxySlots(src, null);
  const proxyUrlRefreshMinutes = clampMegaInt(src.proxyUrlRefreshMinutes, 15, 5, 1440);
  const usePublicProxyFallback = src.usePublicProxyFallback !== false;
  const proxyAutoImportMdd = src.proxyAutoImportMdd === true;
  const rawProxiesSource = typeof src.customProxiesEnc === 'string' && src.customProxiesEnc.trim().length > 0
    ? src.customProxiesEnc
    : (typeof src.smartProxyConfig === 'string' ? src.smartProxyConfig : '');
  const proxySummary = summarizeProxyText(rawProxiesSource);
  const rawProxyUrl = typeof src.customProxyUrlEnc === 'string' && src.customProxyUrlEnc.trim().length > 0
    ? src.customProxyUrlEnc
    : (proxySummary.listUrls[0] || extractLegacyProxyListUrl(src.customProxiesEnc) || extractLegacyProxyListUrl(src.smartProxyConfig));
  const maskedUrl = maskProxyListUrl(rawProxyUrl);
  const savedProxyCount = proxySummary.validCount > 0 ? proxySummary.validCount : proxySummary.listUrlCount;
  const mddInfo = inspectMddProxyListSync();
  return {
    maxConcurrentFiles: clampMegaInt(src.maxConcurrentFiles, 12, 1, 100),
    maxActiveMegaDownloads: clampMegaInt(src.maxActiveMegaDownloads, 2, 1, 24),
    maxDiskGb: clampMegaInt(src.maxDiskGb, 80, 5, 250),
    directConcurrency: clampMegaInt(src.directConcurrency, 8, 1, 16),
    proxyConcurrency: proxyMaxParallelSlots,
    proxyMaxParallelSlots,
    downloadMode,
    proxyUrlRefreshMinutes,
    usePublicProxyFallback,
    proxyAutoImportMdd,
    directChunkSizeMb: clampMegaInt(src.directChunkSizeMb, 16, 2, 32),
    preferVoeNative: src.preferVoeNative === true,
    byseViaVoeChain: src.byseViaVoeChain === true,
    realDebridApiKey: '',
    hasRealDebridApiKey: hasRdKey,
    realDebridEnabled: hasRdKey,
    smartProxyEnabled: downloadMode !== 'direct-only',
    smartProxyConfig: '',
    customProxiesEnc: '',
    customProxyUrlEnc: '',
    customProxyCount: savedProxyCount,
    customProxiesCount: savedProxyCount,
    hasCustomProxies: savedProxyCount > 0,
    customProxiesListUrlCount: proxySummary.listUrlCount,
    customProxiesHasAuth: proxySummary.hasAuth,
    customProxiesProtocols: proxySummary.protocols,
    hasCustomProxyUrl: maskedUrl.hasUrl,
    customProxyUrlMasked: maskedUrl.masked,
    customProxyUrlHost: maskedUrl.host,
    mddProxyListDetected: mddInfo.detected,
    hasMddProxyList: mddInfo.detected,
    mddProxyListCount: mddInfo.count,
    recheck509Minutes: clampMegaInt(src.recheck509Minutes, 60, 1, 1440),
    tempDir: typeof src.tempDir === 'string' ? src.tempDir : '',
    stageDir: typeof src.stageDir === 'string' ? src.stageDir : '',
    cloudDropBridge: {
      enabled: bridge.enabled === true,
      baseUrl: bridge.baseUrl || DEFAULT_CLOUDDROP_BRIDGE_SETTINGS.baseUrl,
      clientName: bridge.clientName || String(os.hostname() || '').trim().slice(0, 64),
      token: '',
      hasToken: hasBridgeToken,
      autoStart: bridge.autoStart !== false,
      skipDuplicates: bridge.skipDuplicates === true,
      hosters: Array.isArray(bridge.hosters) ? bridge.hosters.filter(h => h !== 'clouddrop.cc') : [],
      hostersUpdatedAt: bridge.hostersUpdatedAt || null
    }
  };
}

function sanitizeGlobalSettingsForRenderer(globalSettings) {
  if (!globalSettings || typeof globalSettings !== 'object') return {};
  const rawCloudLog = globalSettings.cloudLogSync && typeof globalSettings.cloudLogSync === 'object'
    ? globalSettings.cloudLogSync
    : null;
  const cloudLogSync = rawCloudLog
    ? {
        ...rawCloudLog,
        apiKey: '',
        hasApiKey: typeof rawCloudLog.apiKey === 'string' && rawCloudLog.apiKey.trim().length > 0
      }
    : undefined;
  return {
    ...globalSettings,
    ...(cloudLogSync ? { cloudLogSync } : {}),
    mega: sanitizeMegaSettingsForRenderer(globalSettings.mega)
  };
}

function filterLocalSourceCleanupGroups(groups, jobs) {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const megaJobIds = new Set(
    (Array.isArray(jobs) ? jobs : [])
      .filter(j => j && j.sourceType === 'mega' && j.id)
      .map(j => j.id)
  );
  return groups.filter(group => {
    if (!group || typeof group !== 'object') return false;
    if (typeof group.file === 'string' && group.file.startsWith('mega://')) return false;
    if (Array.isArray(group.jobs) && group.jobs.some(j => j && megaJobIds.has(j.jobId))) return false;
    return true;
  });
}

async function registerAutomationCompletionJobs(manager, jobs) {
  if (!manager || !Array.isArray(jobs)) return;
  if (!manager._automationCompletionMetadata) manager._automationCompletionMetadata = new Map();
  const folderSettings = configStore.getGlobalSetting('folderMonitor') || {};
  const candidates = jobs.filter(job => {
    if (job?.sourceType === 'mega') return false;
    const monitoredManualJob = folderSettings.enabled === true && isPathWithinAutomationFolder(job?.file, folderSettings.folderPath, folderSettings.recursive === true);
    return (job?.automationAdmission === true || monitoredManualJob) && job.id && job.file && job.hoster;
  });
  let cursor = 0;
  const hasFiniteMetadata = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  async function worker() {
    while (cursor < candidates.length) {
      const job = candidates[cursor++];
      const sourceSize = job.sourceSize ?? job.automationSize ?? job.bytesTotal;
      const sourceMtimeMs = job.sourceMtimeMs ?? job.automationMtimeMs;
      let size = hasFiniteMetadata(sourceSize) ? Number(sourceSize) : Number.NaN;
      let mtimeMs = hasFiniteMetadata(sourceMtimeMs) ? Number(sourceMtimeMs) : Number.NaN;
      const fileIdentity = job.sourceFileIdentity || '';
      if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) {
        try {
          const stat = await fs.promises.stat(job.file);
          size = Number(stat.size);
          mtimeMs = Number(stat.mtimeMs);
        } catch {}
      }
      if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) continue;
      manager._automationCompletionMetadata.set(job.id, {
        path: job.file,
        size,
        mtimeMs,
        ...(fileIdentity ? { fileIdentity } : {}),
        hoster: job.hoster
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, candidates.length) }, worker));
}

function extractHealthUploadServerUrl(payload, apiBase) {
  const helper = hostersModule.extractUploadServerUrl || hostersModule.__test?.extractUploadServerUrl;
  if (typeof helper === 'function') return helper(payload, apiBase);
  const raw = payload && typeof payload === 'object' ? payload.result : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  return null;
}

function createHealthAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

async function checkDoodstreamHealth(hosterConfig, otp, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw createHealthAbortError();
  const auth = selectUploadAuth('doodstream.com', hosterConfig);
  const apiKey = auth.apiKey ? String(auth.apiKey).trim() : '';

  if (!apiKey && auth.username && auth.password) {
    return doodstreamHealthCoordinator.check({
      username: String(auth.username).trim(),
      password: String(auth.password).trim(),
      otp,
      requestNewChallenge: options.requestNewOtp === true,
      forceRefresh: !otp && options.requestNewOtp !== true,
      bypassReadyCache: !otp && options.requestNewOtp !== true,
      signal
    });
  }

  if (!apiKey) {
    return { status: 'error', message: 'Login oder API Key fehlt' };
  }

  const apiBase = HOSTER_CONFIGS['doodstream.com'].apiBase;

  const accountRes = await fetch(`${apiBase}/api/account/info?key=${encodeURIComponent(apiKey)}`, {
    method: 'GET',
    redirect: 'follow',
    signal
  });
  const accountPayload = await accountRes.json().catch(() => null);
  if (signal?.aborted) throw createHealthAbortError();
  if (!accountPayload || typeof accountPayload !== 'object') {
    return { status: 'error', message: `Account-Check lieferte kein gültiges JSON (HTTP ${accountRes.status})` };
  }

  const accountApiStatus = Number(accountPayload.status || 0);
  if (accountRes.status < 200 || accountRes.status >= 300 || accountApiStatus !== 200) {
    return {
      status: 'error',
      message: normalizeApiError(accountPayload, `Account-Check fehlgeschlagen (HTTP ${accountRes.status})`)
    };
  }

  const serverRes = await fetch(`${apiBase}/api/upload/server?key=${encodeURIComponent(apiKey)}`, {
    method: 'GET',
    redirect: 'follow',
    signal
  });
  const serverPayload = await serverRes.json().catch(() => null);
  if (signal?.aborted) throw createHealthAbortError();
  if (!serverPayload || typeof serverPayload !== 'object') {
    if (serverRes.status === 401 || serverRes.status === 403 || serverRes.status === 507) {
      return { status: 'error', message: `Upload-Server abgelehnt (HTTP ${serverRes.status})` };
    }
    return { status: 'warn', message: 'Upload-Server-Check lieferte kein gültiges JSON' };
  }

  const serverMsg = String(serverPayload.msg || serverPayload.message || '').trim();
  const serverApiStatus = Number(serverPayload.status || 0);
  const effectiveServerStatus = serverApiStatus >= 400
    ? serverApiStatus
    : (serverRes.status >= 400 ? serverRes.status : serverApiStatus);
  if (effectiveServerStatus === 507 || isStorageExhaustedMessage(serverMsg)) {
    if (!signal?.aborted && hosterConfig?.id) {
      _accountCooldowns.markFailure({ hoster: 'doodstream.com', accountId: hosterConfig.id, mode: 'storage-exhausted' });
    }
    return { status: 'error', message: serverMsg || 'Account-Speicher voll (HTTP 507)' };
  }
  if (effectiveServerStatus === 401 || effectiveServerStatus === 403 || /upload.*disabled|disabled.*upload|forbidden/i.test(serverMsg)) {
    return { status: 'error', message: serverMsg || `Upload für diesen Account abgelehnt (HTTP ${effectiveServerStatus || 403})` };
  }

  const serverUrl = extractHealthUploadServerUrl(serverPayload, apiBase);
  if (serverUrl && (serverRes.status >= 200 && serverRes.status < 300) && !(serverApiStatus >= 400)) {
    return { status: 'ok', message: 'API Key gültig, Upload-Server verfügbar' };
  }

  if (/no servers available/i.test(serverMsg)) {
    return {
      status: 'warn',
      message: 'API Key gültig, aktuell kein Server von API (Uploader nutzt Fallback)'
    };
  }

  if (effectiveServerStatus >= 400) {
    return { status: 'error', message: serverMsg || `Upload-Server-Check fehlgeschlagen (HTTP ${effectiveServerStatus})` };
  }

  return {
    status: 'warn',
    message: serverMsg || 'API Key gültig, Upload-Server aktuell nicht geliefert'
  };
}

async function checkVidmolyHealth(hosterConfig, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw createHealthAbortError();
  const username = hosterConfig && hosterConfig.username
    ? String(hosterConfig.username).trim()
    : '';
  const password = hosterConfig && hosterConfig.password
    ? String(hosterConfig.password).trim()
    : '';

  if (!username || !password) {
    return { status: 'error', message: 'Username oder Passwort fehlt' };
  }

  const uploader = new VidmolyUploader();
  await uploader.login(username, password, { signal });
  if (signal?.aborted) throw createHealthAbortError();
  const { uploadUrl, fileFieldName } = await uploader.getUploadParams(signal);

  if (!uploadUrl || !/^https?:\/\//i.test(uploadUrl)) {
    return { status: 'error', message: 'Upload-URL wurde nicht erkannt' };
  }

  return {
    status: 'ok',
    message: `Login ok, Upload-Form bereit (Dateifeld: ${fileFieldName || 'file'})`
  };
}

const VOE_STORAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const _voeStorageCache = new Map();

function clearVoeStorageCache(accountId) {
  if (accountId !== undefined && accountId !== null) {
    _voeStorageCache.delete(String(accountId));
    return;
  }
  _voeStorageCache.clear();
}

async function fetchVoeAccountStorage(account, options = {}) {
  if (!account || typeof account !== 'object') return null;
  const username = String(account.username || account.email || '').trim();
  const password = String(account.password || '');
  if (!username || !password) return null;
  const cacheKey = account.id ? String(account.id) : `user:${username}`;
  const now = Date.now();
  if (!options.forceRefresh) {
    const cached = _voeStorageCache.get(cacheKey);
    if (cached && now - cached.checkedAt < VOE_STORAGE_CACHE_TTL_MS) {
      return cached.storage;
    }
    if (cached) _voeStorageCache.delete(cacheKey);
  }
  if (options.signal && options.signal.aborted) {
    throw createHealthAbortError();
  }
  const uploader = new VoeUploader();
  await uploader.login(username, password, options.signal);
  if (options.signal && options.signal.aborted) {
    throw createHealthAbortError();
  }
  const { storage } = await uploader._getUploadParams(options.signal);
  if (options.signal && options.signal.aborted) {
    throw createHealthAbortError();
  }
  if (storage) {
    _voeStorageCache.set(cacheKey, { storage, checkedAt: Date.now() });
  }
  return storage || null;
}

async function readAccountStorage(hoster, accountId) {
  const account = buildAccountPools({ hosters: configStore.getHosters() })[hoster]?.find(entry => entry.id === accountId);
  if (!account) return null;
  if (hoster === 'byse.sx') {
    return withTimeout(signal => fetchByseAccountStorage(account, { forceRefresh: true, signal }), HEALTH_CHECK_TIMEOUT, 'Byse-Check');
  }
  if (hoster === 'voe.sx') {
    return getVoeStorageBytes(await withTimeout(
      signal => fetchVoeAccountStorage({ ...account, ...selectUploadAuth(hoster, account) }, { forceRefresh: true, signal }),
      HEALTH_CHECK_TIMEOUT,
      'VOE-Check'
    ));
  }
  return null;
}

async function checkVoeHealth(hosterConfig, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw createHealthAbortError();
  const auth = selectUploadAuth('voe.sx', hosterConfig);
  const username = auth.username ? String(auth.username).trim() : '';
  const password = auth.password ? String(auth.password).trim() : '';

  if (!username || !password) {
    const apiKey = auth.apiKey ? String(auth.apiKey).trim() : '';
    if (!apiKey) {
      return { status: 'error', message: 'Login oder API Key fehlt' };
    }
    const voeConfig = HOSTER_CONFIGS['voe.sx'] || {};
    const apiBase = voeConfig.apiBase || 'https://voe.sx';
    const endpoints = Array.isArray(voeConfig.serverEndpoints) && voeConfig.serverEndpoints.length > 0
      ? voeConfig.serverEndpoints
      : ['/api/upload/server', '/api/v1/upload/server'];
    let lastMsg = '';
    for (const endpoint of endpoints) {
      if (signal?.aborted) throw createHealthAbortError();
      const res = await fetch(`${apiBase}${endpoint}?key=${encodeURIComponent(apiKey)}`, {
        method: 'GET',
        redirect: 'follow',
        signal
      });
      const data = await res.json().catch(() => null);
      if (signal?.aborted) throw createHealthAbortError();
      const msg = data && (data.msg || data.message) ? String(data.msg || data.message).trim() : '';
      const apiStatus = Number(data?.status || 0);
      const effectiveStatus = apiStatus >= 400 ? apiStatus : (res.status >= 400 ? res.status : apiStatus);
      const isHttpOk = res.status >= 200 && res.status < 300;
      const isApiError = effectiveStatus >= 400 || data?.success === false;
      const serverUrl = extractHealthUploadServerUrl(data, apiBase);
      if (isHttpOk && !isApiError && serverUrl) {
        return { status: 'ok', message: 'API Key gültig, Upload-Server verfügbar' };
      }
      if (effectiveStatus === 507 || isStorageExhaustedMessage(msg)) {
        if (!signal?.aborted && hosterConfig?.id) {
          _accountCooldowns.markFailure({ hoster: 'voe.sx', accountId: hosterConfig.id, mode: 'storage-exhausted' });
        }
        return { status: 'warn', message: 'Speicher voll - Account pausiert' };
      }
      if (/no servers/i.test(msg)) {
        return { status: 'warn', message: 'API Key gültig, aktuell kein Server verfügbar' };
      }
      if (msg) lastMsg = msg;
      if (effectiveStatus === 401 || effectiveStatus === 403) {
        return { status: 'error', message: msg || `API Key ungültig (HTTP ${effectiveStatus})` };
      }
    }
    return { status: 'error', message: lastMsg || 'API Key ungültig oder Server nicht erreichbar' };
  }

  const uploader = new VoeUploader();
  await uploader.login(username, password, signal);
  if (signal?.aborted) throw createHealthAbortError();
  const { csrfToken, storage } = await uploader._getUploadParams(signal);
  if (signal?.aborted) throw createHealthAbortError();

  if (!csrfToken) {
    return { status: 'error', message: 'Login ok, aber Upload-Seite liefert kein CSRF-Token' };
  }

  if (storage && hosterConfig.id) {
    _voeStorageCache.set(String(hosterConfig.id), { storage, checkedAt: Date.now() });
  }
  if (storage && isVoeStorageFull(storage)) {
    if (hosterConfig.id) {
      _accountCooldowns.markFailure({ hoster: 'voe.sx', accountId: hosterConfig.id, mode: 'storage-exhausted' });
    }
    return {
      status: 'warn',
      message: 'Speicher voll - Account pausiert',
      storage
    };
  }
  if (storage && hosterConfig.id) {
    await _accountCooldowns.reenableIfFreeSpace('voe.sx', hosterConfig.id, () => true);
  }

  return {
    status: 'ok',
    message: 'Login ok, Upload-Seite bereit',
    storage
  };
}

async function checkByseHealth(hosterConfig, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw createHealthAbortError();
  const apiKey = hosterConfig && hosterConfig.apiKey
    ? String(hosterConfig.apiKey).trim()
    : '';

  if (!apiKey) {
    return { status: 'error', message: 'API Key fehlt' };
  }

  const apiBase = 'https://api.byse.sx';

  const [serverOutcome, storageOutcome] = await Promise.allSettled([
    (async () => {
      const serverRes = await fetch(`${apiBase}/upload/server?key=${encodeURIComponent(apiKey)}`, {
        method: 'GET',
        redirect: 'follow',
        signal
      });
      const serverPayload = await serverRes.json().catch(() => null);
      return { serverRes, serverPayload };
    })(),
    fetchByseAccountStorage(hosterConfig, { forceRefresh: true, signal })
  ]);

  if (signal?.aborted) throw createHealthAbortError();
  if (serverOutcome.status === 'rejected') {
    throw serverOutcome.reason;
  }

  const { serverRes, serverPayload } = serverOutcome.value;
  const storage = storageOutcome.status === 'fulfilled' ? storageOutcome.value : null;

  if (!serverPayload || typeof serverPayload !== 'object') {
    if (serverRes.status === 507 || (storage && isByseStorageFull(storage))) {
      if (hosterConfig.id) {
        _accountCooldowns.markFailure({ hoster: 'byse.sx', accountId: hosterConfig.id, mode: 'storage-exhausted' });
      }
      return { status: 'warn', message: 'Speicher voll - Account pausiert', storage };
    }
    return { status: 'error', message: `API lieferte kein gültiges JSON (HTTP ${serverRes.status})`, storage };
  }

  const msg = String(serverPayload.msg || serverPayload.message || '').trim();
  const apiStatus = Number(serverPayload.status || 0);
  const effectiveStatus = apiStatus >= 400 ? apiStatus : (serverRes.status >= 400 ? serverRes.status : apiStatus);
  const storageExhausted = effectiveStatus === 507
    || isStorageExhaustedMessage(msg)
    || Boolean(storage && isByseStorageFull(storage));

  if (storageExhausted) {
    if (hosterConfig.id) {
      _accountCooldowns.markFailure({ hoster: 'byse.sx', accountId: hosterConfig.id, mode: 'storage-exhausted' });
    }
    return { status: 'warn', message: 'Speicher voll - Account pausiert', storage };
  }

  const serverUrl = extractHealthUploadServerUrl(serverPayload, apiBase);
  const hasServerUrl = Boolean(serverUrl);
  const isHttpOk = serverRes.status >= 200 && serverRes.status < 300;
  const isApiError = effectiveStatus >= 400 || serverPayload.success === false;
  const isServerOk = isHttpOk && !isApiError && (hasServerUrl || /^ok$/i.test(msg));

  if (isServerOk) {
    if (storage && hosterConfig.id) {
      await _accountCooldowns.reenableIfFreeSpace('byse.sx', hosterConfig.id, () => true);
    }
    return {
      status: 'ok',
      message: hasServerUrl ? 'API Key gültig, Upload-Server verfügbar' : 'API Key gültig',
      storage
    };
  }

  if (msg) {
    return { status: 'error', message: msg, storage };
  }

  return {
    status: 'error',
    message: effectiveStatus >= 400
      ? `API-Fehler (HTTP ${effectiveStatus})`
      : 'API Key ungültig oder Server nicht erreichbar',
    storage
  };
}

async function checkClouddropHealth(hosterConfig, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) throw createHealthAbortError();
  const apiKey = hosterConfig && hosterConfig.apiKey
    ? String(hosterConfig.apiKey).trim()
    : '';
  if (!apiKey) return { status: 'error', message: 'API Key fehlt' };
  try {
    const uploader = new ClouddropUploader(apiKey);
    await uploader.checkAuth(signal);
    return { status: 'ok', message: 'API Key gültig' };
  } catch (err) {
    if (signal?.aborted) throw createHealthAbortError();
    return { status: 'error', message: err && err.message ? err.message : 'Clouddrop Auth fehlgeschlagen' };
  }
}

async function runHosterHealthCheck(config, requestedChecks, onResult = null) {
  const allowed = ['doodstream.com', 'vidmoly.me', 'voe.sx', 'byse.sx', 'clouddrop.cc'];
  const hostersMap = config && config.hosters && typeof config.hosters === 'object' ? config.hosters : {};

  let checks;
  if (!Array.isArray(requestedChecks) || requestedChecks.length === 0) {
    checks = [];
    for (const name of allowed) {
      const accounts = hostersMap[name];
      if (Array.isArray(accounts)) {
        for (const acc of accounts) {
          if (acc && acc.enabled !== false && hosterAccountHasCreds(name, acc)) checks.push({ hoster: name, accountId: acc.id });
        }
      }
    }
  } else if (typeof requestedChecks[0] === 'string') {
    checks = [];
    for (const name of requestedChecks) {
      const accounts = hostersMap[name];
      if (Array.isArray(accounts)) {
        for (const acc of accounts) {
          if (acc && acc.enabled !== false && hosterAccountHasCreds(name, acc)) checks.push({ hoster: name, accountId: acc.id });
        }
      }
    }
  } else {
    checks = requestedChecks;
  }

  {
    const seen = new Set();
    const cleaned = [];
    for (const c of checks) {
      if (!c || !c.hoster) continue;
      if (!c.accountId) { cleaned.push({ ...c, _invalid: true }); continue; }
      const key = `${c.hoster}|${c.accountId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push(c);
    }
    checks = cleaned;
  }

  const runOne = async ({ hoster, accountId, otp, requestNewOtp, _invalid }) => {
    if (_invalid) {
      return { hoster, accountId, status: 'error', message: 'Account-ID fehlt im Check-Payload' };
    }
    if (!allowed.includes(hoster)) {
      return { hoster, accountId, status: 'skipped', message: 'Kein Health-Check für diesen Hoster' };
    }
    const accounts = hostersMap[hoster];
    const hosterConfig = Array.isArray(accounts) ? accounts.find(a => a && a.id === accountId) : null;
    try {
      const result = await _dispatchHealthCheck(hoster, hosterConfig, otp || '', {
        requestNewOtp: requestNewOtp === true
      });
      return { hoster, accountId, ...result };
    } catch (err) {
      return { hoster, accountId, status: 'error', message: err && err.message ? err.message : 'Health-Check fehlgeschlagen' };
    }
  };

  const groups = new Map();
  for (const c of checks) {
    if (!groups.has(c.hoster)) groups.set(c.hoster, []);
    groups.get(c.hoster).push(c);
  }
  const PARALLEL_API_HEALTH_HOSTERS = new Set(['byse.sx', 'clouddrop.cc']);
  const groupResults = await Promise.all(Array.from(groups.entries()).map(async ([hoster, group]) => {
    const out = new Array(group.length);
    const concurrency = PARALLEL_API_HEALTH_HOSTERS.has(hoster) ? Math.min(3, group.length) : 1;
    let cursor = 0;
    const worker = async () => {
      while (cursor < group.length) {
        const index = cursor++;
        const result = await runOne(group[index]);
        out[index] = result;
        if (typeof onResult === 'function') {
          try { onResult(result); } catch {}
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return out;
  }));
  const indexByCheck = new Map();
  groupResults.flat().forEach((r) => { indexByCheck.set(`${r.hoster}|${r.accountId || ''}`, r); });
  const results = checks.map(c => indexByCheck.get(`${c.hoster}|${c.accountId || ''}`));

  return { checkedAt: new Date().toISOString(), results };
}

function clampWindowToDisplayWorkArea(win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
  try {
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay();
    const area = display && display.workArea;
    if (!area) return;
    const resizable = typeof win.isResizable === 'function' ? win.isResizable() : true;
    const width = resizable ? Math.min(bounds.width, area.width) : bounds.width;
    const height = resizable ? Math.min(bounds.height, area.height) : bounds.height;
    const maxX = Math.max(area.x, area.x + area.width - width);
    const maxY = Math.max(area.y, area.y + area.height - height);
    const x = Math.min(Math.max(bounds.x, area.x), maxX);
    const y = Math.min(Math.max(bounds.y, area.y), maxY);
    if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
      win.setBounds({ x, y, width, height });
    }
  } catch {}
}

function acquireUploadPowerSaveBlocker() {
  if (_uploadPowerSaveBlockerId !== null) return;
  try {
    if (powerSaveBlocker && typeof powerSaveBlocker.start === 'function') {
      _uploadPowerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } catch {
    _uploadPowerSaveBlockerId = null;
  }
}

function releaseUploadPowerSaveBlocker() {
  if (_uploadPowerSaveBlockerId === null) return;
  const id = _uploadPowerSaveBlockerId;
  _uploadPowerSaveBlockerId = null;
  try {
    if (powerSaveBlocker && typeof powerSaveBlocker.stop === 'function') {
      if (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(id)) {
        powerSaveBlocker.stop(id);
      }
    }
  } catch {}
}

function handleDisplayMetricsChange() {
  if (quitTeardownStarted) return;
  clampWindowToDisplayWorkArea(mainWindow);
  clampWindowToDisplayWorkArea(dropTargetWindow);
  if (mainWindow && !mainWindow.isDestroyed()) {
    void settleWindowContentAfterShow(mainWindow);
  }
}

function ensureStatisticsReady() {
  if (!statisticsReady) {
    statisticsReady = Promise.resolve()
      .then(() => uploadStatistics.init(() => configStore.loadHistory()))
      .catch((error) => {
        statisticsReady = null;
        throw error;
      });
  }
  return statisticsReady;
}

async function settleWindowContentAfterShow(window) {
  if (!window || window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return;
  let viewport = null;
  try {
    viewport = await window.webContents.executeJavaScript('[window.innerWidth, window.innerHeight]');
  } catch {}
  if (window.isDestroyed()) return;
  const [contentWidth, contentHeight] = window.getContentSize();
  const zoom = window.webContents.getZoomFactor() || 1;
  const measured = Array.isArray(viewport) && viewport.length === 2;
  const mismatch = !measured
    || Math.abs(Math.round(viewport[0] * zoom) - contentWidth) > 2
    || Math.abs(Math.round(viewport[1] * zoom) - contentHeight) > 2;
  const remoteSession = process.platform === 'win32' && /^RDP-/i.test(process.env.SESSIONNAME || '');
  logInfo(`window-content: viewport=${measured ? viewport.join('x') : 'unknown'} content=${contentWidth}x${contentHeight} zoom=${zoom} rdp=${remoteSession}`);
  if (!mismatch && !remoteSession) return;
  const bounds = window.getBounds();
  window.setBounds({ ...bounds, width: bounds.width + 1 });
  window.setBounds(bounds);
}

function createWindow() {
  startupDiagnostics.write('window-create');
  const startupWindow = createStartupWindow(BrowserWindow, {
    title: `Multi-Hoster-Uploader | v.${app.getVersion()}${app.isPackaged ? '' : ' | Entwicklerversion'}`,
    width: 1100,
    height: 750,
    minWidth: 800,
    minHeight: 550,
    backgroundColor: '#0f0f0f',
    icon: path.join(__dirname, 'assets', 'app_icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  mainWindow = startupWindow.window;
  const diagnosticWindow = mainWindow;
  const diagnosticTimers = [];
  let diagnosticProbeRunning = false;
  let crashDialogOpen = false;
  const probeStartup = async (checkpoint) => {
    if (diagnosticProbeRunning || diagnosticWindow.isDestroyed() || diagnosticWindow.webContents.isDestroyed()) return;
    diagnosticProbeRunning = true;
    const generation = folderMonitorRendererGeneration;
    const bounded = async (promise) => {
      let timer;
      try {
        return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('STARTUP_PROBE_TIMEOUT')), 2500); })]);
      } finally { clearTimeout(timer); }
    };
    try {
      const dom = await bounded(diagnosticWindow.webContents.executeJavaScript(`(() => {
        const body = document.body;
        const header = document.querySelector('.app-header');
        const bounds = header?.getBoundingClientRect();
        return { readyState: document.readyState, apiAvailable: typeof window.api === 'object', bodyBackground: body ? getComputedStyle(body).backgroundColor : null, styleSheetCount: document.styleSheets.length, headerVisible: !!bounds && bounds.width > 0 && bounds.height > 0, viewportWidth: innerWidth, viewportHeight: innerHeight };
      })()`));
      startupDiagnostics.write('dom-probe', { checkpoint, generation, initialized: closeHandshakeReady, windowVisible: diagnosticWindow.isVisible(), windowMinimized: diagnosticWindow.isMinimized(), ...dom });
    } catch {
      startupDiagnostics.write('dom-probe-unavailable', { checkpoint, generation, initialized: closeHandshakeReady });
      if (checkpoint >= 30000 && generation === folderMonitorRendererGeneration) recordStartupIncident('renderer-no-response');
    }
    if (checkpoint >= 30000 && !closeHandshakeReady && generation === folderMonitorRendererGeneration) recordStartupIncident('startup-incomplete');
    try {
      if (diagnosticWindow.isVisible() && !diagnosticWindow.isMinimized()) {
        const image = await bounded(diagnosticWindow.webContents.capturePage());
        const pixels = summarizeStartupPixels(image);
        startupDiagnostics.write('paint-probe', { checkpoint, generation, ...pixels });
        if (checkpoint >= 10000 && pixels.whiteRatio >= 0.98 && generation === folderMonitorRendererGeneration) recordStartupIncident('white-window');
      } else {
        startupDiagnostics.write('paint-probe-skipped', { checkpoint, generation, windowVisible: diagnosticWindow.isVisible(), windowMinimized: diagnosticWindow.isMinimized() });
      }
    } catch {
      startupDiagnostics.write('paint-probe-unavailable', { checkpoint, generation });
    } finally { diagnosticProbeRunning = false; }
  };
  for (const checkpoint of [3000, 10000, 30000]) {
    const timer = setTimeout(() => { void probeStartup(checkpoint); }, checkpoint);
    timer.unref?.();
    diagnosticTimers.push(timer);
  }
  diagnosticWindow.on('closed', () => {
    diagnosticTimers.forEach(clearTimeout);
    startupDiagnostics.write('window-closed', { initialized: closeHandshakeReady });
  });
  diagnosticWindow.on('show', () => startupDiagnostics.write('window-shown', { initialized: closeHandshakeReady }));
  diagnosticWindow.once('ready-to-show', () => startupDiagnostics.write('first-render-ready'));
  diagnosticWindow.webContents.on('dom-ready', () => startupDiagnostics.write('document-ready'));
  diagnosticWindow.webContents.on('preload-error', () => {
    startupDiagnostics.write('preload-failed');
    recordStartupIncident('preload-failed');
  });
  closePreparationAttempt++;
  closeFlushApproved = false;
  closeFlushRequested = false;
  closeHandshakeReady = false;
  folderMonitorLifecycleGeneration = 0;
  folderMonitorRendererGeneration = 0;
  folderMonitorRendererReadyGeneration = null;
  folderMonitorStartupReconcile = null;
  closeQuiesceOwnerAttempt = null;
  lastRestoredCloseAttempt = null;
  configStore.setWritesQuiesced(false);
  clearCloseFlushTimer();

  mainWindow.on('close', (event) => {
    if (closeFlushApproved || !closeHandshakeReady || mainWindow.webContents.isDestroyed()) return;
    event.preventDefault();
    requestClosePreparation();
  });

  mainWindow.on('closed', () => {
    if (mainWindow === diagnosticWindow) mainWindow = null;
    folderMonitorRendererReadyGeneration = null;
    invalidateFolderMonitorLifecycle();
    rejectPendingCloudDropBridgeEnqueues('App-Fenster wurde geschlossen');
    try { destroyDropTargetWindow(); } catch {}
  });

  mainWindow.webContents.setBackgroundThrottling(false);
  attachWindowNavigationGuards(mainWindow, ONLINE_BACKUP_RENDERER_URL);
  const shownWindow = mainWindow;
  mainWindow.once('show', () => {
    setTimeout(() => { void settleWindowContentAfterShow(shownWindow); }, 250);
  });

  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isInPlace || !isMainFrame) return;
    closeHandshakeReady = false;
    rejectPendingCloudDropBridgeEnqueues('App-Oberfläche wird neu geladen');
    folderMonitorRendererGeneration++;
    startupDiagnostics.write('navigation-start', { generation: folderMonitorRendererGeneration });
    folderMonitorRendererReadyGeneration = null;
    updateAnnouncementState.reset();
    restoreClosePreparation(closePreparationAttempt);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    startupDiagnostics.write('navigation-finished', { generation: folderMonitorRendererGeneration });
    safeSend('folder-monitor:renderer-generation', folderMonitorRendererGeneration);
  });

  mainWindow.webContents.on('render-process-gone', async (_event, details) => {
    runtimePerformance.event('renderer-crashed', { reason: String(details.reason || '').slice(0, 40) });
    startupDiagnostics.write('renderer-gone', { reason: details.reason, exitCode: details.exitCode, initialized: closeHandshakeReady });
    closeHandshakeReady = false;
    rejectPendingCloudDropBridgeEnqueues('Renderer-Prozess wurde unerwartet beendet');
    recordStartupIncident('renderer-crashed');
    folderMonitorRendererReadyGeneration = null;
    _writeCrashLog('RENDER PROCESS GONE', new Error(details.reason || 'unknown'), details);
    debugLog(`RENDER PROCESS GONE: reason=${details.reason} exitCode=${details.exitCode}`);
    if (!diagnosticWindow.isDestroyed() && !crashDialogOpen) {
      crashDialogOpen = true;
      try {
        for (;;) {
          const choice = await dialog.showMessageBox(diagnosticWindow, {
          type: 'error',
          title: shellText('Renderer abgestürzt', 'Renderer crashed'),
          message: shellText(`Der Renderer-Prozess ist abgestürzt (${details.reason}).`, `The renderer process crashed (${details.reason}).`),
          detail: shellText('Der Startfehler wird protokolliert. Speichern Sie das Diagnose-Paket zur Auswertung. „Neu laden“ stellt die Oberfläche wieder her; laufende Uploads bleiben aktiv.', 'The startup failure is being logged. Save the diagnostics package for analysis. Reload restores the interface; running uploads remain active.'),
          buttons: [shellText('Diagnose speichern', 'Save diagnostics'), shellText('Neu laden', 'Reload'), shellText('Beenden', 'Quit')],
          defaultId: 0,
          cancelId: 2
        });
          if (diagnosticWindow.isDestroyed()) break;
          if (choice.response === 0) {
            const exported = await createSupportBundle();
            if (exported.error && !diagnosticWindow.isDestroyed()) await dialog.showMessageBox(diagnosticWindow, { type: 'error', message: shellText('Diagnose-Paket konnte nicht gespeichert werden.', 'Could not save diagnostics package.') });
            continue;
          }
          if (choice.response === 1) diagnosticWindow.webContents.reload();
          else app.exit(1);
          break;
        }
      } catch {
        startupDiagnostics.write('crash-dialog-unavailable');
      } finally {
        crashDialogOpen = false;
      }
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    runtimePerformance.event('renderer-unresponsive');
    startupDiagnostics.write('renderer-unresponsive', { initialized: closeHandshakeReady });
    _writeCrashLogAsync('RENDERER UNRESPONSIVE', new Error('webContents unresponsive'));
    debugLog('RENDERER UNRESPONSIVE');
  });

  mainWindow.webContents.on('responsive', () => {
    startupDiagnostics.write('renderer-responsive', { initialized: closeHandshakeReady });
    debugLog('RENDERER RESPONSIVE AGAIN');
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    startupDiagnostics.write('navigation-failed', { errorCode, isMainFrame });
    if (isMainFrame && errorCode !== -3) recordStartupIncident('navigation-failed');
    _writeCrashLogAsync('DID-FAIL-LOAD', new Error(errorDescription), { errorCode, validatedURL });
    debugLog(`DID-FAIL-LOAD: ${errorCode} ${errorDescription} url=${validatedURL}`);
  });

  let startupQuery = createStartupQuery(null, app.getVersion(), !app.isPackaged);
  try { startupQuery = createStartupQuery(configStore.load(), app.getVersion(), !app.isPackaged); } catch {}
  startupWindow.load(path.join(__dirname, 'renderer', 'index.html'), (err) => {
    _writeCrashLog('LOAD FILE FAILED', err);
    debugLog(`LOAD FILE FAILED: ${err && err.stack ? err.stack : err}`);
  }, { query: startupQuery });
}

function createTray() {
  try {
    const candidates = [
      path.join(process.resourcesPath || __dirname, 'assets', 'app_icon.ico'),
      path.join(__dirname, 'assets', 'app_icon.ico'),
      path.join(__dirname, 'assets', 'app_icon.png')
    ];
    let icon = null;
    for (const p of candidates) {
      try {
        const img = nativeImage.createFromPath(p);
        if (img && !img.isEmpty()) { icon = img; break; }
      } catch {}
    }
    tray = new Tray(icon || nativeImage.createEmpty());
    _lastTrayTooltip = null;
    refreshTrayLanguage();

    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch (err) {
    tray = null;
    _lastTrayTooltip = null;
    debugLog(`createTray failed (non-fatal): ${err && err.message ? err.message : err}`);
  }
}

function updateTrayTooltip(text) {
  if (!tray || tray.isDestroyed()) return;
  const next = String(text ?? '');
  if (next === _lastTrayTooltip) return;
  _lastTrayTooltip = next;
  tray.setToolTip(next);
}

function startRuntimePerformanceMonitor() {
  if (runtimePerformance.timer) return;
  runtimePerformance.version = app.getVersion();
  const IDLE_INTERVAL_MS = 1000;
  const ACTIVE_BATCH_INTERVAL_MS = 2500;
  let previous = runtimePerformance.monotonic();
  let previousCpu = runtimePerformance.cpu();
  let scheduledIntervalMs = IDLE_INTERVAL_MS;
  const scheduleNext = () => {
    if (quitTeardownStarted) return;
    scheduledIntervalMs = uploadManager?.running ? ACTIVE_BATCH_INTERVAL_MS : IDLE_INTERVAL_MS;
    const handle = setTimeout(tick, scheduledIntervalMs);
    handle.unref?.();
    runtimePerformance.timer = handle;
  };
  const tick = () => {
    runtimePerformance.timer = null;
    const current = runtimePerformance.monotonic();
    const elapsed = current - previous;
    const currentCpu = runtimePerformance.cpu();
    const delayMs = Math.max(0, elapsed - scheduledIntervalMs);
    const sample = {
      at: runtimePerformance.now(),
      elapsedMs: elapsed,
      delayMs,
      cpuPercent: elapsed > 0 ? (currentCpu.user + currentCpu.system - previousCpu.user - previousCpu.system) / (elapsed * 10) : 0,
      memory: runtimePerformance.memory(),
      transfers: uploadManager?.getDiagnostics() || null
    };
    runtimePerformance.samples.push(sample);
    if (runtimePerformance.samples.length > runtimePerformance.limit) runtimePerformance.samples.shift();
    if (delayMs > 30000) runtimePerformance.event('measurement-gap', { durationMs: delayMs });
    else if (delayMs >= 1000) runtimePerformance.event('main-delay', { durationMs: delayMs });
    for (const [id, started] of runtimePerformance.pendingRenderer) {
      if (current - started >= 5000) {
        runtimePerformance.pendingRenderer.delete(id);
        runtimePerformance.event('renderer-unanswered', { durationMs: current - started });
      }
    }
    if (!runtimePerformance.pendingRenderer.size) {
      const id = ++runtimePerformance.sequence;
      if (closeHandshakeReady && safeSend('performance:ping', id)) {
        runtimePerformance.pendingRenderer.set(id, current);
      }
    }
    previous = current;
    previousCpu = currentCpu;
    scheduleNext();
  };
  scheduleNext();
}

function announceAvailableUpdate(result) {
  if (!updateAnnouncementState.canAnnounce(result, closeHandshakeReady)) return false;
  if (!safeSend('app:update-available', result)) return false;
  updateAnnouncementState.markAnnounced(result);
  return true;
}

async function runAutomaticUpdateCheck(forceRefresh) {
  try {
    logInfo('update-check: starting');
    const result = await checkForUpdate({ forceRefresh });
    logInfo(`update-check: available=${result && result.available}, remote=${result && result.remoteVersion}`);
    logDebug(`update-check result: ${JSON.stringify(result)}`);
    announceAvailableUpdate(result);
  } catch (err) {
    logError('update-check failed', err);
  }
}

app.whenReady().then(async () => {
  if (!_hasSingleInstanceLock) return;
  await mcpUpdate.load().catch(() => logError('MCP update state unavailable'));
  await configStore.init().catch(error => logError(`config load failed: ${error?.code || error?.message || error}`));
  void _refreshMddProxyInfoAsync();
  void sweepStaleUpdateDirs();
  await ensureStatisticsReady().catch(error => debugLog(`statistics init failed: ${error.message}`));
  statisticsTimer = setInterval(() => { void uploadStatistics.flush({ durable: false }).catch(error => debugLog(`statistics save failed: ${error.message}`)); }, 60000);
  statisticsTimer.unref();
  startupDiagnostics.write('application-ready', { hardwareAcceleration: app.isHardwareAccelerationEnabled(), gpuFeatures: app.getGPUFeatureStatus() });
  void app.getGPUInfo('basic').then(info => {
    const devices = Array.isArray(info.gpuDevice) ? info.gpuDevice.map(device => ({
      active: device.active === true,
      vendorId: device.vendorId,
      deviceId: device.deviceId
    })) : [];
    startupDiagnostics.write('graphics-devices', { devices });
  }).catch(() => startupDiagnostics.write('graphics-devices-unavailable'));
  try {
    const _bootCfg = configStore.load();
    _setLogSettingsSnapshot(_bootCfg.globalSettings);
    setLogVerbose(!!(_bootCfg.globalSettings && _bootCfg.globalSettings.logVerbose));
  } catch {}
  logMarker('APP START', {
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    verbose: _logVerbose,
    threadpool: Number(process.env.UV_THREADPOOL_SIZE) || 4,
    pid: process.pid
  });
  _sweepOrphanConfigTmps();
  try {
    const bootCfg = configStore.load();
    const megaCfg = bootCfg?.globalSettings?.mega || {};
    const stageTempRoot = MegaStageCoordinator.resolveStageTempRoot(megaCfg.stageDir || megaCfg.tempDir || '').stageRoot;
    const resumeEnabled = bootCfg?.globalSettings?.resumeQueueOnLaunch !== false;
    const { keys, sizesByKey } = resumeEnabled
      ? MegaStageCoordinator.extractOpenMegaQueueKeys(bootCfg?.globalSettings?.pendingQueue)
      : { keys: new Set(), sizesByKey: new Map() };
    const maxFiles = Number(megaCfg.maxConcurrentFiles) > 0 ? Math.floor(Number(megaCfg.maxConcurrentFiles)) : undefined;
    const maxDiskBytes = Number(megaCfg.maxDiskGb) > 0 ? Math.floor(Number(megaCfg.maxDiskGb) * 1024 ** 3) : undefined;
    const cleaned = await MegaStageCoordinator.cleanupOrphanedStages(stageTempRoot, {
      allowedRetryKeys: keys,
      expectedSizesByKey: sizesByKey,
      maxFiles,
      maxDiskBytes
    });
    if (cleaned.removedCount > 0 || cleaned.prunedRetryCount > 0 || cleaned.preservedRetryCount > 0) {
      debugLog(
        `mega-stage startup: removedOrphans=${cleaned.removedCount} prunedRetry=${cleaned.prunedRetryCount} preservedRetry=${cleaned.preservedRetryCount} preservedMB=${(cleaned.preservedRetryBytes / 1048576).toFixed(1)}`
      );
    }
  } catch (error) {
    debugLog(`mega-stage orphan cleanup failed: ${error.message}`);
  }
  sourceDeleteJournal = new SourceDeleteJournal(
    path.join(app.getPath('userData'), 'source-delete-journal.jsonl')
  );
  completedSourceSelfHealer = createCompletedSourceSelfHealer({
    fs,
    path,
    platform: process.platform,
    isEnabled: () => configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') === true,
    audit: appendSourceCleanupAudit,
    journal: sourceDeleteJournal
  });
  try {
    const outcomes = await sourceDeleteJournal.recover();
    for (const outcome of outcomes) {
      debugLog(`source-delete recovery: ${outcome.outcome} ${outcome.file}`);
      await appendSourceCleanupAudit({
        timestamp: new Date().toISOString(),
        outcome: `recovery-${outcome.outcome}`,
        file: outcome.file,
        hosters: [],
        trigger: 'startup-delete-journal'
      });
    }
  } catch (error) {
    debugLog(`source-delete recovery failed: ${error.message}`);
  }
  createWindow();
  createTray();
  startRuntimePerformanceMonitor();
  systemMetrics.start();
  startupDiagnostics.write('window-load-dispatched');
  void cloudLogSync.start().catch(error => debugLog(`cloud-log start failed: ${error?.message || error}`));
  void startMcpService().catch(error => logError('startMcpService failed', error));

  mainWindow.on('minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  });

  try {
    const launchConfig = configStore.load();
    const fm = launchConfig.globalSettings && launchConfig.globalSettings.folderMonitor;
    if (fm && fm.enabled && fm.folderPath && !mcpUpdate.blocksTransfers()) {
      await startFolderMonitor(fm, { deferStartupReconcile: true });
    }
  } catch (err) {
    debugLog(`folder-monitor auto-start failed: ${err.message}`);
  }


  try {
    const dtConfig = configStore.load();
    if (dtConfig.globalSettings && dtConfig.globalSettings.showDropTarget) {
      createDropTargetWindow();
    }
  } catch {}

  void runAutomaticUpdateCheck(true);
  updateCheckInterval = setInterval(() => { void runAutomaticUpdateCheck(true); }, 5 * 60 * 1000);
  updateCheckInterval.unref?.();
  _storageRecheckInterval = setInterval(() => { void _recheckFullAccounts(); }, STORAGE_RECHECK_INTERVAL_MS);
  _storageRecheckInterval.unref?.();
  startAutomationCompletionPruneScheduler();
  try {
    screen?.on?.('display-metrics-changed', handleDisplayMetricsChange);
    screen?.on?.('display-removed', handleDisplayMetricsChange);
  } catch {}
  try {
    powerMonitor?.on?.('resume', () => {
      if (quitTeardownStarted || closeFlushRequested) return;
      if (cloudDropBridgeStarted) {
        logCloudDropBridge('info', 'System aus Standby zurückgekehrt, stelle Bridge-Verbindung wieder her');
        try {
          cloudDropBridge.nudgeReconnect({ abortInFlightPoll: true, reason: 'power-resume' });
        } catch {}
      }
      try {
        if (folderMonitor.running && !isAutomationPaused()) {
          void folderMonitor.scan({ emitFiles: true, trigger: 'reconnect' }).catch(error => {
            debugLog(`folder-monitor resume scan failed: ${error.message}`);
          });
        }
      } catch {}
      try {
        const clStatus = cloudLogSync.status?.();
        if (clStatus?.enabled === true && !cloudLogSync.retryBlocked && typeof cloudLogSync.schedule === 'function') {
          cloudLogSync.schedule(1000);
        }
      } catch {}
    });
  } catch {}
}).catch(error => {
  logError('app.whenReady failed', error);
  _writeCrashLog('APP WHENREADY FAILED', error);
});

app.on('window-all-closed', () => {
  const activeJobs = uploadManager && typeof uploadManager.getActiveJobCount === 'function' ? uploadManager.getActiveJobCount() : 0;
  debugLog(`window-all-closed: activeJobs=${activeJobs}, uploadManager=${!!uploadManager}`);
  app.quit();
});

app.on('before-quit', (event) => {
  void _automationCompletionRemovalBatcher.flush();
  void configStore.flushRotationCursors({ durable: true }).catch(() => {});
  if (!closeFlushApproved && mainWindow && !mainWindow.isDestroyed() && closeHandshakeReady) {
    event.preventDefault();
    requestClosePreparation();
    return;
  }
  try { _quitAbortController.abort(); } catch {}
  stopCloudDropBridge();
});

app.on('will-quit', () => {
  if (quitTeardownStarted) return;
  quitTeardownStarted = true;
  clearPendingSelfHealTimer();
  clearAutomationCompletionPruneTimers();
  void _automationCompletionRemovalBatcher.flush();
  void configStore.flushRotationCursors({ allowDuringQuiesce: true, durable: true }).catch(() => {});
  try { _quitAbortController.abort(); } catch {}
  clearShutdownTimer();
  releaseUploadPowerSaveBlocker();
  try { screen?.removeListener?.('display-metrics-changed', handleDisplayMetricsChange); } catch {}
  try { screen?.removeListener?.('display-removed', handleDisplayMetricsChange); } catch {}
  stopCloudDropBridge();
  rejectPendingCloudDropBridgeEnqueues('Anwendung wird beendet');
  try { _activeMegaProxyTestController?.abort(); } catch {}
  _activeMegaProxyTestController = null;
  try { _activeMegaResolveLinksController?.abort(); } catch {}
  _activeMegaResolveLinksController = null;
  try { _gcObserver?.disconnect?.(); } catch {}
  if (_driftInterval) {
    clearInterval(_driftInterval);
    _driftInterval = null;
  }
  try { void runtimeProfile.stop().catch(() => {}); } catch {}
  try { systemMetrics.stop(); } catch {}
  try { runtimePerformance.stop(); } catch {}
  clearInterval(statisticsTimer);
  try {
    if (typeof uploadStatistics.flushSync === 'function') uploadStatistics.flushSync();
    else void uploadStatistics.flush().catch(() => {});
  } catch {}
  try { cloudLogSync.flushLocalSync?.(); } catch {}
  void mcpService?.stop();
  folderMonitorRendererReadyGeneration = null;
  if (updateCheckInterval) clearInterval(updateCheckInterval);
  updateCheckInterval = null;
  if (_storageRecheckInterval) clearInterval(_storageRecheckInterval);
  _storageRecheckInterval = null;
  const stalePreparedUpdate = preparedUpdate;
  const pendingUpdateToLaunch = preparedUpdate && updateQuitPending && closeFlushApproved && !preparedUpdateLaunchStarted
    ? preparedUpdate
    : null;
  preparedUpdate = null;
  updateQuitPending = false;
  if (!pendingUpdateToLaunch) {
    try { abortUpdate(); } catch {}
    if (stalePreparedUpdate) {
      try { void cleanupPreparedUpdate(stalePreparedUpdate); } catch {}
    }
  }
  if (uploadManager) {
    try { uploadManager.cancel({ forShutdown: true }); } catch {}
    try { uploadManager.dispose?.(); } catch {}
  }
  try { void destroySharedMegaProxyManager({ forceClose: true }); } catch {}
  try { void megaDownloader.closeDirectAgent?.(); } catch {}
  try { void megaDownloader.teardownMegaWorkers?.(); } catch {}
  try { void megaDownloader.teardownCryptoWorkerPool?.(); } catch {}
  try { void megaDownloader.teardownSparseWorker?.(); } catch {}
  try { void clouddropLease.shutdownLeasePool?.(); } catch {}
  try { void shutdownUploadWorkerPool?.(); } catch {}
  try { void _webhookDispatcher?.close?.(); } catch {}
  try { _accountCooldowns.dispose?.(); } catch {}
  try { stopFolderMonitor(); } catch {}
  try { destroyDropTargetWindow(); } catch {}
  try { if (tray && !tray.isDestroyed()) { tray.destroy(); tray = null; _lastTrayTooltip = null; } } catch {}
  try { _flushCrashLogSync(); } catch {}
  try { _flushDebugLogSync(); } catch {}
  try { _flushUploadLogSync(); } catch {}
  try { _rotLogFlusher.flushSync('rot-log'); } catch {}
  if (pendingUpdateToLaunch) {
    preparedUpdateLaunchStarted = true;
    try {
      launchPreparedUpdate(pendingUpdateToLaunch, {
        installDir: path.dirname(process.execPath),
        onError: error => logError('prepared update launch failed', error)
      });
    } catch (error) {
      logError('prepared update launch failed', error);
    }
  }
  if (restartAfterClosePreparation) app.relaunch();
});

// --- IPC Handlers ---

// Debug log from renderer
ipcMain.handle('debug-log', (_event, msg) => {
  debugLog(`[RENDERER] ${msg}`);
  return true;
});

ipcMain.handle('get-config', () => {
  const loaded = configStore.load();
  return {
    ...loaded,
    globalSettings: sanitizeGlobalSettingsForRenderer(loaded.globalSettings),
    mcpUpdatePending: mcpUpdate.blocksTransfers()
  };
});

ipcMain.handle('cloud-log:status', event => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return null;
  return cloudLogSync.status();
});

ipcMain.handle('cloud-log:configure', async (event, payload = {}) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return { ok: false, errorCode: 'ACCESS_DENIED' };
  assertConfigWriteAllowed();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof payload.enabled !== 'boolean' || (payload.apiKey !== undefined && typeof payload.apiKey !== 'string')) {
    return { ok: false, errorCode: 'INVALID_KEY' };
  }
  try {
    const status = await cloudLogSync.configure({ enabled: payload.enabled, apiKey: payload.apiKey?.slice(0, 200) });
    return { ok: true, status };
  } catch {
    return { ok: false, errorCode: cloudLogSync.status().errorCode || 'CONNECTION_FAILED', status: cloudLogSync.status() };
  }
});

ipcMain.handle('cloud-log:backfill', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return { ok: false, errorCode: 'ACCESS_DENIED' };
  assertConfigWriteAllowed();
  try {
    await flushUploadLogDurably();
    await Promise.all([...cloudLogWrites]);
    const result = await cloudLogSync.backfill(getEffectiveUploadLogPath());
    return { ok: true, result, status: cloudLogSync.status() };
  } catch (error) {
    const allowed = ['CONNECTION_REQUIRED', 'LOG_NOT_FOUND', 'LOG_READ_FAILED', 'LOG_TOO_LARGE', 'LOCAL_WRITE_FAILED', 'BACKFILL_CANCELED'];
    return { ok: false, errorCode: allowed.includes(error?.code) ? error.code : 'LOG_READ_FAILED', status: cloudLogSync.status() };
  }
});

ipcMain.handle('clouddrop-bridge:status', event => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return null;
  return buildCloudDropBridgeStatusPayload();
});

ipcMain.handle('clouddrop-bridge:set-hosters', async (event, hosters) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, error: 'Zugriff verweigert' };
  }
  assertConfigWriteAllowed();
  const cfg = configStore.load();
  const activeHosters = getCloudDropBridgeAvailableHosters(cfg);
  const normalized = normalizeHosterList(hosters);
  const activeSet = new Set(activeHosters);
  const filtered = normalized.filter(h => activeSet.has(h));
  if (activeHosters.length > 0 && filtered.length === 0) {
    return {
      ok: false,
      error: 'Mindestens ein aktiver Hoster erforderlich',
      ...buildCloudDropBridgeHostersState(cfg)
    };
  }
  const hostersUpdatedAt = new Date().toISOString();
  await configStore.saveMegaSettings((existingMega) => {
    const existing = existingMega && typeof existingMega === 'object' ? existingMega : {};
    const existingBridge = normalizeCloudDropBridgeSettings(existing.cloudDropBridge || {});
    return {
      ...existing,
      cloudDropBridge: {
        ...existingBridge,
        hosters: filtered,
        hostersUpdatedAt
      }
    };
  });
  cloudDropBridge.notifyHostersChanged({ forceLocalHosters: true });
  const payload = emitCloudDropBridgeHostersUpdated('local', { hostersUpdatedAt });
  return {
    ok: true,
    hosters: payload.selectedHosters,
    ...payload
  };
});

ipcMain.handle('clouddrop-bridge:test', async (event, override = {}) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, statusCode: 0, error: 'Zugriff verweigert', status: buildCloudDropBridgeStatusPayload() };
  }
  const current = getCloudDropBridgeSettings();
  const src = override && typeof override === 'object' ? override : {};
  const clearToken = src.clearToken === true || src.clearCloudDropBridgeToken === true;
  const providedToken = typeof src.token === 'string' ? src.token.trim() : '';
  const overrideBaseUrl = typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '';
  let sameOrigin = true;
  if (overrideBaseUrl) {
    try {
      const parsedOverride = new URL(overrideBaseUrl);
      const parsedCurrent = new URL(current.baseUrl || DEFAULT_CLOUDDROP_BRIDGE_SETTINGS.baseUrl);
      sameOrigin = parsedOverride.origin === parsedCurrent.origin;
    } catch {
      sameOrigin = false;
    }
  }
  const effectiveToken = clearToken ? '' : (providedToken || (sameOrigin ? (current.token || '') : ''));
  const effectiveOverride = {
    ...src,
    token: effectiveToken,
    clearToken,
    clientName: (typeof src.clientName === 'string' && src.clientName.trim())
      ? src.clientName.trim().slice(0, 64)
      : current.clientName
  };
  try {
    const result = await cloudDropBridge.testConnection(effectiveOverride);
    return { ...result, status: buildCloudDropBridgeStatusPayload() };
  } catch (error) {
    return {
      ok: false,
      statusCode: 0,
      error: redactBridgeMessage(error?.message || String(error || 'Verbindungstest fehlgeschlagen')),
      status: buildCloudDropBridgeStatusPayload()
    };
  }
});

ipcMain.on('clouddrop-bridge:enqueue-reply', (event, payload) => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !payload || typeof payload.requestId !== 'string') return;
  const pending = pendingCloudDropBridgeEnqueues.get(payload.requestId);
  if (!pending) return;
  const data = payload.result && typeof payload.result === 'object' ? payload.result : payload;
  pending.resolve(data);
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateIncomingHosters(hosters) {
  if (!isPlainObject(hosters)) {
    return { ok: false, error: 'Ungültige Account-Konfiguration' };
  }
  for (const list of Object.values(hosters)) {
    if (!Array.isArray(list)) {
      return { ok: false, error: 'Ungültige Account-Liste in der Konfiguration' };
    }
    for (const acc of list) {
      if (!isPlainObject(acc)) {
        return { ok: false, error: 'Ungültiger Account-Eintrag in der Konfiguration' };
      }
    }
  }
  return { ok: true };
}

function clampFiniteInt(val, fallback, min, max) {
  if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFiniteNumber(val, fallback, min, max) {
  if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeHosterSettingsEntry(entry) {
  if (!isPlainObject(entry)) return null;
  return {
    ...entry,
    retries: clampFiniteInt(entry.retries, 3, 0, 500),
    parallelCount: clampFiniteInt(entry.parallelCount, 2, 1, 100),
    maxSpeedKbs: clampFiniteInt(entry.maxSpeedKbs, 0, 0, 100000000),
    restartBelowKbs: clampFiniteInt(entry.restartBelowKbs, 0, 0, 100000000),
    timeIntervalSec: clampFiniteInt(entry.timeIntervalSec, 0, 0, 86400),
    maxSizeMb: clampFiniteNumber(entry.maxSizeMb, 0, 0, 10485760)
  };
}

function validateAndNormalizeIncomingHosterSettings(hosterSettings) {
  if (!isPlainObject(hosterSettings)) {
    return { ok: false, error: 'Ungültige Hoster-Einstellungen' };
  }
  const normalized = {};
  for (const [hoster, entry] of Object.entries(hosterSettings)) {
    const clean = normalizeHosterSettingsEntry(entry);
    if (!clean) {
      return { ok: false, error: 'Ungültige Hoster-Einstellungen' };
    }
    normalized[hoster] = clean;
  }
  return { ok: true, value: normalized };
}

function _accountCredentialSignature(acc) {
  if (!acc || typeof acc !== 'object') return '';
  return [
    String(acc.authType || ''),
    String(acc.username || ''),
    String(acc.password || ''),
    String(acc.apiKey || ''),
    acc.enabled === false ? '0' : '1'
  ].join('\0');
}

function invalidateDoodstreamAccountSessions(hostersMap, accountId = null) {
  const list = Array.isArray(hostersMap?.['doodstream.com']) ? hostersMap['doodstream.com'] : [];
  for (const acc of list) {
    if (!acc || typeof acc !== 'object') continue;
    if (accountId !== null && acc.id !== accountId) continue;
    if (acc.username && acc.password) {
      try { doodstreamHealthCoordinator.invalidate(acc.username, acc.password); } catch {}
    }
  }
}

function reconcileSessionAccountOverrides(pools) {
  for (const [hoster, overrideAcc] of Array.from(_sessionAccountOverrides.entries())) {
    const list = Array.isArray(pools?.[hoster]) ? pools[hoster] : [];
    const live = list.find(a => a && a.id === overrideAcc?.id);
    if (!live || _accountCooldowns.isExcluded(hoster, live.id)) {
      _sessionAccountOverrides.delete(hoster);
    } else {
      _sessionAccountOverrides.set(hoster, live);
    }
  }
}

function reconcileChangedAccountsState(prevHosters, nextConfig) {
  const nextHosters = nextConfig && isPlainObject(nextConfig.hosters) ? nextConfig.hosters : {};
  const nextPools = buildAccountPools(nextConfig);
  const allHosters = new Set([...Object.keys(prevHosters || {}), ...Object.keys(nextHosters)]);
  for (const hoster of allHosters) {
    const prevList = Array.isArray(prevHosters?.[hoster]) ? prevHosters[hoster] : [];
    const nextList = Array.isArray(nextHosters[hoster]) ? nextHosters[hoster] : [];
    const nextById = new Map();
    for (const acc of nextList) {
      if (acc && acc.id) nextById.set(acc.id, acc);
    }
    for (const prevAcc of prevList) {
      if (!prevAcc || !prevAcc.id) continue;
      const nextAcc = nextById.get(prevAcc.id);
      const removed = !nextAcc;
      const disabled = Boolean(nextAcc && nextAcc.enabled === false);
      const credsChanged = Boolean(nextAcc && _accountCredentialSignature(prevAcc) !== _accountCredentialSignature(nextAcc));
      if (removed || disabled || credsChanged) {
        _accountCooldowns.reset(hoster, prevAcc.id);
        if (hoster === 'byse.sx') clearByseStorageCache(prevAcc.id);
        if (hoster === 'voe.sx') clearVoeStorageCache(prevAcc.id);
        if (hoster === 'doodstream.com' && prevAcc.username && prevAcc.password) {
          try { doodstreamHealthCoordinator.invalidate(prevAcc.username, prevAcc.password); } catch {}
        }
        if (uploadManager && typeof uploadManager.clearFailedAccount === 'function') {
          try { uploadManager.clearFailedAccount(hoster, prevAcc.id); } catch {}
        }
      }
    }
  }
  reconcileSessionAccountOverrides(nextPools);
  if (uploadManager && uploadManager._accountOverrides instanceof Map) {
    for (const [hoster, overrideAcc] of Array.from(uploadManager._accountOverrides.entries())) {
      const list = Array.isArray(nextPools[hoster]) ? nextPools[hoster] : [];
      const live = list.find(a => a && a.id === overrideAcc?.id);
      if (!live || _accountCooldowns.isExcluded(hoster, live.id)) {
        uploadManager._accountOverrides.delete(hoster);
      } else {
        uploadManager._accountOverrides.set(hoster, live);
      }
    }
  }
  return nextPools;
}

ipcMain.handle('save-config', async (_event, config) => {
  assertConfigWriteAllowed();
  if (!isPlainObject(config)) {
    return { ok: false, error: 'Ungültige Konfiguration' };
  }
  if (Object.prototype.hasOwnProperty.call(config, 'hosters') && config.hosters !== undefined) {
    const hostersCheck = validateIncomingHosters(config.hosters);
    if (!hostersCheck.ok) return hostersCheck;
  }
  let normalizedHosterSettings = null;
  if (Object.prototype.hasOwnProperty.call(config, 'hosterSettings') && config.hosterSettings !== undefined) {
    const hsCheck = validateAndNormalizeIncomingHosterSettings(config.hosterSettings);
    if (!hsCheck.ok) return hsCheck;
    normalizedHosterSettings = hsCheck.value;
  }
  if (Object.prototype.hasOwnProperty.call(config, 'globalSettings') && config.globalSettings !== undefined) {
    if (!isPlainObject(config.globalSettings)) {
      return { ok: false, error: 'Ungültige globale Einstellungen' };
    }
    if (Object.prototype.hasOwnProperty.call(config.globalSettings, 'folderMonitor') && config.globalSettings.folderMonitor !== undefined && !isPlainObject(config.globalSettings.folderMonitor)) {
      return { ok: false, error: 'Ungültige Ordnerüberwachungs-Einstellungen' };
    }
    const webhookCheck = validateIncomingWebhookUrl(config.globalSettings);
    if (!webhookCheck.ok) {
      return { ok: false, error: webhookCheck.error };
    }
    const bridgeUrlCheck = validateIncomingCloudDropBridgeBaseUrl(config.globalSettings.mega);
    if (!bridgeUrlCheck.ok) {
      return { ok: false, error: bridgeUrlCheck.error };
    }
    const proxyCheck = validateIncomingMegaProxyReplacement(config.globalSettings.mega);
    if (!proxyCheck.ok) {
      return { ok: false, error: proxyCheck.error, code: proxyCheck.code, invalidCount: proxyCheck.invalidCount };
    }
    const initialLogPath = String(configStore.getGlobalSetting('logFilePath') || '').trim();
    if (Object.prototype.hasOwnProperty.call(config.globalSettings, 'logFilePath') && String(config.globalSettings.logFilePath || '').trim() !== initialLogPath) {
      const logPathCheck = await validateUploadLogPath(config.globalSettings.logFilePath);
      if (!logPathCheck.ok) {
        return { ok: false, error: logPathCheck.error };
      }
    }
  }
  let prevMega = null;
  let prevHosters = {};
  let prevActiveHostersKey = '';
  try {
    const existingCfg = configStore.load();
    prevHosters = existingCfg.hosters || {};
    prevActiveHostersKey = getCloudDropBridgeAvailableHosters(existingCfg).join(',');
  } catch {}
  await configStore.save((current) => {
    const existingGlobal = current.globalSettings || {};
    prevMega = existingGlobal.mega ? { ...existingGlobal.mega } : null;
    const next = {};
    if (config.hosters !== undefined) next.hosters = config.hosters;
    if (normalizedHosterSettings !== null) next.hosterSettings = normalizedHosterSettings;
    if (isPlainObject(config.globalSettings)) {
      const currentFolderMonitor = existingGlobal.folderMonitor || {};
      const incomingFolderMonitor = isPlainObject(config.globalSettings.folderMonitor) ? config.globalSettings.folderMonitor : {};
      next.globalSettings = {
        ...existingGlobal,
        ...config.globalSettings,
        speedUnits: 'decimal',
        pendingQueue: existingGlobal.pendingQueue ?? null,
        uploadRecovery: existingGlobal.uploadRecovery ?? null,
        lastBrowseDirectory: existingGlobal.lastBrowseDirectory || '',
        historyRetention: existingGlobal.historyRetention || 'all',
        cloudLogSync: existingGlobal.cloudLogSync,
        mega: configStore._normalizeMegaSettings(
          prepareIncomingMegaSettings(config.globalSettings.mega, existingGlobal.mega),
          existingGlobal.mega
        ),
        folderMonitor: {
          ...currentFolderMonitor,
          ...incomingFolderMonitor,
          paused: currentFolderMonitor.paused === true,
          pausedAt: currentFolderMonitor.pausedAt ?? null
        }
      };
    }
    return next;
  });
  const nextConfig = configStore.load();
  const nextGlobal = nextConfig.globalSettings;
  const nextActiveHostersKey = getCloudDropBridgeAvailableHosters(nextConfig).join(',');
  const nextPools = reconcileChangedAccountsState(prevHosters, nextConfig);
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  reconfigureCloudDropBridge();
  if (nextActiveHostersKey !== prevActiveHostersKey) {
    cloudDropBridge.notifyHostersChanged?.({ forceLocalHosters: true });
    emitCloudDropBridgeHostersUpdated('accounts');
  }
  if (isPlainObject(config.globalSettings)) _invalidateLogSettings(nextGlobal);
  try {
    if (isPlainObject(config.globalSettings) && Object.prototype.hasOwnProperty.call(config.globalSettings, 'logVerbose')) {
      setLogVerbose(!!config.globalSettings.logVerbose);
    }
  } catch {}
  if (uploadManager && typeof uploadManager.updateAccountPools === 'function') {
    try {
      uploadManager.updateAccountPools(nextPools);
    } catch (err) {
      debugLog(`save-config pool refresh failed: ${err && err.message ? err.message : err}`);
    }
  }
  if (uploadManager && typeof uploadManager.getFailedAccountKeys === 'function') {
    try {
      const keys = uploadManager.getFailedAccountKeys();
      for (const key of keys) {
        const sep = key.indexOf(':');
        if (sep < 0) continue;
        const hoster = key.slice(0, sep);
        const failedAccountId = key.slice(sep + 1);
        const fallback = getNextFallbackAccount(nextConfig, hoster, failedAccountId);
        if (fallback) {
          rotLog(`main: config-updated -> late fallback ${fallback.id} for ${hoster} (was stuck on ${failedAccountId})`);
          uploadManager.switchAccount(hoster, fallback);
          _sessionAccountOverrides.set(hoster, fallback);
          safeSend('account-switched', {
            hoster, fromAccountId: failedAccountId, toAccountId: fallback.id
          });
        }
      }
    } catch (err) {
      debugLog(`save-config re-resolve failed: ${err && err.message ? err.message : err}`);
    }
  }
  return true;
});

ipcMain.handle('get-statistics', async (_event, range) => {
  await ensureStatisticsReady();
  return uploadStatistics.snapshot(range || 'session');
});

ipcMain.handle('reset-statistics', async (_event, scope) => {
  assertConfigWriteAllowed();
  await ensureStatisticsReady();
  await uploadStatistics.reset(scope || 'all');
  return true;
});

ipcMain.handle('get-history', (_event, query) => {
  if (typeof query?.revision === 'string') return configStore.loadHistorySnapshot(query.revision);
  return configStore.loadHistory();
});

ipcMain.handle('prune-history', async (_event, payload) => {
  const retention = payload && payload.retention;
  const dryRun = !!(payload && payload.dryRun);
  if (!dryRun) assertConfigWriteAllowed();
  const result = await configStore.pruneHistory(retention, { dryRun });
  if (!dryRun) _invalidateMegaHistoryDupMap();
  return result;
});

ipcMain.handle('save-text-file', async (_event, defaultName, content, filters) => {
  const safeName = String(defaultName || `export-${new Date().toISOString().slice(0, 10)}.txt`);
  const safeFilters = Array.isArray(filters) && filters.length
    ? filters
    : [{ name: 'Textdatei', extensions: ['txt', 'csv', 'log'] }];
  const { canceled, filePath } = await dialog.showSaveDialog(getActiveDialogWindow(), {
    title: shellText('Speichern unter', 'Save as'),
    defaultPath: safeName,
    filters: safeFilters
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await fs.promises.writeFile(filePath, String(content === null || content === undefined ? '' : content), 'utf-8');
  return { ok: true, path: filePath };
});

ipcMain.handle('export-history', async (_event, format) => {
  const normalizedFormat = String(format || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const history = await configStore.loadHistory();
  const rows = flattenHistoryForExport(history);
  const datePrefix = new Date().toISOString().slice(0, 10);

  const { canceled, filePath } = await dialog.showSaveDialog(getActiveDialogWindow(), {
    title: shellText('Upload-Verlauf exportieren', 'Export upload history'),
    defaultPath: `upload-history-${datePrefix}.${normalizedFormat}`,
    filters: normalizedFormat === 'json'
      ? [{ name: shellText('JSON-Datei', 'JSON file'), extensions: ['json'] }]
      : [{ name: shellText('CSV-Datei', 'CSV file'), extensions: ['csv'] }]
  });

  if (canceled || !filePath) return { ok: false, canceled: true };

  if (normalizedFormat === 'json') {
    const payload = {
      exportedAt: new Date().toISOString(),
      totalBatches: Array.isArray(history) ? history.length : 0,
      totalRows: rows.length,
      history
    };
    await fs.promises.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf-8');
  } else {
    await fs.promises.writeFile(filePath, buildHistoryCsv(rows), 'utf-8');
  }

  return {
    ok: true,
    path: filePath,
    format: normalizedFormat,
    totalBatches: Array.isArray(history) ? history.length : 0,
    totalRows: rows.length
  };
});

ipcMain.handle('run-health-check', async (event, payload) => {
  const hostersMap = typeof configStore.getHosters === 'function'
    ? configStore.getHosters()
    : (configStore.load().hosters || {});
  const hosters = payload && Array.isArray(payload.hosters) ? payload.hosters : [];
  const requestId = typeof payload?.requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(payload.requestId)
    ? payload.requestId
    : null;
  return runHosterHealthCheck({ hosters: hostersMap }, hosters, requestId ? (result) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('health-check:result', {
        requestId,
        checkedAt: new Date().toISOString(),
        result
      });
    }
  } : null);
});

// Validate ephemeral credentials WITHOUT persisting them to config.hosters.
// This is the IPC that backs the two-step "Prüfen → Anlegen" modal flow: the
// new account is never on disk until the user confirms after a green check, so
// failed/OTP-pending creds can't leak into config (and a double-click on the
// Prüfen button cannot create duplicates because nothing is written until the
// second, distinct "Anlegen" click). NOTE: this payload carries plaintext creds
// across the IPC boundary — same trust level as save-config — DO NOT log it.
ipcMain.handle('validate-credentials', async (_event, payload) => {
  if (!payload || !payload.hoster) {
    return { status: 'error', message: 'Hoster fehlt' };
  }
  const ephemeralHosterConfig = {
    username: payload.username || '',
    password: payload.password || '',
    apiKey: payload.apiKey || '',
    enabled: true
  };
  try {
    return await _dispatchHealthCheck(payload.hoster, ephemeralHosterConfig, payload.otp || '', {
      requestNewOtp: payload.requestNewOtp === true
    });
  } catch (err) {
    return { status: 'error', message: err && err.message ? err.message : 'Validierung fehlgeschlagen' };
  }
});

async function _dispatchHealthCheck(hoster, hosterConfig, otp, options = {}) {
  if (hoster === 'doodstream.com') {
    return withTimeout(signal => checkDoodstreamHealth(hosterConfig, otp, { ...options, signal }), HEALTH_CHECK_TIMEOUT, 'Doodstream-Check');
  }
  if (hoster === 'vidmoly.me') {
    return withTimeout(signal => checkVidmolyHealth(hosterConfig, { signal }), HEALTH_CHECK_TIMEOUT, 'Vidmoly-Check');
  }
  if (hoster === 'voe.sx') {
    return withTimeout(signal => checkVoeHealth(hosterConfig, { signal }), HEALTH_CHECK_TIMEOUT, 'VOE-Check');
  }
  if (hoster === 'byse.sx') {
    return withTimeout(signal => checkByseHealth(hosterConfig, { signal }), HEALTH_CHECK_TIMEOUT, 'Byse-Check');
  }
  if (hoster === 'clouddrop.cc') {
    return withTimeout(signal => checkClouddropHealth(hosterConfig, { signal }), HEALTH_CHECK_TIMEOUT, 'Clouddrop-Check');
  }
  return { status: 'skipped', message: 'Kein Health-Check für diesen Hoster' };
}

async function getUploadBrowseDirectory() {
  const savedDirectory = configStore.getGlobalSetting('lastBrowseDirectory');
  if (savedDirectory) {
    try {
      if ((await fs.promises.stat(savedDirectory)).isDirectory()) return savedDirectory;
    } catch {}
  }
  return app.getPath('downloads');
}

function getConfiguredLanguage() {
  try { return configStore.getGlobalSetting('language') === 'de' ? 'de' : 'en'; }
  catch { return 'en'; }
}

function shellText(german, english) {
  return getConfiguredLanguage() === 'de' ? german : english;
}

function refreshTrayLanguage() {
  if (!tray || tray.isDestroyed()) return;
  updateTrayTooltip('Multi Hoster Uploader');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: shellText('Öffnen', 'Open'), click: () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } } },
    { label: shellText('Diagnose speichern', 'Save diagnostics'), click: () => { void createSupportBundle(); } },
    { type: 'separator' },
    { label: shellText('Beenden', 'Quit'), click: () => { app.quit(); } }
  ]));
}

async function rememberUploadBrowseDirectory(selectedPath, selectedDirectory = false) {
  if (!selectedPath) return;
  const directory = selectedDirectory ? selectedPath : path.dirname(selectedPath);
  await configStore.saveLastBrowseDirectory(directory);
}

ipcMain.handle('select-files', async () => {
  const result = await dialog.showOpenDialog(getActiveDialogWindow(), {
    defaultPath: await getUploadBrowseDirectory(),
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: shellText('Alle Dateien', 'All files'), extensions: ['*'] },
      { name: shellText('Videos', 'Videos'), extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm'] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return null;
  await rememberUploadBrowseDirectory(result.filePaths[0]);
  return result.filePaths;
});

ipcMain.handle('debug-test-upload', async () => {
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  const testFile = path.join(os.tmpdir(), `mhu-self-check-${process.pid}-${Date.now()}.txt`);
  try {
    await fs.promises.writeFile(testFile, 'selftest ' + Date.now(), 'utf-8');
    const mgr = new UploadManager({ 'voe.sx': { retries: 0, parallelCount: 1, maxSpeedKbs: 0, restartBelowKbs: 0, timeIntervalSec: 0, maxSizeMb: 0 } });
    const events = [];
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void fs.promises.unlink(testFile).catch(() => {});
        try { mgr.dispose?.(); } catch {}
        resolve(payload);
      };
      const timer = setTimeout(() => {
        try { mgr.cancel(); } catch {}
        finish({ ok: false, events, timeout: true });
      }, 20000);
      mgr.on('progress', (data) => { events.push({ s: data.status, e: data.error || null }); });
      mgr.on('batch-done', (summary) => {
        finish({ ok: true, events, summary: { ok: summary.succeeded, fail: summary.failed } });
      });
      mgr.startBatch([{ file: testFile, hoster: 'voe.sx', apiKey: 'invalid-test-key' }]);
    });
  } catch (err) {
    await fs.promises.unlink(testFile).catch(() => {});
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(getActiveDialogWindow(), {
    defaultPath: await getUploadBrowseDirectory(),
    properties: ['openDirectory', 'multiSelections']
  });
  if (result.canceled || !result.filePaths.length) return null;
  await rememberUploadBrowseDirectory(result.filePaths[0], true);

  const files = [];
  for (const folder of result.filePaths) files.push(...await walkFolderAsync(folder));
  return files.length > 0 ? files.map(f => f.path) : null;
});

ipcMain.handle('select-folder-with-sizes', async () => {
  const result = await dialog.showOpenDialog(getActiveDialogWindow(), {
    defaultPath: await getUploadBrowseDirectory(),
    properties: ['openDirectory', 'multiSelections']
  });
  if (result.canceled || !result.filePaths.length) return null;
  await rememberUploadBrowseDirectory(result.filePaths[0], true);

  const files = [];
  for (const folder of result.filePaths) files.push(...await walkFolderAsync(folder));
  return files;
});

ipcMain.handle('resolve-folder-files', async (_event, folderPath) => {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return [];
  return walkFolderAsync(folderPath);
});

ipcMain.handle('export-session-report', async (_event, format) => {
  if (!lastSessionSummary) return { ok: false, error: 'Für diese Sitzung liegt noch kein abgeschlossener Upload vor' };
  const normalizedFormat = String(format || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const report = buildSessionReport(lastSessionSummary);
  const datePrefix = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(getActiveDialogWindow(), {
    title: shellText('Sitzungsbericht exportieren', 'Export session report'),
    defaultPath: `upload-session-report-${datePrefix}.${normalizedFormat}`,
    filters: normalizedFormat === 'json'
      ? [{ name: shellText('JSON-Datei', 'JSON file'), extensions: ['json'] }]
      : [{ name: shellText('CSV-Datei', 'CSV file'), extensions: ['csv'] }]
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try {
    const content = normalizedFormat === 'json' ? JSON.stringify(report, null, 2) : buildSessionReportCsv(report);
    await fs.promises.writeFile(filePath, content, 'utf-8');
    return { ok: true, path: filePath, format: normalizedFormat, totalRows: report.totals.total };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('get-file-sizes', async (_event, paths) => {
  if (!Array.isArray(paths)) return {};
  const fsp = fs.promises;
  const out = {};
  let i = 0;
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    try { out[p] = (await fsp.stat(p)).size; } catch { out[p] = 0; }
    if ((++i % 32) === 0) await new Promise(setImmediate);
  }
  return out;
});

ipcMain.handle('inspect-import-files', async (_event, payload) => {
  const input = payload && typeof payload === 'object' ? payload : {};
  return inspectImportEntries(input.entries, {
    existingPaths: input.existingPaths,
    concurrency: 8,
    inspectPath: filePath => inspectReadableImportPath(filePath, fs.promises.open)
  });
});

async function rejectPreparedUploadStart(manager, producerTracker, error, clearRecovery) {
  try { manager.cancel(); } catch {}
  if (uploadManager === manager) {
    uploadManager = null;
    globalThis._mhuUploadManagerRef = null;
    releaseUploadPowerSaveBlocker();
  }
  producerTracker.finish();
  if (clearRecovery) {
    try { await configStore.saveUploadRecovery(null); } catch (cleanupError) {
      debugLog(`upload recovery state could not be cleared after rejected start: ${cleanupError.message}`);
    }
  }
  return { error };
}

function preparedUploadStartGate(manager) {
  if (mcpUpdate.blocksTransfers() && !mcpUpdateResuming) return 'MCP-Update wird vorbereitet';
  if (!settingsImportGate.canStartUpload()) return 'Einstellungen werden gerade importiert';
  if (uploadManager !== manager) return 'Upload-Start wurde verworfen';
  if (closeFlushRequested) return 'Die Anwendung wird gerade beendet';
  if (isAutomationPaused()) return 'Automatik ist pausiert';
  return '';
}

function observePreparedUploadAcceptance(batchPromise) {
  const settled = batchPromise && typeof batchPromise.then === 'function'
    ? batchPromise.then(
      () => ({ settled: true }),
      error => ({ rejected: true, error })
    )
    : Promise.resolve({ settled: true });
  return Promise.race([
    settled,
    new Promise(resolve => queueMicrotask(() => resolve({ accepted: true })))
  ]);
}

function startPreparedUploadBatch({ manager, tasks, producerTracker, recovery, isAutoRetry }) {
  return new Promise(resolve => {
    setImmediate(() => {
      void (async () => {
        let gateError = preparedUploadStartGate(manager);
        if (gateError) return rejectPreparedUploadStart(manager, producerTracker, gateError, false);
        try {
          await configStore.saveUploadRecovery(recovery);
        } catch {
          return rejectPreparedUploadStart(manager, producerTracker, 'Upload-Wiederherstellung konnte nicht vorbereitet werden', true);
        }
        gateError = preparedUploadStartGate(manager);
        if (gateError) return rejectPreparedUploadStart(manager, producerTracker, gateError, true);
        _accountCooldowns.releaseExpired();
        const pausedAccounts = _accountCooldowns.activeKeys();
        _resetEventLoopDelayMetrics();
        acquireUploadPowerSaveBlocker();
        let batchPromise;
        try {
          batchPromise = manager.startBatch(tasks, {
            primeFailedAccounts: pausedAccounts,
            primeOverrides: Array.from(_sessionAccountOverrides.entries())
          });
        } catch {
          return rejectPreparedUploadStart(manager, producerTracker, 'Upload konnte nicht gestartet werden', true);
        }
        const acceptance = await observePreparedUploadAcceptance(batchPromise);
        if (acceptance.rejected) {
          return rejectPreparedUploadStart(manager, producerTracker, 'Upload konnte nicht gestartet werden', true);
        }
        if (acceptance.accepted) {
          Promise.resolve(batchPromise).catch((err) => {
            debugLog(`startBatch REJECTED: ${err && err.stack ? err.stack : err}`);
            const errorSummary = {
              id: 'error',
              timestamp: new Date().toISOString(),
              total: tasks.length,
              succeeded: 0,
              failed: tasks.length,
              files: [],
              error: err ? err.message : 'Unbekannter Fehler'
            };
            safeSend('upload-batch-done', errorSummary);
            configStore.saveUploadRecovery(null).catch(error => debugLog(`upload recovery state could not be cleared after start failure: ${error.message}`));
            producerTracker.finish();
            if (!isAutoRetry) sendBatchWebhook(errorSummary, 0);
            if (uploadManager === manager) {
              uploadManager = null;
              globalThis._mhuUploadManagerRef = null;
              releaseUploadPowerSaveBlocker();
            }
          });
        }
        logMemorySnapshot('batch-start');
        return { started: true };
      })().then(resolve, async () => {
        resolve(await rejectPreparedUploadStart(manager, producerTracker, 'Upload konnte nicht gestartet werden', true));
      });
    });
  });
}

function getSkippedJobReason(config, hoster) {
  const accounts = Array.isArray(config?.hosters?.[hoster]) ? config.hosters[hoster] : [];
  const configured = accounts.filter(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
  if (configured.length === 0) return 'Kein gültiger Account für diesen Hoster';
  const excludedStates = configured
    .map(a => _accountCooldowns.getState(hoster, a.id))
    .filter(Boolean);
  if (excludedStates.length === configured.length) {
    if (excludedStates.every(state => state.mode === 'storage-exhausted')) {
      return 'Account-Speicher voll (pausiert)';
    }
    return 'Alle Accounts für diesen Hoster sind pausiert';
  }
  return 'Kein gültiger Account für diesen Hoster';
}

function sanitizeIncomingUploadJobs(rawJobs) {
  if (!Array.isArray(rawJobs)) return [];
  return rawJobs.filter(j => (
    j && typeof j === 'object' && !Array.isArray(j)
    && typeof j.file === 'string' && j.file.trim().length > 0
    && typeof j.hoster === 'string' && j.hoster.trim().length > 0
  ));
}

ipcMain.handle('start-upload', async (_event, payload) => {
  if (mcpUpdate.blocksTransfers() && !mcpUpdateResuming) return { error: 'MCP-Update wird vorbereitet' };
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  if (closeFlushRequested) return { error: 'Die Anwendung wird gerade beendet' };
  if (!settingsImportGate.canStartUpload()) return { error: 'Einstellungen werden gerade importiert' };
  if (uploadManager) {
    const existingManager = uploadManager;
    const inTeardown = existingManager._hasStartedBatch === true
      && (existingManager._acceptingAdditionalJobs === false || !existingManager.running || existingManager.abortController?.signal?.aborted === true);
    if (!inTeardown) {
      debugLog(`start-upload: rejected (existing upload active, running=${Boolean(existingManager.running)}, acceptingAdditionalJobs=${String(existingManager._acceptingAdditionalJobs)})`);
      return { error: 'Ein Upload wird bereits ausgeführt oder abgeschlossen' };
    }
    debugLog(`start-upload: waiting for batch teardown release (running=${Boolean(existingManager.running)}, acceptingAdditionalJobs=${String(existingManager._acceptingAdditionalJobs)})`);
    const released = await waitForUploadManagerRelease(existingManager, 10000);
    if (!released || uploadManager) {
      debugLog(`start-upload: rejected after teardown wait (released=${released}, activeManager=${Boolean(uploadManager)})`);
      return { error: 'Ein Upload wird bereits ausgeführt oder abgeschlossen' };
    }
    if (closeFlushRequested) return { error: 'Die Anwendung wird gerade beendet' };
    if (isAutomationPaused()) return { error: 'Automatik ist pausiert' };
    if (!settingsImportGate.canStartUpload()) return { error: 'Einstellungen werden gerade importiert' };
  }
  const config = configStore.load();
  const files = payload && Array.isArray(payload.files)
    ? payload.files.filter(f => typeof f === 'string' && f.trim().length > 0)
    : [];
  const hosters = payload && Array.isArray(payload.hosters)
    ? payload.hosters.filter(h => typeof h === 'string' && h.trim().length > 0)
    : [];
  const jobs = sanitizeIncomingUploadJobs(payload && payload.jobs);
  const isAutoRetry = !!(payload && payload.isAutoRetry);
  const sourceCleanupGroups = filterLocalSourceCleanupGroups(
    payload && Array.isArray(payload.sourceCleanupGroups) ? payload.sourceCleanupGroups : [],
    jobs
  );
  const batchPlan = summarizeBatchPlan({ files, hosters, jobs });

  logMarker('BATCH START', batchPlan);
  debugLog(`start-upload: files=${batchPlan.fileCount}, hosters=${batchPlan.destinationCount}, jobs=${batchPlan.plannedUploadCount}`);

  const pick = makeAccountPicker(config);
  const tasks = jobs.length > 0
    ? buildUploadTasksFromJobs(config, jobs, pick)
    : buildUploadTasks(config, files, hosters, pick);
  persistRotation(pick);

  const taskJobIds = new Set(tasks.map(t => t.jobId).filter(Boolean));
  const skippedJobs = jobs.filter(j => j.id && !taskJobIds.has(j.id)).map(j => ({
    jobId: j.id,
    file: j.file,
    fileName: (typeof j.fileName === 'string' && j.fileName) ? j.fileName : path.basename(j.file),
    size: Number(j.bytesTotal) || 0,
    hoster: j.hoster,
    reason: getSkippedJobReason(config, j.hoster)
  }));
  if (skippedJobs.length > 0) {
    debugLog(`  skipped ${skippedJobs.length} jobs: ${skippedJobs.map(s => s.hoster).join(', ')}`);
  }

  debugLog(`  tasks built: ${tasks.length}`);

  if (tasks.length === 0) {
    await appendUploadPlanAudit(batchPlan, 'start');
    if (isAutomationPaused()) {
      return { error: 'Automatik ist pausiert' };
    }
    const skippedSummary = stats.mergeSkippedIntoSummary({
      id: `skipped-${Date.now()}`,
      timestamp: new Date().toISOString(),
      total: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      files: []
    }, skippedJobs);
    try { await configStore.appendHistory(skippedSummary); _recordMegaDuplicatesFromBatch(skippedSummary); } catch (error) {
      debugLog(`appendHistory for skipped jobs failed: ${error.message}`);
    }
    setImmediate(() => safeSend('upload-batch-done', skippedSummary));
    return { started: false, taskCount: 0, skippedJobs };
  }

  const accountPools = buildAccountPools(config);
  reconcileSessionAccountOverrides(accountPools);
  const sharedMegaProxyManager = getOrCreateSharedMegaProxyManager(config.globalSettings?.mega);
  const _thisManager = new UploadManager(config.hosterSettings || {}, config.globalSettings || {}, accountPools, {
    megaProxyManager: sharedMegaProxyManager,
    keepMegaProxyWarm: true,
    acquireDoodstreamSession: (task) => doodstreamHealthCoordinator.acquire({
      username: String(task.username || '').trim(),
      password: String(task.password || '').trim()
    }),
    checkByseStorage: async (account, fileSize, signal) => {
      const storage = await fetchByseAccountStorage(account, { signal });
      return { isFull: isByseStorageFull(storage, fileSize), storage };
    },
    clearByseStorageCache: (accountId) => clearByseStorageCache(accountId),
    checkVoeStorage: async (account, fileSize, signal) => {
      const storage = await fetchVoeAccountStorage(account, { signal });
      return { isFull: isVoeStorageFull(storage, fileSize), storage };
    },
    clearVoeStorageCache: (accountId) => clearVoeStorageCache(accountId)
  });
  uploadManager = _thisManager;
  globalThis._mhuUploadManagerRef = _thisManager;

  const cleanupAbortedPreparation = () => {
    if (uploadManager === _thisManager) {
      uploadManager = null;
      globalThis._mhuUploadManagerRef = null;
    }
    try { _thisManager.dispose?.(); } catch {}
  };

  let recovery;
  let _loggedLinkJobIds;
  let earlySourceCleanup = null;
  let sourceCleanup;
  let sourceCleanupFingerprints;
  try {
    await registerAutomationCompletionJobs(_thisManager, jobs);
    await appendUploadPlanAudit(batchPlan, 'start');
    if (isAutomationPaused()) {
      cleanupAbortedPreparation();
      return { error: 'Automatik ist pausiert' };
    }

    recovery = {
      id: `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      startedAt: new Date().toISOString(),
      jobIds: tasks.map(task => task.jobId).filter(Boolean)
    };

    const hostersInBatch = new Set(tasks.map(t => t.hoster).filter(Boolean));
    for (const hoster of hostersInBatch) {
      const accounts = config.hosters && config.hosters[hoster];
      if (!Array.isArray(accounts) || accounts.length < 2) continue;
      const primary = accounts.find(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
      if (!primary) continue;
      const next = getNextFallbackAccount(config, hoster, primary.id);
      if (next) {
        _sessionAccountOverrides.set(hoster, next);
        rotLog(`main: pre-resolved fallback for ${hoster} -> ${next.id} (primary ${primary.id} will try acc2 on first failure)`);
      }
    }

    _jobLogCollector.clear();

    _loggedLinkJobIds = new Set();
    sourceCleanup = createSourceFileCleanup({
      fs,
      path,
      platform: process.platform,
      isEnabled: () => configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') === true,
      audit: appendSourceCleanupAudit,
      journal: sourceDeleteJournal,
      onReady: (token) => { if (earlySourceCleanup) earlySourceCleanup.request(token); }
    });
    earlySourceCleanup = createEarlySourceCleanup({
      cleanup: sourceCleanup,
      prepare: async () => {
        if (configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') !== true) return { disabled: true };
        const durableJobIds = new Set(_loggedLinkJobIds);
        await _thisManager._automationCompletionWriter?.flush();
        if (!(await flushUploadLogDurably())) return { queuePersisted: false, reason: 'upload-log-flush-failed' };
        if (!_flushProgressToRendererNow()) return { queuePersisted: false, reason: 'renderer-unavailable' };
        const queuePersisted = await requestQueuePersist();
        if (!queuePersisted) return { queuePersisted: false, reason: 'queue-persist-timeout' };
        return { queuePersisted: true, isDurable: (job) => durableJobIds.has(job.jobId) };
      },
      onError: (error) => debugLog(`source-cleanup per file error: ${error && error.message ? error.message : error}`),
      onRetry: (info) => {
        if (info.attempt === 1 || info.attempt % 3 === 0) {
          const details = sourceCleanup.describeToken?.(info.token) || null;
          debugLog(`source-cleanup early retry ${info.attempt}/${info.maxRetries}: token=${info.token} file=${info.file || details?.file || '-'} reason=${info.reason || 'retry'}`);
        }
      },
      onDrop: (info) => {
        const details = sourceCleanup.describeToken?.(info.token) || null;
        const file = info.file || details?.file || '';
        const hosters = Array.isArray(details?.hosters) ? details.hosters : [];
        debugLog(`source-cleanup early retry exhausted: token=${info.token} file=${file || '-'} reason=${info.reason || 'retries-exhausted'} retries=${info.retries}`);
        void appendSourceCleanupAudit({
          timestamp: new Date().toISOString(),
          outcome: 'deferred-exhausted',
          file,
          hosters,
          token: info.token,
          retries: info.retries,
          trigger: info.reason || 'early-cleanup-retries-exhausted',
          ...(info.error ? { error: info.error } : {})
        });
      }
    });
    try {
      sourceCleanupFingerprints = await sourceCleanup.registerGroups(sourceCleanupGroups);
    } catch (error) {
      cleanupAbortedPreparation();
      return { error: `Quelldatei-Schutz konnte nicht vorbereitet werden: ${error.message}` };
    }
    if (isAutomationPaused()) {
      cleanupAbortedPreparation();
      try { await configStore.saveUploadRecovery(null); } catch (error) { debugLog(`upload recovery state could not be cleared after automation pause: ${error.message}`); }
      return { error: 'Automatik ist pausiert' };
    }
  } catch (error) {
    cleanupAbortedPreparation();
    return { error: error && error.message ? error.message : 'Upload konnte nicht vorbereitet werden' };
  }
  for (const skipped of skippedJobs) sourceCleanup.markSkipped(skipped.jobId);
  _thisManager.sourceFileCleanup = sourceCleanup;
  const _producerTracker = trackUploadProducer(_thisManager);

  const progressBatch = createProgressBatch();
  const deliverProgress = batch => safeSend('upload-progress-batch', batch);
  let progressFlushTimer = null;
  const PROGRESS_BATCH_INTERVAL_MS = 200;

  function _flushProgressToRendererNow() {
    if (progressFlushTimer) {
      clearTimeout(progressFlushTimer);
      progressFlushTimer = null;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    return progressBatch.flush(deliverProgress, performance.now(), true);
  }

  function _queueProgressForRenderer(data) {
    progressBatch.push(data);
    if (progressFlushTimer) return;
    progressFlushTimer = setTimeout(() => {
      progressFlushTimer = null;
      progressBatch.flush(deliverProgress);
    }, PROGRESS_BATCH_INTERVAL_MS);
  }

  _thisManager._automationCompletionProgress = new Map();
  _thisManager._automationCompletionWriter = createAutomationCompletionWriter({
    schedule: callback => setTimeout(callback, 100),
    save: entries => configStore.saveAutomationCompletions(entries),
    onPersisted: entries => {
      for (const entry of entries) {
        const key = automationCompletionKey(entry);
        const progress = _thisManager._automationCompletionProgress.get(key);
        if (!progress) continue;
        _thisManager._automationCompletionProgress.delete(key);
        _queueProgressForRenderer(progress);
      }
    },
    onError: error => {
      debugLog(`automation completion ledger failed: ${error.message}`);
      if (_thisManager._automationCompletionProgress && _thisManager._automationCompletionProgress.size > 0) {
        for (const progress of _thisManager._automationCompletionProgress.values()) {
          _queueProgressForRenderer(progress);
        }
        _thisManager._automationCompletionProgress.clear();
      }
    }
  });

  uploadManager.on('statistics-transfer', ({ hoster, bytes }) => {
    uploadStatistics.activity(true);
    uploadStatistics.transfer(hoster, bytes);
  });
  uploadManager.on('statistics-outcome', data => uploadStatistics.outcome(data));

  uploadManager.on('progress', (data) => {
    if (data.status !== 'uploading') {
      debugLog(`progress: ${data.fileName} ${data.hoster} ${data.status} ${data.error || ''}`);
      _appendJobLog(data.jobId, {
        ts: Date.now(), kind: 'progress', status: data.status,
        hoster: data.hoster, accountId: data.accountId || null,
        error: data.error || null, attempt: data.attempt || 0, maxAttempts: data.maxAttempts || 0
      });
    }
    if (data.status === 'done' && data.result) {
      _uploadLogEvidenceCache = null;
      _uploadLogEvidenceGeneration++;
      _recordMegaDuplicateJobDone(data.fileName, data.hoster);
      const link = data.result.download_url || data.result.embed_url || data.result.file_code || '';
      if (link) {
        if (shouldLogHosterToFile(data.hoster)) {
          appendUploadLog(data.hoster || '', link, data.fileName || '');
        } else {
          debugLog(`upload-log: skip ${data.fileName} @ ${data.hoster} (logToFile disabled for hoster)`);
        }
        if (data.jobId) _loggedLinkJobIds.add(data.jobId);
      } else {
        debugLog(`WARNING: done but no link for ${data.fileName} @ ${data.hoster}: ${JSON.stringify(data.result)}`);
      }
    }
    if (data.status === 'done' && data.jobId) {
      const completion = _thisManager._automationCompletionMetadata?.get(data.jobId);
      if (completion) {
        const entry = { ...completion, completedAt: Date.now() };
        _thisManager._automationCompletionProgress.set(automationCompletionKey(entry), data);
        _thisManager._automationCompletionWriter.add(entry);
        return;
      }
    }
    _queueProgressForRenderer(data);
  });

  uploadManager.on('stats', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      uploadStatistics.activity(data.activeJobs > 0 && data.state !== 'idle');
      safeSend('upload-stats', data);
      if (data.state === 'uploading' && data.activeJobs > 0) {
        const speedMb = ((Number(data.globalSpeedKbs) || 0) / 1000).toFixed(1);
        updateTrayTooltip(`Upload: ${data.activeJobs} aktiv - ${speedMb} MB/s`);
        _maybeLogEventLoopDelay(data.activeJobs);
      } else {
        updateTrayTooltip('Multi-Hoster-Upload');
      }
    } catch (e) { debugLog(`stats listener error: ${e && e.message}`); }
  });

  uploadManager.on('job-settled', (event) => {
    if (event && event.jobId) untrackActiveLocalUploadJob(_thisManager, event.file, event.jobId);
    if (!event || !event.sourceCleanupToken || String(event.file || '').startsWith('mega://')) return;
    sourceCleanup.settle(event);
  });

  uploadManager.on('account-paused', ({ hoster, accountId, mode }) => {
    const record = _accountCooldowns.markFailure({ hoster, accountId, mode });
    if (hoster === 'doodstream.com') {
      try { invalidateDoodstreamAccountSessions(configStore.load().hosters, accountId); } catch {}
    }
    if (record) rotLog(`main: account-paused ${hoster} ${accountId} mode=${record.mode} failures=${record.failures} until=${record.pausedUntil || 'manual'}`);
  });

  uploadManager.on('account-succeeded', ({ hoster, accountId }) => {
    if (_accountCooldowns.markSuccess(hoster, accountId)) rotLog(`main: account-pause reset after success ${hoster} ${accountId}`);
  });

  uploadManager.on('account-failed', ({ hoster, accountId }) => {
    const cfg = configStore.load();
    if (hoster === 'doodstream.com') {
      invalidateDoodstreamAccountSessions(cfg.hosters, accountId);
    }
    const fallback = getNextFallbackAccount(cfg, hoster, accountId);
    if (fallback) {
      rotLog(`main: account-failed ${hoster} ${accountId} -> resolved fallback ${fallback.id}`);
      _thisManager.switchAccount(hoster, fallback);
      _sessionAccountOverrides.set(hoster, fallback);
      safeSend('account-switched', { hoster, fromAccountId: accountId, toAccountId: fallback.id });
    } else {
      rotLog(`main: account-failed ${hoster} ${accountId} -> NO fallback available (end of chain)`);
    }
  });

  const ROT_LOG_RENDERER_EVENTS = new Set([
    'switchAccount',
    'pre-job-swap',
    'try-alternate-after-fail',
    'mark-failed',
    'rotation-end',
    'doodstream-via-api',
    'doodstream-via-web',
    'suspect-reject-alt',
    'suspect-reject-exhausted'
  ]);
  uploadManager.on('rot-log', (entry) => {
    try {
      if (!entry || typeof entry !== 'object') return;
      const { ts, event, ...rest } = entry;
      const pairs = Object.entries(rest)
        .map(([k, v]) => {
          let sv;
          try { sv = typeof v === 'string' ? v : JSON.stringify(v); }
          catch { sv = '<unserializable>'; }
          return `${sanitizeSingleLogLine(k)}=${sanitizeSingleLogLine(sv)}`;
        })
        .join(' ');
      rotLog(`[${sanitizeSingleLogLine(event)}] ${pairs}`, ts);
      if (entry.jobId) {
        _appendJobLog(entry.jobId, { ts: ts || Date.now(), kind: 'rot', event, ...rest });
      }
      if (ROT_LOG_RENDERER_EVENTS.has(event)) {
        safeSend('account-rotation-log', entry);
      }
    } catch (e) { debugLog(`rot-log listener error: ${e && e.message}`); }
  });

  uploadManager.on('debug-log', (entry) => {
    try {
      const safeLine = redactUploadManagerLogMessage(entry);
      if (safeLine) debugLog(safeLine);
    } catch (e) { debugLog(`debug-log listener error: ${e && e.message}`); }
  });

  // Capture the manager identity at listener-registration time so the post-
  // batch null-out can compare against IT — not against whatever the global
  // happens to point at after an `await`. Without this, a renderer that
  // fires start-upload while we're still awaiting appendHistory would
  // create a fresh manager which the trailing `uploadManager = null` then
  // orphans (cancel/addJobs see null, the new batch keeps running invisibly).
  uploadManager.on('batch-done', async (summary) => {
    uploadStatistics.finishBatch();
    void uploadStatistics.flush().catch(error => debugLog(`statistics save failed: ${error.message}`));
    summary = stats.mergeSkippedIntoSummary(summary, skippedJobs);
    let automationCompletionsPersisted = true;
    try { await _thisManager._automationCompletionWriter?.flush(); } catch (error) {
      automationCompletionsPersisted = false;
      debugLog(`automation completion ledger failed: ${error.message}`);
    }
    if (!automationCompletionsPersisted) {
      const failedJobIds = new Set();
      for (const progress of _thisManager._automationCompletionProgress.values()) {
        if (progress.jobId) failedJobIds.add(progress.jobId);
        _queueProgressForRenderer({
          ...progress,
          status: 'error',
          error: 'Automatik-Abschlussnachweis konnte nicht gespeichert werden'
        });
      }
      _thisManager._automationCompletionProgress.clear();
      let changed = 0;
      for (const file of summary.files || []) {
        for (const result of file.results || []) {
          if (!failedJobIds.has(result.jobId)) continue;
          result.status = 'error';
          result.error = 'Automatik-Abschlussnachweis konnte nicht gespeichert werden';
          changed++;
        }
      }
      summary.succeeded = Math.max(0, Number(summary.succeeded) - changed);
      summary.failed = Math.max(0, Number(summary.failed) + changed);
    }
    lastSessionSummary = summary;
    debugLog(`batch-done: total=${summary.total} ok=${summary.succeeded} fail=${summary.failed}`);
    logMarker('BATCH END', { total: summary.total, ok: summary.succeeded, fail: summary.failed });
    logMemorySnapshot('batch-done');
    const _batchDurationSec = _thisManager && _thisManager.startTime
      ? Math.round((Date.now() - _thisManager.startTime) / 1000)
      : 0;
    let historyPersisted = true;
    try { await configStore.appendHistory(summary); _recordMegaDuplicatesFromBatch(summary); } catch (err) {
      historyPersisted = false;
      debugLog(`appendHistory failed: ${err.message}`);
    }
    _flushProgressToRendererNow();
    const queuePersisted = await requestUploadFinalization(summary, !automationCompletionsPersisted);
    const finalizationPersisted = queuePersisted && automationCompletionsPersisted;
    if (finalizationPersisted) {
      try { await configStore.saveUploadRecovery(null); } catch (error) { debugLog(`upload recovery state could not be cleared: ${error.message}`); }
    }
    if (!finalizationPersisted) debugLog('upload finalization blocked: queue or automation completion evidence was not persisted');
    await earlySourceCleanup.close();
    await sourceCleanup.finishBatch({ historyPersisted, queuePersisted: finalizationPersisted });
    await _automationCompletionRemovalBatcher.flush();
    _thisManager._activeLocalJobIdsByPath?.clear();
    _producerTracker.finish();

    if (uploadManager === _thisManager) {
      uploadManager = null;
      globalThis._mhuUploadManagerRef = null;
      releaseUploadPowerSaveBlocker();
      try { _thisManager.dispose?.(); } catch {}
      void flushRetiredMegaProxyManagers();
    } else {
      debugLog('batch-done: skipping uploadManager null-out - a newer manager replaced this one mid-await');
    }

    const fullyAborted = isAllAborted(summary);
    let webhookPromise = null;
    if (isAutoRetry) {
      debugLog('webhook: skipped - auto-retry round (initial batch already notified)');
    } else if (fullyAborted) {
      debugLog('webhook: skipped - batch fully aborted/cancelled');
    } else {
      webhookPromise = sendBatchWebhook(summary, _batchDurationSec, { aborted: fullyAborted }).catch(err => {
        debugLog(`webhook: background dispatch failed: ${_scrubWebhookErrorText(err && err.message ? err.message : err)}`);
      });
    }

    if (shutdownMode !== 'nothing' && webhookPromise && !fullyAborted && !closeFlushRequested && !quitTeardownStarted) {
      let webhookCapTimer = null;
      try {
        await Promise.race([
          webhookPromise,
          new Promise(resolve => {
            webhookCapTimer = setTimeout(resolve, 15_000);
          })
        ]);
      } finally {
        if (webhookCapTimer) clearTimeout(webhookCapTimer);
      }
    }

    if (!fullyAborted && !closeFlushRequested && !quitTeardownStarted) {
      handleShutdownAfterFinish();
    }
  });

  trackActiveLocalUploadTasks(_thisManager, tasks);
  const startResult = await startPreparedUploadBatch({
    manager: _thisManager,
    tasks,
    producerTracker: _producerTracker,
    recovery,
    isAutoRetry
  });
  if (!startResult.started) {
    _thisManager._activeLocalJobIdsByPath?.clear();
    return startResult;
  }
  debugLog('start-upload returning started=true after startBatch acceptance');
  return { ...startResult, taskCount: tasks.length, skippedJobs, sourceCleanupFingerprints };
});

// Logged at batch boundaries so we can spot memory growth between batches
// across long sessions (main process side only — the renderer's live view
// still uses DevTools for profiling). Non-invasive: single line per boundary.
function logMemorySnapshot(label) {
  try {
    const m = process.memoryUsage();
    const mb = (n) => (n / 1024 / 1024).toFixed(1);
    debugLog(`memory[${label}]: rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}MB external=${mb(m.external)}MB arrayBuffers=${mb(m.arrayBuffers)}MB`);
  } catch {}
}

ipcMain.handle('cancel-upload', async () => {
  if (uploadManager) {
    uploadManager.cancel();
  }
  await mcpUpdate.excludeResumeJobs(null);
  return true;
});

ipcMain.handle('cancel-selected-jobs', async (_event, jobIds) => {
  if (uploadManager) {
    uploadManager.cancelJobs(Array.isArray(jobIds) ? jobIds : []);
  }
  await mcpUpdate.excludeResumeJobs(Array.isArray(jobIds) ? jobIds.filter(id => typeof id === 'string') : []);
  return true;
});

function checkBatchAcceptingGate(batchManager) {
  if (mcpUpdate.blocksTransfers() && !mcpUpdateResuming) return { error: 'MCP-Update wird vorbereitet' };
  if (closeFlushRequested || quitTeardownStarted) return { error: 'Die Anwendung wird gerade beendet' };
  if (isAutomationPaused()) return { error: 'Automatik ist pausiert' };
  if (!batchManager || uploadManager !== batchManager || !batchManager.running) return { error: 'Kein Upload aktiv' };
  if (batchManager.abortController?.signal?.aborted || batchManager._acceptingAdditionalJobs === false) {
    return { ok: false, added: 0, rejected: 'batch-ending', error: 'Upload wird gerade abgeschlossen' };
  }
  if (batchManager.isStoppingAfterActive()) return { error: 'Warteschlange angehalten' };
  return null;
}

ipcMain.handle('add-jobs-to-batch', async (_event, payload) => {
  const batchManager = uploadManager;
  const initialGate = checkBatchAcceptingGate(batchManager);
  if (initialGate) return initialGate;
  const config = configStore.getUploadAccountSnapshot();
  const jobs = sanitizeIncomingUploadJobs(payload && payload.jobs);
  const sourceCleanupGroups = filterLocalSourceCleanupGroups(
    payload && Array.isArray(payload.sourceCleanupGroups) ? payload.sourceCleanupGroups : [],
    jobs
  );
  const pick = makeAccountPicker(config);
  const tasks = buildUploadTasksFromJobs(config, jobs, pick);
  persistRotation(pick);
  const taskJobIds = new Set(tasks.map(t => t.jobId).filter(Boolean));
  const skippedJobs = jobs
    .filter(j => j && j.id && !taskJobIds.has(j.id))
    .map(j => ({ jobId: j.id, hoster: j.hoster, reason: getSkippedJobReason(config, j.hoster) }));
  const sourceCleanupFingerprints = batchManager.sourceFileCleanup
    ? await batchManager.sourceFileCleanup.registerGroups(sourceCleanupGroups)
    : {};
  const postCleanupGate = checkBatchAcceptingGate(batchManager);
  if (postCleanupGate) return postCleanupGate;
  if (batchManager.sourceFileCleanup) {
    for (const skipped of skippedJobs) batchManager.sourceFileCleanup.markSkipped(skipped.jobId);
  }

  if (tasks.length === 0) {
    debugLog(`add-jobs-to-batch: 0 tasks built (${skippedJobs.length} skipped: no account)`);
    if (jobs.length > 0) await appendUploadPlanAudit(summarizeBatchPlan({ jobs }), 'add');
    return { added: 0, skippedJobs, alreadyInBatchJobIds: [], sourceCleanupFingerprints };
  }

  await registerAutomationCompletionJobs(batchManager, jobs);
  const postRegisterGate = checkBatchAcceptingGate(batchManager);
  if (postRegisterGate) return postRegisterGate;
  const latestConfig = { hosters: configStore.getHosters() };
  const livePools = buildAccountPools(latestConfig);
  reconcileSessionAccountOverrides(livePools);
  batchManager.updateAccountPools(livePools);
  _accountCooldowns.releaseExpired();
  const addedHosters = new Set(tasks.map(t => t.hoster).filter(Boolean));
  for (const key of _accountCooldowns.activeKeys()) {
    const sep = key.indexOf(':');
    if (sep <= 0) continue;
    const hoster = key.slice(0, sep);
    const accountId = key.slice(sep + 1);
    if (addedHosters.has(hoster)) batchManager.primeFailedAccount(hoster, accountId);
  }
  for (const hoster of addedHosters) {
    if (batchManager.getOverride(hoster)) continue;
    const sessionOverride = _sessionAccountOverrides.get(hoster);
    const liveOverride = sessionOverride && Array.isArray(livePools[hoster])
      ? livePools[hoster].find(a => a && a.id === sessionOverride.id)
      : null;
    if (liveOverride && !_accountCooldowns.isExcluded(hoster, liveOverride.id)) {
      batchManager.switchAccount(hoster, liveOverride);
      continue;
    }
    const accounts = latestConfig.hosters && latestConfig.hosters[hoster];
    if (!Array.isArray(accounts) || accounts.length < 2) continue;
    const primary = accounts.find(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
    if (!primary) continue;
    const next = getNextFallbackAccount(latestConfig, hoster, primary.id);
    if (next) {
      _sessionAccountOverrides.set(hoster, next);
      batchManager.switchAccount(hoster, next);
      rotLog(`main: pre-resolved fallback for ${hoster} (add-jobs-to-batch) -> ${next.id}`);
    }
  }
  const trackedLocalTasks = trackActiveLocalUploadTasks(batchManager, tasks);
  const addResult = batchManager.addJobs(tasks);
  if (addResult && addResult.rejected === 'batch-ending') {
    for (const [trackedKey, trackedJobId] of trackedLocalTasks) {
      const ids = batchManager._activeLocalJobIdsByPath?.get(trackedKey);
      if (ids) {
        ids.delete(trackedJobId);
        if (ids.size === 0) batchManager._activeLocalJobIdsByPath.delete(trackedKey);
      }
    }
    debugLog('add-jobs-to-batch: rejected (batch-ending)');
    return { ok: false, added: 0, rejected: 'batch-ending', error: 'Upload wird gerade abgeschlossen' };
  }
  const added = typeof addResult === 'number' ? addResult : (addResult && addResult.added) || 0;
  const alreadyInBatchJobIds = (addResult && Array.isArray(addResult.alreadyInBatchJobIds))
    ? addResult.alreadyInBatchJobIds
    : [];
  debugLog(
    `add-jobs-to-batch: ${added} of ${tasks.length} tasks added (${alreadyInBatchJobIds.length} already in batch, ${skippedJobs.length} skipped)`
  );
  if (jobs.length > 0) await appendUploadPlanAudit(summarizeBatchPlan({ jobs }), 'add');
  return { added, skippedJobs, alreadyInBatchJobIds, sourceCleanupFingerprints };
});

ipcMain.handle('finish-after-active', () => {
  if (uploadManager) {
    uploadManager.finishAfterActive();
  }
  return true;
});

ipcMain.handle('get-session-failed-accounts', () => {
  _accountCooldowns.releaseExpired();
  return _accountCooldowns.activeKeys();
});

ipcMain.handle('get-session-failed-account-states', () => {
  _accountCooldowns.releaseExpired();
  return _accountPauseSnapshot(_accountCooldowns.list());
});

ipcMain.handle('reset-session-failed-account', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return { ok: false };
  const { hoster, accountId } = payload;
  if (!hoster || !accountId) return { ok: false };
  const key = `${hoster}:${accountId}`;
  const removed = _accountCooldowns.reset(hoster, accountId);
  if (hoster === 'byse.sx') clearByseStorageCache(accountId);
  if (hoster === 'voe.sx') clearVoeStorageCache(accountId);
  if (hoster === 'doodstream.com') {
    try { invalidateDoodstreamAccountSessions(configStore.load().hosters, accountId); } catch {}
  }
  rotLog(`session-failed: manual reset ${key} (was set: ${removed})`);
  return { ok: true, removed };
});

ipcMain.handle('reset-all-session-failed-accounts', () => {
  const count = _accountCooldowns.clear();
  clearByseStorageCache();
  clearVoeStorageCache();
  try { invalidateDoodstreamAccountSessions(configStore.load().hosters); } catch {}
  rotLog(`session-failed: cleared all (${count})`);
  return { ok: true, count };
});

ipcMain.handle('get-job-log', (_event, jobId) => {
  if (!jobId || typeof jobId !== 'string') return [];
  const arr = _jobLogCollector.get(jobId);
  return Array.isArray(arr) ? arr.slice() : [];
});

ipcMain.handle('get-log-paths', () => {
  return getAllLogPaths();
});

ipcMain.handle('get-app-info', () => {
  return {
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    platform: process.platform,
    arch: process.arch,
    osRelease: require('os').release(),
    pid: process.pid,
    isPackaged: app.isPackaged,
    threadpoolSize: Number(process.env.UV_THREADPOOL_SIZE) || 4,
    logVerbose: _logVerbose
  };
});

ipcMain.handle('reveal-log-file', async (_event, target) => {
  const { shell } = require('electron');
  const paths = getAllLogPaths();
  const file = (target && typeof target === 'string' && paths[target]) || null;
  try {
    if (file) {
      const exists = await fs.promises.access(file).then(() => true, () => false);
      if (exists) {
        shell.showItemInFolder(file);
        return { ok: true, path: file };
      }
    }
    const dir = getLogOpenDirectory(file, paths.logDir, path);
    if (dir) {
      await fs.promises.mkdir(dir, { recursive: true });
      shell.openPath(dir);
      return { ok: true, path: dir };
    }
    return { ok: false, error: 'Kein Log-Pfad gefunden' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('test-webhook', async (event, payload) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, error: 'Zugriff verweigert' };
  }
  const target = typeof payload === 'string'
    ? payload.trim()
    : (payload && typeof payload === 'object' && typeof payload.url === 'string' ? payload.url.trim() : '');
  const mention = payload && typeof payload === 'object' && typeof payload.mention === 'string' ? payload.mention : '';
  const validated = _validateWebhookTargetUrl(target);
  if (!validated || !validated.ok || typeof validated.url !== 'string') {
    return { ok: false, error: (validated && validated.error) || 'Ungültige Webhook-URL' };
  }
  try {
    const gs = configStore.load().globalSettings || {};
    const req = buildWebhookRequest(validated.url, {
      total: 3, succeeded: 2, failed: 1,
      files: [{ name: 'test.mkv', results: [
        { hoster: 'voe.sx', status: 'done' },
        { hoster: 'byse.sx', status: 'done' },
        { hoster: 'doodstream.com', status: 'error', error: 'Testfehler' }
      ] }]
    }, {
      durationSec: 754,
      appVersion: app.getVersion(),
      machineName: require('os').hostname(),
      mention,
      language: gs.language || 'en',
      timestamp: new Date().toISOString()
    });
    const res = await undiciFetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      redirect: 'manual',
      dispatcher: getSafeWebhookDispatcher(),
      signal: AbortSignal.timeout(10_000)
    });
    await res.body?.cancel?.().catch(() => {});
    return { ok: res.status >= 200 && res.status < 300, status: res.status };
  } catch (err) {
    return { ok: false, error: _scrubWebhookErrorText(err && err.message ? err.message : String(err)) };
  }
});

ipcMain.handle('set-log-verbose', (_event, enabled) => {
  setLogVerbose(enabled);
  logMarker('VERBOSE TOGGLE', { enabled: _logVerbose });
  return { ok: true, verbose: _logVerbose };
});

async function createSupportBundle() {
  const { dialog } = require('electron');
  try {
    await _flushDebugLog();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const defaultName = `multi-hoster-support-${stamp}.txt`;
    const desktop = (() => { try { return app.getPath('desktop'); } catch { return app.getPath('userData'); } })();
    const res = await dialog.showSaveDialog(getActiveDialogWindow(), {
      title: shellText('Diagnose-Paket speichern', 'Save diagnostics package'),
      defaultPath: path.join(desktop, defaultName),
      filters: [{ name: 'Text', extensions: ['txt'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    let cfg;
    try { cfg = configStore.load(); } catch { cfg = null; }
    let paths = null;
    try { if (cfg) paths = getAllLogPaths(); } catch {}
    const nativeReports = nativeStartupLog ? await nativeStartupLog.reportsAsync() : [];
    const nativeFiles = nativeStartupLog ? await nativeStartupLog.filesAsync() : [];
    const text = await buildSupportBundleText({
      header: {
        App: app.getName(),
        Version: app.getVersion(),
        Electron: process.versions.electron,
        Node: process.versions.node,
        Chrome: process.versions.chrome,
        Platform: process.platform,
        Arch: process.arch,
        OS: `${require('os').type()} ${require('os').release()}`,
        Packaged: app.isPackaged,
        Verbose: _logVerbose,
        PID: process.pid,
        CreatedAt: new Date().toISOString(),
        ConfigAvailable: !!cfg
      },
      sanitizedConfig: sanitizeConfig(cfg),
      secrets: collectSecretValues(cfg),
      files: [
        ...nativeReports.slice(0, 3).map(file => ({ ...file, maxBytes: 5 * 1024 * 1024 })),
        ...nativeFiles.slice(0, 4).map(file => ({ ...file, maxBytes: 1024 * 1024 })),
        { label: 'startup-diagnostics.jsonl (previous sessions)', path: startupDiagnostics.filePath + '.1', maxBytes: 1024 * 1024 },
        { label: 'startup-diagnostics.jsonl', path: startupDiagnostics.filePath, maxBytes: 1024 * 1024 },
        ...(cfg && paths ? [
        { label: 'debug.log (last 5 MB)', path: paths.debug, maxBytes: 5 * 1024 * 1024 },
        { label: 'account-rotation.log (last 2 MB)', path: paths.accountRotation, maxBytes: 2 * 1024 * 1024 },
        { label: 'doodstream-debug.log (last 2 MB)', path: paths.doodstreamDebug, maxBytes: 2 * 1024 * 1024 },
        { label: 'crash.log', path: paths.crashLog, maxBytes: 1 * 1024 * 1024 },
        { label: 'upload-audit.log (last 2 MB)', path: paths.uploadAudit, maxBytes: 2 * 1024 * 1024 },
        { label: 'fileuploader.log (last 1 MB)', path: paths.fileuploader, maxBytes: 1 * 1024 * 1024 }
        ] : [])
      ]
    });
    await fs.promises.writeFile(res.filePath, text, 'utf-8');
    logMarker('SUPPORT BUNDLE', { path: res.filePath, bytes: text.length });
    return { ok: true, path: res.filePath, bytes: text.length };
  } catch (err) {
    debugLog(`create-support-bundle failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

ipcMain.handle('create-support-bundle', createSupportBundle);

ipcMain.handle('open-log-folder', async () => {
  const { shell } = require('electron');
  const primary = getLogFilePath();
  if (await fs.promises.access(primary).then(() => true, () => false)) {
    shell.showItemInFolder(primary);
    return { ok: true, path: primary };
  }
  const rot = getRotLogPath();
  if (rot && await fs.promises.access(rot).then(() => true, () => false)) {
    shell.showItemInFolder(rot);
    return { ok: true, path: rot };
  }
  try {
    const dir = path.dirname(primary);
    await fs.promises.mkdir(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true, path: dir };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('clear-history', async () => {
  assertConfigWriteAllowed();
  await configStore.clearHistory();
  _invalidateMegaHistoryDupMap();
  return true;
});

async function syncImportedRuntime(config, prevMega = null) {
  cloudLogSettingsCache = config.globalSettings?.cloudLogSync || {};
  clearByseStorageCache();
  clearVoeStorageCache();
  _invalidateUploadLogEvidenceCache();
  _invalidateMegaHistoryDupMap();
  try {
    await cloudLogSync.configure({
      enabled: config.globalSettings?.cloudLogSync?.enabled === true,
      apiKey: config.globalSettings?.cloudLogSync?.apiKey || ''
    });
  } catch {
    debugLog('cloud-log: imported settings could not connect');
  }
  const warnings = [];
  try {
    setLogVerbose(!!config.globalSettings.logVerbose);
    if (uploadManager) {
      uploadManager.updateSettings(config.hosterSettings, config.globalSettings);
      uploadManager.replaceAccountPools(buildAccountPools(config));
    }
    notifyUploadManagerMegaSettingsChanged(prevMega, config.globalSettings);
    refreshTrayLanguage();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(!!config.globalSettings.alwaysOnTop);
  } catch (error) {
    debugLog(`backup runtime settings failed: ${error.message}`);
    warnings.push('allgemeine Laufzeiteinstellungen');
  }
  try {
    stopFolderMonitor();
    const folderSettings = config.globalSettings.folderMonitor;
    if (folderSettings && folderSettings.enabled && folderSettings.folderPath) await startFolderMonitor(folderSettings);
  } catch (error) {
    debugLog(`backup folder monitor sync failed: ${error.message}`);
    warnings.push('Ordnerüberwachung');
  }

  try {
    if (config.globalSettings.showDropTarget) createDropTargetWindow();
    else destroyDropTargetWindow();
  } catch (error) {
    debugLog(`backup drop target sync failed: ${error.message}`);
    warnings.push('Drop-Target');
  }
  try {
    reconfigureCloudDropBridge();
    emitCloudDropBridgeHostersUpdated('import');
  } catch (error) {
    debugLog(`backup clouddrop-bridge sync failed: ${error.message}`);
  }
  return warnings;
}

async function applyImportedSettings(imported) {
  if (mcpUpdate.blocksTransfers()) throw new Error('MCP-Update wird vorbereitet');
  settingsImportGate.begin();
  try {
    await waitForConfigStoreWrites();
    let prevMega = null;
    try {
      const existingCfg = configStore.load();
      invalidateDoodstreamAccountSessions(existingCfg.hosters);
      const existingMega = existingCfg.globalSettings?.mega;
      if (existingMega && typeof existingMega === 'object') prevMega = { ...existingMega };
    } catch {}
    const preparationWarnings = [];
    const prepared = prepareImportedSettings(imported, { warnings: preparationWarnings });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const preImportPath = configStore.filePath.replace('.json', `.pre-import-${ts}.json`);
    await fs.promises.copyFile(configStore.filePath, preImportPath).catch(() => {});
    await configStore.replaceSettings(prepared);
    _rotationCursors = {};
    _accountCooldowns.clear();
    _sessionAccountOverrides.clear();
    const config = configStore.load();
    _invalidateLogSettings(config.globalSettings);
    const warnings = await syncImportedRuntime(config, prevMega);
    return {
      config: {
        ...config,
        globalSettings: sanitizeGlobalSettingsForRenderer(config.globalSettings)
      },
      warnings: [...new Set([...preparationWarnings, ...warnings])]
    };
  } finally {
    settingsImportGate.end();
  }
}

const LOCAL_BACKUP_MAX_BYTES = 8 * 1024 * 1024;

async function readBackupFileAsync(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > LOCAL_BACKUP_MAX_BYTES) throw new Error('Backup-Datei ist zu groß oder ungültig');
  return fs.promises.readFile(filePath);
}

ipcMain.handle('export-backup', async (_event, options = {}) => {
  const password = typeof options?.password === 'string' ? options.password : undefined;
  if (password !== undefined && (password.trim().length < 8 || password.length > 1024)) {
    throw new Error('Das Backup-Passwort muss zwischen 8 und 1024 Zeichen lang sein');
  }
  const _bd = new Date();
  const _bdate = `${String(_bd.getDate()).padStart(2, '0')}-${String(_bd.getMonth() + 1).padStart(2, '0')}-${_bd.getFullYear()}`;
  const { canceled, filePath } = await dialog.showSaveDialog(getActiveDialogWindow(), {
    title: shellText('Backup exportieren', 'Export backup'),
    defaultPath: `${_bdate}-multihoster-backup.mhu`,
    filters: password !== undefined
      ? [{ name: shellText('Multi-Hoster Backup (verschlüsselt)', 'Multi Hoster backup (encrypted)'), extensions: ['mhu'] }]
      : [
          { name: shellText('Multi-Hoster Backup (verschlüsselt)', 'Multi Hoster backup (encrypted)'), extensions: ['mhu'] },
          { name: shellText('Multi-Hoster Backup (Klartext JSON)', 'Multi Hoster backup (plain JSON)'), extensions: ['json'] }
        ]
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await waitForConfigStoreWrites();
  const config = createPortableSettingsSnapshot(configStore.load());
  if (filePath.toLowerCase().endsWith('.json')) {
    if (typeof password === 'string') throw new Error('Passwortgeschützte Backups müssen als .mhu gespeichert werden');
    await fs.promises.writeFile(filePath, JSON.stringify(config, null, 2), 'utf-8');
  } else {
    const encrypted = await backupCrypto.encryptAsync(config, password);
    await fs.promises.writeFile(filePath, encrypted);
  }
  return { ok: true, path: filePath };
});

ipcMain.handle('import-backup', async (_event, legacyPassword) => {
  let buffer;
  let sourcePath = _lastImportPath;
  try {
    if (legacyPassword && sourcePath) {
      buffer = await readBackupFileAsync(sourcePath);
    } else {
      const { canceled, filePaths } = await dialog.showOpenDialog(getActiveDialogWindow(), {
        title: shellText('Backup importieren', 'Import backup'),
        filters: [
          { name: 'Multi Hoster backup', extensions: ['mhu', 'json'] },
          { name: 'Verschlüsselt (.mhu)', extensions: ['mhu'] },
          { name: 'Klartext (.json)', extensions: ['json'] }
        ],
        properties: ['openFile']
      });
      if (canceled || !filePaths.length) return { ok: false, canceled: true };
      sourcePath = filePaths[0];
      buffer = await readBackupFileAsync(sourcePath);
      _lastImportPath = sourcePath;
    }
  } catch (err) {
    _lastImportPath = null;
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  let imported;
  const looksLikeJson = buffer.length >= 1 && (buffer[0] === 0x7B || buffer[0] === 0x20 || buffer[0] === 0x0A || buffer[0] === 0x0D || buffer[0] === 0x09 || buffer[0] === 0xEF);
  if (looksLikeJson) {
    try {
      const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
      imported = JSON.parse(text);
    } catch (err) {
      _lastImportPath = null;
      return { ok: false, error: 'Klartext-Backup ist kein gültiges JSON: ' + (err.message || err) };
    }
  } else {
    try {
      imported = await backupCrypto.decryptAsync(buffer, legacyPassword);
    } catch (err) {
      if (err && err.needsPassword) {
        if (err.passwordProtected) {
          const message = 'Dieses Backup ist passwortgeschützt. Bitte Backup-Passwort eingeben.';
          return { ok: false, needsPassword: true, passwordProtected: true, error: message, hint: message };
        }
        return { ok: false, needsPassword: true, passwordProtected: false, hint: 'Falls dieses Backup mit der aktuellen Version erzeugt wurde, ist die Datei vermutlich beim Transfer beschädigt worden (z. B. FTP-Text-Modus). Versuch es mit einem Klartext-JSON-Export.' };
      }
      if (legacyPassword) {
        return { ok: false, needsPassword: true, passwordProtected: Boolean(err && err.passwordProtected), hint: err && err.message ? err.message : 'Falsches Passwort oder beschädigte Datei' };
      }
      _lastImportPath = null;
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }
  _lastImportPath = null;
  try {
    return { ok: true, ...await applyImportedSettings(imported) };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
});

ipcMain.handle('online-backup:list-managed', (event) => (
  invokeTrustedOnlineBackupIpc(event, () => onlineBackupManager.listManaged())
));

ipcMain.handle('online-backup:create-managed', (event, retention) => (
  invokeTrustedOnlineBackupIpc(event, () => {
    try {
      return onlineBackupManager.createManaged(normalizeOnlineBackupRetention(retention));
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  })
));

ipcMain.handle('online-backup:copy-managed', (event, id) => (
  invokeTrustedOnlineBackupIpc(event, () => {
    try {
      return onlineBackupManager.copyManaged(requireCanonicalOnlineBackupId(id));
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  })
));

ipcMain.handle('online-backup:delete-managed', (event, id) => (
  invokeTrustedOnlineBackupIpc(event, () => {
    try {
      return onlineBackupManager.deleteManaged(requireCanonicalOnlineBackupId(id));
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  })
));

ipcMain.handle('online-backup:restore', (event, key) => (
  invokeTrustedOnlineBackupIpc(event, async () => {
    try {
      if (mcpUpdate.blocksTransfers()) throw new Error('MCP-Update wird vorbereitet');
      const normalized = String(key || '').trim();
      if (normalized.length > 128) throw new Error('Online-Sicherungsschlüssel ist ungültig');
      const payload = await downloadOnlineBackup(normalized);
      assertMcpRequestLive(event);
      return { ok: true, ...await applyImportedSettings(payload.settings) };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  })
));

let _uploadLogEvidenceCache = null;
let _uploadLogEvidenceInFlight = null;
let _uploadLogEvidenceGeneration = 0;
let _megaDuplicateMapCache = null;
let _megaHistoryDupMap = null;
let _megaHistoryDupInFlight = null;
let _megaHistoryDupGeneration = 0;

function _addMegaDuplicateEntry(map, fileName, hoster) {
  if (!map) return;
  const key = String(fileName || '').trim().toLowerCase();
  if (!key) return;
  const normalizedHoster = String(hoster || '').trim().toLowerCase();
  if (!normalizedHoster) return;
  let hosters = map.get(key);
  if (!hosters) {
    hosters = new Set();
    map.set(key, hosters);
  }
  hosters.add(normalizedHoster);
}

function _recordMegaDuplicateJobDone(fileName, hoster) {
  if (!fileName || !hoster) return;
  _addMegaDuplicateEntry(_megaHistoryDupMap, fileName, hoster);
  if (_megaHistoryDupInFlight) {
    _megaHistoryDupInFlight.pendingEntries.push({ fileName, hoster });
  }
  if (_megaDuplicateMapCache?.map) {
    _addMegaDuplicateEntry(_megaDuplicateMapCache.map, fileName, hoster);
  }
}

function _recordMegaDuplicatesFromBatch(summary) {
  if (!summary || !Array.isArray(summary.files)) return;
  for (const file of summary.files) {
    const name = String(file?.name || '').trim();
    if (!name) continue;
    for (const res of Array.isArray(file?.results) ? file.results : []) {
      if (res?.status !== 'done' || !res.hoster) continue;
      _recordMegaDuplicateJobDone(name, res.hoster);
    }
  }
}

function _invalidateMegaHistoryDupMap() {
  _megaHistoryDupMap = null;
  _megaHistoryDupGeneration++;
  _megaDuplicateMapCache = null;
}

function _invalidateUploadLogEvidenceCache() {
  _uploadLogEvidenceCache = null;
  _megaDuplicateMapCache = null;
  _uploadLogEvidenceGeneration++;
}

async function _collectOwnUploadLogFileInfos() {
  const MAX_FILES = 256;
  const basePath = getBaseLogFilePath();
  const dir = path.dirname(basePath);
  const ext = path.extname(basePath);
  const name = path.basename(basePath, ext);
  const directories = new Set([dir]);
  if (_activeLogPath) directories.add(path.dirname(_activeLogPath));
  try {
    const desktop = app.getPath('desktop');
    if (desktop) directories.add(desktop);
  } catch {}
  try { directories.add(app.getPath('userData')); } catch {}
  const logFiles = new Set();
  for (const directory of directories) {
    try {
      const directoryHandle = await fs.promises.opendir(directory);
      let directoryEntries = 0;
      for await (const entry of directoryHandle) {
        directoryEntries++;
        if (directoryEntries > 50000) {
          debugLog(`upload-log scan: directory entry cap reached in ${directory}`);
          break;
        }
        if (typeof entry.isFile === 'function' && !entry.isFile()) continue;
        const file = entry.name;
        if (
          isManagedUploadLogFileName(file, { baseName: name, ext })
          || isManagedUploadLogFileName(file, { baseName: 'fileuploader', ext: '.log' })
        ) {
          logFiles.add(path.join(directory, file));
        }
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  if (_activeLogPath) logFiles.add(_activeLogPath);
  logFiles.add(basePath);

  const fileInfos = [];
  for (const logPath of logFiles) {
    try {
      const stat = await fs.promises.stat(logPath);
      if (!stat.isFile()) continue;
      fileInfos.push({ path: logPath, mtimeMs: Number(stat.mtimeMs) || 0, size: Number(stat.size) || 0 });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  fileInfos.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.path.localeCompare(a.path));
  let selectedFiles = fileInfos;
  if (fileInfos.length > MAX_FILES) {
    debugLog(`upload-log scan: capping ${fileInfos.length} managed log files to newest ${MAX_FILES}`);
    selectedFiles = fileInfos.slice(0, MAX_FILES);
  }
  const signature = selectedFiles.map(info => `${info.path}\u0000${info.mtimeMs}\u0000${info.size}`).join('\n');
  return { selectedFiles, signature };
}

async function _scanOwnUploadLogFiles(selectedFiles) {
  const MAX_ENTRIES = 250000;
  const MAX_BYTES = 256 * 1024 * 1024;
  const entries = new Map();
  let actualBytes = 0;
  let reachedCap = false;
  for (const fileInfo of selectedFiles) {
    if (reachedCap) break;
    if (actualBytes >= MAX_BYTES) {
      debugLog('upload-log scan: reached 256 MB read cap, stopping scan');
      break;
    }
    try {
      const remainingBytes = Math.max(1, MAX_BYTES - actualBytes);
      for await (const parsed of iterateUploadLogEntries(fileInfo.path, {
        maxBytes: remainingBytes,
        onBytes(bytes) {
          actualBytes += bytes;
        }
      })) {
        if (parsed.confirmed !== true) continue;
        const key = `${parsed.hoster.toLowerCase()}\u0000${parsed.fileName.toLowerCase()}`;
        const previous = entries.get(key);
        const timestamp = Number.isFinite(parsed.ts) ? parsed.ts : -Infinity;
        const previousTimestamp = Number.isFinite(previous?.ts) ? previous.ts : -Infinity;
        if (previous) {
          if (timestamp >= previousTimestamp) entries.set(key, parsed);
        } else {
          if (entries.size >= MAX_ENTRIES) {
            debugLog(`upload-log scan: reached ${MAX_ENTRIES} unique entries cap, stopping scan`);
            reachedCap = true;
            break;
          }
          entries.set(key, parsed);
        }
      }
    } catch (error) {
      if (error?.message === 'Upload-Log überschreitet das Leselimit') {
        debugLog('upload-log scan: reached 256 MB read cap, stopping scan');
        reachedCap = true;
        break;
      }
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  return [...entries.values()];
}

async function _getCachedOwnUploadLog() {
  const generation = _uploadLogEvidenceGeneration;
  if (_uploadLogEvidenceInFlight?.generation === generation) return _uploadLogEvidenceInFlight.promise;
  const pending = (async () => {
    const { selectedFiles, signature } = await _collectOwnUploadLogFileInfos();
    if (
      generation === _uploadLogEvidenceGeneration
      && _uploadLogEvidenceCache
      && _uploadLogEvidenceCache.signature === signature
    ) {
      return _uploadLogEvidenceCache.entries;
    }
    const entries = await _scanOwnUploadLogFiles(selectedFiles);
    if (generation === _uploadLogEvidenceGeneration) {
      _uploadLogEvidenceCache = { entries, signature };
    }
    return entries;
  })();
  const inFlight = { generation, promise: pending };
  _uploadLogEvidenceInFlight = inFlight;
  try {
    return await pending;
  } finally {
    if (_uploadLogEvidenceInFlight === inFlight) _uploadLogEvidenceInFlight = null;
  }
}

async function _getIncrementalMegaHistoryDupMap() {
  if (_megaHistoryDupMap) return _megaHistoryDupMap;
  const generation = _megaHistoryDupGeneration;
  if (_megaHistoryDupInFlight?.generation === generation) return _megaHistoryDupInFlight.promise;
  const pendingEntries = [];
  const pending = (async () => {
    const map = new Map();
    try {
      const history = await configStore.loadHistory();
      for (const batch of Array.isArray(history) ? history : []) {
        for (const file of Array.isArray(batch?.files) ? batch.files : []) {
          const name = String(file?.name || '').trim();
          if (!name) continue;
          for (const res of Array.isArray(file?.results) ? file.results : []) {
            if (res?.status !== 'done' || !res.hoster) continue;
            _addMegaDuplicateEntry(map, name, res.hoster);
          }
        }
      }
    } catch {}
    for (const item of pendingEntries) {
      _addMegaDuplicateEntry(map, item.fileName, item.hoster);
    }
    if (generation === _megaHistoryDupGeneration) {
      _megaHistoryDupMap = map;
    }
    return map;
  })();
  const inFlight = { generation, promise: pending, pendingEntries };
  _megaHistoryDupInFlight = inFlight;
  try {
    return await pending;
  } finally {
    if (_megaHistoryDupInFlight === inFlight) _megaHistoryDupInFlight = null;
  }
}

async function _getCachedMegaDuplicateMap() {
  const now = Date.now();
  if (_megaDuplicateMapCache?.expiresAt > now) return _megaDuplicateMapCache.map;
  const generation = _uploadLogEvidenceGeneration;
  const historyGeneration = _megaHistoryDupGeneration;
  const historyMap = await _getIncrementalMegaHistoryDupMap();
  const dupMap = new Map();
  for (const [name, hosters] of historyMap.entries()) {
    dupMap.set(name, new Set(hosters));
  }
  try {
    const logEntries = await _getCachedOwnUploadLog();
    for (const entry of logEntries) {
      if (!entry || !entry.fileName) continue;
      _addMegaDuplicateEntry(dupMap, entry.fileName, entry.hoster);
    }
  } catch {}
  if (generation === _uploadLogEvidenceGeneration && historyGeneration === _megaHistoryDupGeneration) {
    _megaDuplicateMapCache = { map: dupMap, expiresAt: Date.now() + 30000 };
  }
  return dupMap;
}

ipcMain.handle('read-own-upload-log', async () => _getCachedOwnUploadLog());

ipcMain.handle('import-upload-log', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(getActiveDialogWindow(), {
    title: shellText('Upload-Log importieren', 'Import upload log'),
    filters: [
      { name: shellText('Log-Dateien', 'Log files'), extensions: ['log', 'txt'] },
      { name: shellText('Alle Dateien', 'All files'), extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return { canceled: true };
  const filePath = filePaths[0];
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > 50 * 1024 * 1024) {
    throw new Error('Upload-Log-Datei ist ungültig oder größer als 50 MB');
  }
  const MAX_IMPORT_ENTRIES = 250000;
  const entries = [];
  for await (const parsed of iterateUploadLogEntries(filePath, {
    maxLineLength: 65536,
    maxBytes: 50 * 1024 * 1024
  })) {
    if (parsed.confirmed !== true) continue;
    entries.push({ hoster: parsed.hoster, fileName: parsed.fileName });
    if (entries.length >= MAX_IMPORT_ENTRIES) {
      debugLog(`import-upload-log: reached ${MAX_IMPORT_ENTRIES} entries cap`);
      break;
    }
  }
  return { entries, path: filePath };
});

ipcMain.handle('copy-to-clipboard', async (_event, text) => {
  const safeText = typeof text === 'string' ? text : (text === null || text === undefined ? '' : String(text));
  await clipboard.writeText(safeText);
  return true;
});

ipcMain.handle('app:check-updates', async (_event, options) => {
  try {
    return await checkForUpdate({ forceRefresh: options && options.forceRefresh === true });
  } catch (err) {
    return { available: false, error: err.message };
  }
});

ipcMain.handle('app:install-update', async event => {
  if (closeFlushRequested || quitTeardownStarted) return { started: false, error: 'Die Anwendung wird gerade beendet' };
  if (mcpUpdate.blocksTransfers()) return { started: false, error: 'MCP-Update wird vorbereitet' };
  if (updatePreparationPromise || preparedUpdate || updateQuitPending) {
    return { started: false, error: 'Ein Update wird bereits vorbereitet' };
  }
  let errorProgressEmitted = false;
  updatePreparationPromise = (async () => {
    const cancel = () => abortUpdate();
    event?.mcpContext?.signal?.addEventListener('abort', cancel, { once: true });
    let prepared;
    try {
      prepared = await prepareUpdate((progress) => {
        if (progress?.stage === 'error') errorProgressEmitted = true;
        safeSend('app:update-progress', progress);
      });
    } finally { event?.mcpContext?.signal?.removeEventListener('abort', cancel); }
    try {
      assertMcpRequestLive(event);
      if (closeFlushRequested || quitTeardownStarted) {
        throw new Error('Update abgebrochen');
      }
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed() || !closeHandshakeReady) {
        throw new Error('Die Anwendung ist noch nicht bereit, das Update sicher zu installieren');
      }
    } catch (error) {
      await cleanupPreparedUpdate(prepared);
      throw error;
    }
    preparedUpdate = prepared;
    updateQuitPending = true;
    preparedUpdateLaunchStarted = false;
    setImmediate(() => app.quit());
    return { started: true };
  })();
  try {
    return await updatePreparationPromise;
  } catch (error) {
    const canceled = error && error.message === 'Update abgebrochen';
    if (!canceled) {
      const rejected = rejectPendingUpdate(error);
      if (!rejected && !errorProgressEmitted) {
        safeSend('app:update-progress', { stage: 'error', error: error.message });
      }
    }
    return { started: false, canceled, error: error.message };
  } finally {
    updatePreparationPromise = null;
  }
});

ipcMain.handle('app:abort-update', () => {
  return abortUpdate();
});

ipcMain.handle('app:get-version', () => {
  return app.getVersion();
});

ipcMain.handle('app:restart', () => {
  restartAfterClosePreparation = true;
  app.quit();
});

ipcMain.handle('app:quit', () => {
  app.quit();
});

ipcMain.on('app:startup-phase', (event, phase) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return;
  startupDiagnostics.recordPhase(phase, folderMonitorRendererGeneration);
  if (phase === 'initialization-failed') recordStartupIncident('initialization-failed');
});

ipcMain.on('performance:pong', (event, id) => {
  if (isTrustedOnlineBackupIpcEvent(event) && Number.isSafeInteger(id)) runtimePerformance.rendererReply(id);
});

ipcMain.on('app:close-handshake-ready', (event) => {
  if (isTrustedOnlineBackupIpcEvent(event)) {
    closeHandshakeReady = true;
    startCloudDropBridgeWhenReady();
    void mcpUpdate.recover({ rendererReady: true, connected: mcpService?.connection === 'online' });
    startupDiagnostics.write('application-initialized', { generation: folderMonitorRendererGeneration });
    void checkForUpdate().then(announceAvailableUpdate).catch((error) => {
      logError('update-check failed', error);
    });
  }
});

ipcMain.on('folder-monitor:renderer-ready', (event, generation) => {
  if (isTrustedOnlineBackupIpcEvent(event) && Number.isSafeInteger(generation) && generation === folderMonitorRendererGeneration) {
    folderMonitorRendererReadyGeneration = generation;
    releaseFolderMonitorStartupReconcile();
  }
});

ipcMain.on('app:close-preparation-started', (event, attempt) => {
  if (isTrustedOnlineBackupIpcEvent(event) && isClosePreparationActive(attempt)) {
    armCloseFlushTimer(attempt, CLOSE_RENDERER_FLUSH_TIMEOUT_MS);
  }
});

ipcMain.handle('app:finish-close', async (event, payload = true) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return false;
  const attempt = payload && typeof payload === 'object' && Number.isInteger(payload.attempt) ? payload.attempt : null;
  if (attempt === null) return false;
  const ready = payload && typeof payload === 'object' ? payload.ready !== false : payload !== false;
  if (!ready) {
    if (isClosePreparationActive(attempt)) {
      clearCloseFlushTimer();
      return restoreClosePreparation(attempt);
    }
    return lastRestoredCloseAttempt === attempt;
  }
  if (!isClosePreparationActive(attempt)) return false;
  clearCloseFlushTimer();
  let approved = false;
  try {
    await waitForCloseOperation(_automationCompletionRemovalBatcher.flush(), CLOSE_STORAGE_TIMEOUT_MS);
    await waitForCloseOperation(configStore.flushRotationCursors({ durable: true }), CLOSE_STORAGE_TIMEOUT_MS);
    if (!acquireCloseQuiesce(attempt)) return false;
    await waitForCloseOperation(waitForConfigStoreWrites(), CLOSE_STORAGE_TIMEOUT_MS);
    await waitForCloseOperation(drainRuntimeLogs(), CLOSE_STORAGE_TIMEOUT_MS);
    if (!isClosePreparationActive(attempt)) return false;
    if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'pendingQueue')) {
      await waitForCloseOperation(configStore.savePendingQueue(payload.pendingQueue, { allowDuringQuiesce: true }), CLOSE_STORAGE_TIMEOUT_MS);
      await waitForCloseOperation(reconcileMegaRetryCacheWithPendingQueue(payload.pendingQueue), CLOSE_STORAGE_TIMEOUT_MS);
    }
    if (!isClosePreparationActive(attempt)) return false;
    await waitForCloseOperation(cloudLogSync.close(), CLOSE_STORAGE_TIMEOUT_MS);
    if (!isClosePreparationActive(attempt)) return false;
    if (mcpUpdateHandoff) {
      closeLaunchAttempt = attempt;
      await mcpUpdate.markLaunching();
      await launchVerifiedUpdate(preparedUpdate, path.dirname(process.execPath), {
        onError: error => logError('prepared update launch failed', error)
      });
      preparedUpdateLaunchStarted = true;
      const handoff = mcpUpdateHandoff;
      mcpUpdateHandoff = null;
      handoff?.resolve();
    } else if (preparedUpdate && updateQuitPending && !preparedUpdateLaunchStarted) {
      closeLaunchAttempt = attempt;
      await launchVerifiedUpdate(preparedUpdate, path.dirname(process.execPath), {
        onError: error => logError('prepared update launch failed', error)
      });
      preparedUpdateLaunchStarted = true;
    }
    closeFlushApproved = true;
    approved = true;
    setImmediate(() => {
      app.quit();
    });
    return true;
  } catch {
    if (closeLaunchAttempt === attempt) closeLaunchAttempt = null;
    if (mcpUpdateHandoff) await mcpUpdate.launchFailed().catch(() => {});
    restoreClosePreparation(attempt);
    return false;
  } finally {
    if (!approved) releaseCloseQuiesce(attempt);
  }
});

ipcMain.handle('get-hoster-settings', () => {
  const config = configStore.load();
  return config.hosterSettings || {};
});

ipcMain.handle('save-hoster-settings', async (_event, hosterSettings) => {
  assertConfigWriteAllowed();
  const checked = validateAndNormalizeIncomingHosterSettings(hosterSettings);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  await configStore.save({ hosterSettings: checked.value });
  if (uploadManager) {
    try { uploadManager.updateSettings(checked.value, null); } catch (error) { debugLog(`hoster settings runtime update failed: ${error.message}`); }
  }
  return true;
});

ipcMain.handle('get-global-settings', () => {
  const config = configStore.load();
  return sanitizeGlobalSettingsForRenderer(config.globalSettings || {});
});

ipcMain.handle('get-mega-settings', () => {
  const config = configStore.load();
  return sanitizeMegaSettingsForRenderer(config.globalSettings?.mega);
});

ipcMain.handle('save-mega-settings', async (_event, megaSettings) => {
  assertConfigWriteAllowed();
  const bridgeUrlCheck = validateIncomingCloudDropBridgeBaseUrl(megaSettings);
  if (!bridgeUrlCheck.ok) {
    return { ok: false, error: bridgeUrlCheck.error };
  }
  const proxyCheck = validateIncomingMegaProxyReplacement(megaSettings);
  if (!proxyCheck.ok) {
    return { ok: false, error: proxyCheck.error, code: proxyCheck.code, invalidCount: proxyCheck.invalidCount };
  }
  let prevMega = null;
  await configStore.saveMegaSettings((existingMega) => {
    prevMega = existingMega ? { ...existingMega } : null;
    return prepareIncomingMegaSettings(megaSettings, existingMega);
  });
  const nextGlobal = configStore.load().globalSettings;
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  reconfigureCloudDropBridge();
  if (JSON.stringify(prevMega?.cloudDropBridge?.hosters || []) !== JSON.stringify(nextGlobal?.mega?.cloudDropBridge?.hosters || [])) {
    emitCloudDropBridgeHostersUpdated('local');
  }
  return sanitizeMegaSettingsForRenderer(nextGlobal?.mega);
});

ipcMain.handle('import-mega-proxy-file', async (event) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, canceled: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName: '', error: shellText('Zugriff verweigert', 'Access denied') };
  }
  assertConfigWriteAllowed();
  const { canceled, filePaths } = await dialog.showOpenDialog(getActiveDialogWindow(), {
    title: shellText('Proxy-Liste importieren', 'Import proxy list'),
    filters: [
      { name: shellText('Proxy-Listen', 'Proxy lists'), extensions: ['txt', 'list'] },
      { name: shellText('Alle Dateien', 'All files'), extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (canceled || !filePaths || !filePaths.length) {
    return { ok: false, canceled: true, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName: '' };
  }
  const filePath = filePaths[0];
  const fileName = path.basename(filePath);
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return { ok: false, canceled: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName, error: shellText('Datei konnte nicht gelesen werden.', 'File could not be read.') };
  }
  if (!stat.isFile()) {
    return { ok: false, canceled: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName, error: shellText('Ausgewählter Pfad ist keine Datei.', 'Selected path is not a file.') };
  }
  if (stat.size > MEGA_PROXY_FILE_MAX_BYTES) {
    return { ok: false, canceled: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName, error: shellText('Proxy-Datei ist größer als 5 MB.', 'Proxy file exceeds the 5 MB limit.') };
  }
  let rawText;
  try {
    rawText = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return { ok: false, canceled: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, fileName, error: shellText('Datei konnte nicht gelesen werden.', 'File could not be read.') };
  }
  const summary = summarizeProxyText(rawText);
  const importedCount = summary.validCount > 0 ? summary.validCount : summary.listUrlCount;
  if (importedCount === 0) {
    return {
      ok: false,
      canceled: false,
      importedCount: 0,
      invalidCount: summary.invalidCount,
      protocols: summary.protocols,
      fileName,
      error: shellText('Keine gültigen Proxy-Einträge in der Datei gefunden.', 'No valid proxy entries found in the file.')
    };
  }
  let prevMega = null;
  await configStore.saveMegaSettings((existingMega) => {
    prevMega = existingMega ? { ...existingMega } : null;
    return prepareIncomingMegaSettings({
      customProxiesAction: 'replace',
      customProxiesInput: summary.normalizedText
    }, existingMega);
  });
  const nextGlobal = configStore.load().globalSettings;
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  return {
    ok: true,
    canceled: false,
    importedCount,
    invalidCount: summary.invalidCount,
    protocols: summary.protocols,
    fileName,
    settings: sanitizeMegaSettingsForRenderer(nextGlobal?.mega)
  };
});

ipcMain.handle('import-mdd-proxy-list', async (event, opts = {}) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return { ok: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, error: shellText('Zugriff verweigert', 'Access denied') };
  }
  assertConfigWriteAllowed();
  const filePath = getMddProxyListPath();
  if (!filePath) {
    return { ok: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, error: shellText('MDD-Proxy-Liste nicht gefunden.', 'MDD proxy list not found.') };
  }
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    _cachedMddProxyInfo = { filePath, mtimeMs: 0, size: 0, checkedAt: Date.now(), detected: false, count: 0 };
    return { ok: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, error: shellText('MDD-Proxy-Liste nicht gefunden.', 'MDD proxy list not found.') };
  }
  if (!stat.isFile() || stat.size > MEGA_PROXY_FILE_MAX_BYTES) {
    return { ok: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, error: shellText('MDD-Proxy-Liste ist ungültig oder zu groß.', 'MDD proxy list is invalid or too large.') };
  }
  let rawText;
  try {
    rawText = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return { ok: false, importedCount: 0, invalidCount: 0, protocols: { http: 0, https: 0, socks5: 0 }, error: shellText('MDD-Proxy-Liste konnte nicht gelesen werden.', 'MDD proxy list could not be read.') };
  }
  const summary = summarizeProxyText(rawText);
  const importedCount = summary.validCount > 0 ? summary.validCount : summary.listUrlCount;
  _cachedMddProxyInfo = {
    filePath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    checkedAt: Date.now(),
    detected: importedCount > 0,
    count: importedCount
  };
  if (importedCount === 0) {
    return {
      ok: false,
      importedCount: 0,
      invalidCount: summary.invalidCount,
      protocols: summary.protocols,
      error: shellText('Keine gültigen Proxys in der MDD-Liste gefunden.', 'No valid proxies found in the MDD list.')
    };
  }
  const reqOpts = opts && typeof opts === 'object' ? opts : {};
  const incoming = {
    customProxiesAction: 'replace',
    customProxiesInput: summary.normalizedText
  };
  if (typeof reqOpts.downloadMode === 'string' && MEGA_DOWNLOAD_MODES.has(reqOpts.downloadMode.trim().toLowerCase())) {
    incoming.downloadMode = reqOpts.downloadMode.trim().toLowerCase();
  }
  let prevMega = null;
  await configStore.saveMegaSettings((existingMega) => {
    prevMega = existingMega ? { ...existingMega } : null;
    return prepareIncomingMegaSettings(incoming, existingMega);
  });
  const nextGlobal = configStore.load().globalSettings;
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  return {
    ok: true,
    importedCount,
    invalidCount: summary.invalidCount,
    protocols: summary.protocols,
    fileName: path.basename(filePath),
    settings: sanitizeMegaSettingsForRenderer(nextGlobal?.mega)
  };
});

ipcMain.handle('cancel-mega-proxy-test', (event) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) return { ok: false, canceled: false };
  if (!_activeMegaProxyTestController) return { ok: true, canceled: false };
  try { _activeMegaProxyTestController.abort(); } catch {}
  return { ok: true, canceled: true };
});

ipcMain.handle('test-mega-proxies', async (event, opts = {}) => {
  if (!isTrustedOnlineBackupIpcEvent(event)) {
    return {
      ok: false,
      aborted: false,
      durationMs: 0,
      totalConfigured: 0,
      privateCount: 0,
      publicCount: 0,
      tested: 0,
      active: 0,
      avgMbps: 0,
      estimatedBundledMbps: 0,
      topLaneCount: 0,
      effectiveSlots: 32,
      banned509: 0,
      authFailed: 0,
      failedOther: 0,
      authErrorDetected: false,
      publicIp: null,
      sampleErrors: [],
      error: shellText('Zugriff verweigert', 'Access denied')
    };
  }
  if (_activeMegaProxyTestController) {
    try { _activeMegaProxyTestController.abort(); } catch {}
  }
  const controller = new AbortController();
  _activeMegaProxyTestController = controller;
  const startedAt = Date.now();
  const reqOpts = opts && typeof opts === 'object' ? opts : {};
  const existingMega = configStore.load().globalSettings?.mega;
  const effectiveMega = prepareIncomingMegaSettings(reqOpts, existingMega, { allowInvalidProxyReplacement: true }) || {};
  const effectiveSlots = clampMegaInt(effectiveMega.proxyMaxParallelSlots, 32, 4, 64);
  const sampleSize = clampMegaInt(reqOpts.sampleSize ?? reqOpts.maxProbeCount, 40, 4, 100);
  const publicIpPromise = resolveServerPublicIp(controller.signal).catch(() => null);
  let manager = null;

  try {
    manager = new MegaSmartProxyManager({
      customProxies: effectiveMega.customProxiesEnc || '',
      customProxyUrl: effectiveMega.customProxyUrlEnc || '',
      proxyUrlRefreshMinutes: effectiveMega.proxyUrlRefreshMinutes,
      usePublicProxyFallback: effectiveMega.usePublicProxyFallback,
      rawProxyConfig: effectiveMega.smartProxyConfig || ''
    });
    const rawResult = await manager.testProxies({
      sampleSize,
      maxParallelSlots: effectiveSlots,
      signal: controller.signal
    });
    const aborted = Boolean(controller.signal.aborted || rawResult?.aborted);
    const totalConfigured = Number(rawResult?.totalConfigured ?? 0) || 0;
    const privateCount = Number(rawResult?.privateCount ?? 0) || 0;
    const publicCount = Number(rawResult?.publicCount ?? 0) || 0;
    const tested = Number(rawResult?.tested ?? 0) || 0;
    const active = Number(rawResult?.active ?? 0) || 0;
    const rawAvg = Number(rawResult?.avgMbps ?? rawResult?.avgSpeedMbps ?? 0);
    const avgMbps = Number.isFinite(rawAvg) && rawAvg > 0 ? Math.round(rawAvg * 10) / 10 : 0;
    const rawBundled = Number(rawResult?.estimatedBundledMbps);
    const estimatedBundledMbps = Number.isFinite(rawBundled) && rawBundled >= 0
      ? Math.round(rawBundled * 10) / 10
      : Math.round(avgMbps * Math.min(effectiveSlots, active) * 10) / 10;
    const topLaneCount = Number(rawResult?.topLaneCount ?? 0) || 0;
    const banned509 = Number(rawResult?.banned509 ?? rawResult?.blocked509 ?? 0) || 0;
    const authFailed = Number(rawResult?.authFailed ?? 0) || 0;
    const failedOther = Number(rawResult?.failedOther ?? 0) || 0;
    const authErrorDetected = Boolean(
      rawResult?.authErrorDetected || rawResult?.needsWhitelist || rawResult?.whitelistWarning || authFailed > 0
    );
    const sampleErrors = Array.isArray(rawResult?.sampleErrors)
      ? rawResult.sampleErrors.slice(0, 5).map(item => redactUploadManagerLogMessage(String(item || ''), effectiveMega.customProxyUrlEnc))
      : [];
    let publicIp = null;
    if (!aborted) {
      if (authErrorDetected) {
        publicIp = await publicIpPromise;
      } else {
        let fastTimer = null;
        try {
          publicIp = await Promise.race([
            publicIpPromise,
            new Promise((resolve) => {
              fastTimer = setTimeout(() => resolve(_cachedPublicIp.ip || null), 350);
            })
          ]);
        } finally {
          if (fastTimer) clearTimeout(fastTimer);
        }
      }
    }
    return {
      ok: !aborted,
      aborted,
      durationMs: Date.now() - startedAt,
      totalConfigured,
      privateCount,
      publicCount,
      tested,
      active,
      avgMbps,
      estimatedBundledMbps,
      topLaneCount,
      effectiveSlots,
      banned509,
      authFailed,
      failedOther,
      authErrorDetected,
      publicIp: publicIp || null,
      sampleErrors,
      error: rawResult?.error ? redactUploadManagerLogMessage(rawResult.error, effectiveMega.customProxyUrlEnc) : null
    };
  } catch (err) {
    const aborted = Boolean(controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
    return {
      ok: false,
      aborted,
      durationMs: Date.now() - startedAt,
      totalConfigured: 0,
      privateCount: 0,
      publicCount: 0,
      tested: 0,
      active: 0,
      avgMbps: 0,
      estimatedBundledMbps: 0,
      topLaneCount: 0,
      effectiveSlots,
      banned509: 0,
      authFailed: 0,
      failedOther: 0,
      authErrorDetected: false,
      publicIp: _cachedPublicIp.ip || null,
      sampleErrors: [],
      error: aborted ? null : redactUploadManagerLogMessage(err?.message || String(err || 'Proxy-Test fehlgeschlagen'), effectiveMega.customProxyUrlEnc)
    };
  } finally {
    if (manager) {
      try {
        if (typeof manager.destroy === 'function') await manager.destroy();
        else if (typeof manager.close === 'function') await manager.close();
      } catch {}
    }
    if (_activeMegaProxyTestController === controller) {
      _activeMegaProxyTestController = null;
    }
  }
});

ipcMain.handle('mega-select-link-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(getActiveDialogWindow(), {
    title: shellText('Mega-Link-Datei auswählen', 'Select Mega link file'),
    filters: [
      { name: shellText('Textdateien', 'Text files'), extensions: ['txt', 'list'] },
      { name: shellText('Alle Dateien', 'All files'), extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (canceled || !filePaths || !filePaths.length) return { canceled: true };
  const filePath = filePaths[0];
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > 10 * 1024 * 1024) {
    throw new Error('Link-Datei ist ungültig oder größer als 10 MB');
  }
  const content = await fs.promises.readFile(filePath, 'utf-8');
  return { canceled: false, content, fileName: path.basename(filePath) };
});

async function resolveMegaLinksForImport(rawText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const bestEffort = opts.bestEffort === true;
  const allowCloudDrop = opts.allowCloudDrop === true;
  const skipDuplicateScan = opts.skipDuplicateScan === true;
  const signal = opts.signal;
  const concurrency = Number.isFinite(Number(opts.concurrency)) ? Number(opts.concurrency) : 6;
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 15000;
  const parsed = parseMegaUrls(String(rawText || ''));
  if (parsed.length === 0) {
    return { ok: true, files: [], errors: [], linkCount: 0 };
  }
  debugLog(`mega-resolve-links: resolving ${parsed.length} link(s): ${parsed.slice(0, 5).map(p => redactMegaUrl(p.redactedUrl || p.rawUrl)).join(', ')}`);
  const metaResult = await resolveMegaMetadata(parsed, { bestEffort, concurrency, timeoutMs, signal });
  if (signal?.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const resolved = Array.isArray(metaResult)
    ? metaResult
    : (Array.isArray(metaResult?.files) ? metaResult.files : []);
  const errors = Array.isArray(metaResult?.errors)
    ? metaResult.errors.map(err => ({
        rawUrl: redactBridgeMessage(err?.rawUrl || err?.entry?.redactedUrl || err?.entry?.rawUrl || ''),
        error: redactBridgeMessage(err?.error || err?.message || 'Unbekannter Fehler')
      }))
    : [];
  const dupMap = skipDuplicateScan ? null : await _getCachedMegaDuplicateMap();

  const files = resolved.map(item => {
    const lowerName = String(item.fileName || '').trim().toLowerCase();
    const rawDuplicates = dupMap && dupMap.has(lowerName) ? [...dupMap.get(lowerName)] : [];
    const duplicateHosters = allowCloudDrop
      ? rawDuplicates
      : rawDuplicates.filter(h => h !== 'clouddrop.cc');
    const redacted = redactMegaUrl(item.redactedUrl || item.rawUrl || '');
    return {
      nodeId: item.nodeId,
      folderId: item.folderId || null,
      folderPath: item.folderPath || '',
      fileName: item.fileName,
      fileSize: Number(item.fileSize) || 0,
      ts: item.ts || null,
      sourceKind: item.sourceKind,
      canonicalFileKey: item.canonicalFileKey,
      redactedUrl: redacted,
      isVideo: item.isVideo === true,
      isSample: item.isSample === true,
      isDuplicate: duplicateHosters.length > 0,
      duplicateHosters,
      megaMeta: {
        nodeId: item.nodeId,
        folderId: item.folderId || null,
        fileName: item.fileName,
        fileSize: Number(item.fileSize) || 0,
        sourceKind: item.sourceKind,
        canonicalFileKey: item.canonicalFileKey,
        rawUrl: item.rawUrl,
        redactedUrl: redacted,
        fileKeyHex: item.fileKeyHex,
        nonceHex: item.nonceHex
      }
    };
  });
  return { ok: true, files, errors, linkCount: parsed.length };
}

ipcMain.handle('mega-resolve-links', async (_event, payload) => {
  if (_activeMegaResolveLinksController) {
    try { _activeMegaResolveLinksController.abort(); } catch {}
  }
  const controller = new AbortController();
  _activeMegaResolveLinksController = controller;
  const rawText = typeof payload === 'string' ? payload : String(payload?.rawText || '');
  try {
    return await resolveMegaLinksForImport(rawText, { bestEffort: true, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
      return { ok: false, aborted: true, files: [], errors: [], linkCount: 0 };
    }
    throw err;
  } finally {
    if (_activeMegaResolveLinksController === controller) {
      _activeMegaResolveLinksController = null;
    }
  }
});

ipcMain.handle('mega-cancel-resolve-links', () => {
  if (!_activeMegaResolveLinksController) return { ok: true, canceled: false };
  try { _activeMegaResolveLinksController.abort(); } catch {}
  return { ok: true, canceled: true };
});

let _megaRetryReconcileChain = Promise.resolve();

function reconcileMegaRetryCacheWithPendingQueue(pendingQueue) {
  const step = _megaRetryReconcileChain.catch(() => {}).then(async () => {
    try {
      const megaCfg = configStore.getGlobalSetting('mega');
      const stageTempRoot = MegaStageCoordinator.resolveStageTempRoot(megaCfg?.stageDir || megaCfg?.tempDir || '').stageRoot;
      const { keys } = MegaStageCoordinator.extractOpenMegaQueueKeys(pendingQueue);
      const res = await MegaStageCoordinator.reconcileRetryCache(stageTempRoot, keys);
      if (res && res.removedCount > 0) {
        debugLog(
          `mega-stage retry-cache reconcile: removed=${res.removedCount} remaining=${res.remainingCount} freedMB=${(res.freedBytes / 1048576).toFixed(1)}`
        );
      }
    } catch (error) {
      debugLog(`mega-stage retry-cache reconcile failed: ${error.message}`);
    }
  });
  _megaRetryReconcileChain = step;
  return step;
}

ipcMain.handle('save-pending-queue', async (_event, pendingQueue) => {
  await configStore.savePendingQueue(pendingQueue, {
    onCommitted: snapshot => { void reconcileMegaRetryCacheWithPendingQueue(snapshot); }
  });
  return true;
});

ipcMain.handle('complete-queue-persist', async (_event, payload) => {
  const complete = payload && pendingQueuePersists.get(payload.requestId);
  if (!complete) return false;
  complete(payload.ok === true);
  return true;
});

ipcMain.handle('complete-upload-finalization', async (_event, payload) => {
  const finalizationId = payload && payload.finalizationId;
  const pending = finalizationId && pendingUploadFinalizations.get(finalizationId);
  if (!pending) return false;
  try {
    await configStore.savePendingQueue(payload.pendingQueue ?? null);
    void reconcileMegaRetryCacheWithPendingQueue(payload.pendingQueue ?? null);
    pending.resolve(true);
    return true;
  } catch (error) {
    debugLog(`upload finalization queue save failed: ${error.message}`);
    pending.resolve(false);
    return false;
  }
});

async function validateUploadLogPath(filePath) {
  const value = String(filePath || '').trim();
  if (!value) return { ok: true };
  let candidate = path.resolve(value);
  let isTarget = true;
  for (;;) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (isTarget ? !stat.isFile() : !stat.isDirectory()) {
        return {
          ok: false,
          error: shellText('Upload-Log-Pfad ungültig: Datei und Ordner verwechselt.', 'Invalid upload log path: file and directory do not match.')
        };
      }
      try {
        await fs.promises.access(candidate, fs.constants.W_OK);
        if (isTarget) {
          const handle = await fs.promises.open(candidate, 'a');
          try { await handle.close(); } catch {}
        } else if (process.platform === 'win32') {
          const probe = path.join(candidate, `.mhu-log-probe-${process.pid}-${Date.now()}`);
          const handle = await fs.promises.open(probe, 'wx');
          try { await handle.close(); } catch {}
          try { await fs.promises.unlink(probe); } catch {}
        }
      } catch {
        return {
          ok: false,
          error: shellText('Upload-Log-Pfad ist nicht beschreibbar.', 'Upload log path is not writable.')
        };
      }
      return { ok: true };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return {
          ok: false,
          error: (error && error.message) || shellText('Upload-Log-Pfad ungültig.', 'Invalid upload log path.')
        };
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return { ok: true };
    candidate = parent;
    isTarget = false;
  }
}

function arePlainConfigValuesEqual(left, right) {
  if (left === right || (Number.isNaN(left) && Number.isNaN(right))) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!arePlainConfigValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!arePlainConfigValuesEqual(left[key], right[key])) return false;
  }
  return true;
}

ipcMain.handle('save-global-settings', async (_event, globalSettings) => {
  assertConfigWriteAllowed();
  if (globalSettings !== undefined && !isPlainObject(globalSettings)) {
    return { ok: false, error: 'Ungültige globale Einstellungen' };
  }
  const incomingSnapshot = isPlainObject(globalSettings) ? globalSettings : {};
  if (Object.prototype.hasOwnProperty.call(incomingSnapshot, 'folderMonitor') && incomingSnapshot.folderMonitor !== undefined && !isPlainObject(incomingSnapshot.folderMonitor)) {
    return { ok: false, error: 'Ungültige Ordnerüberwachungs-Einstellungen' };
  }
  const webhookCheck = validateIncomingWebhookUrl(incomingSnapshot);
  if (!webhookCheck.ok) {
    return { ok: false, error: webhookCheck.error };
  }
  const bridgeUrlCheck = validateIncomingCloudDropBridgeBaseUrl(incomingSnapshot.mega);
  if (!bridgeUrlCheck.ok) {
    return { ok: false, error: bridgeUrlCheck.error };
  }
  const proxyCheck = validateIncomingMegaProxyReplacement(incomingSnapshot.mega);
  if (!proxyCheck.ok) {
    return { ok: false, error: proxyCheck.error, code: proxyCheck.code, invalidCount: proxyCheck.invalidCount };
  }
  const initialLogPath = String(configStore.getGlobalSetting('logFilePath') || '').trim();
  if (Object.prototype.hasOwnProperty.call(incomingSnapshot, 'logFilePath') && String(incomingSnapshot.logFilePath || '').trim() !== initialLogPath) {
    const logPathCheck = await validateUploadLogPath(incomingSnapshot.logFilePath);
    if (!logPathCheck.ok) {
      return { ok: false, error: logPathCheck.error };
    }
  }
  let prevMega = null;
  let changed = false;
  await configStore.updateGlobalSettings((currentGlobalSettings) => {
    prevMega = currentGlobalSettings.mega ? { ...currentGlobalSettings.mega } : null;
    const currentFolderMonitor = currentGlobalSettings.folderMonitor || {};
    const incomingFolderMonitor = incomingSnapshot.folderMonitor || {};
    const preparedMega = prepareIncomingMegaSettings(incomingSnapshot.mega, currentGlobalSettings.mega);
    const nextMega = configStore._normalizeMegaSettings(preparedMega, currentGlobalSettings.mega);
    const candidateGlobal = {
      ...currentGlobalSettings,
      ...incomingSnapshot,
      speedUnits: 'decimal',
      pendingQueue: currentGlobalSettings.pendingQueue ?? null,
      uploadRecovery: currentGlobalSettings.uploadRecovery ?? null,
      lastBrowseDirectory: currentGlobalSettings.lastBrowseDirectory || '',
      cloudLogSync: currentGlobalSettings.cloudLogSync || {},
      historyRetention: currentGlobalSettings.historyRetention || 'all',
      mega: nextMega,
      folderMonitor: {
        ...currentFolderMonitor,
        ...incomingFolderMonitor,
        paused: currentFolderMonitor.paused === true,
        pausedAt: currentFolderMonitor.pausedAt ?? null
      }
    };
    const normalizedCurrent = configStore._normalizeConfigWithMeta({
      globalSettings: { ...currentGlobalSettings, pendingQueue: null }
    }).config.globalSettings;
    const normalizedCandidate = configStore._normalizeConfigWithMeta({
      globalSettings: { ...candidateGlobal, pendingQueue: null }
    }).config.globalSettings;
    if (arePlainConfigValuesEqual(normalizedCurrent, normalizedCandidate)) {
      changed = false;
      return null;
    }
    changed = true;
    return candidateGlobal;
  }, { skipPendingQueue: true });
  if (!changed) {
    return true;
  }
  const nextGlobal = configStore.getGlobalSettingsSnapshot();
  _invalidateLogSettings(nextGlobal);
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  reconfigureCloudDropBridge();
  if (JSON.stringify(prevMega?.cloudDropBridge?.hosters || []) !== JSON.stringify(nextGlobal?.mega?.cloudDropBridge?.hosters || [])) {
    emitCloudDropBridgeHostersUpdated('local');
  }
  refreshTrayLanguage();
  return true;
});

function _sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function _sweepOrphanConfigTmps() {
  try {
    const dir = path.dirname(configStore.filePath);
    const files = fs.readdirSync(dir);
    const isAlive = (pid) => {
      try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
    };
    const orphans = new Set(selectOrphanTmps(files, {
      baseName: path.basename(configStore.filePath),
      currentPid: process.pid,
      isAlive
    }));
    const fixedTmpNames = new Set([
      'electron-config.json.tmp',
      'electron-config.json.bak.tmp',
      'electron-history.json.tmp',
      'automation-completions.json.tmp',
      'automation-dismissals.json.tmp',
      'pending-queue.json.tmp'
    ]);
    for (const file of files) {
      if (fixedTmpNames.has(file)) {
        try {
          const stat = fs.statSync(path.join(dir, file));
          if (stat.isFile() && stat.mtimeMs < PROCESS_START_MS) {
            orphans.add(file);
          }
        } catch {}
        continue;
      }
      const statsMatch = file.match(/^upload-statistics\.json\.(\d+)\.\d+\.\d+\.tmp$/);
      if (statsMatch) {
        const pid = Number(statsMatch[1]);
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !isAlive(pid)) {
          orphans.add(file);
        }
      }
    }
    for (const file of orphans) {
      try { fs.unlinkSync(path.join(dir, file)); } catch {}
    }
  } catch {}
}

const automationLifecycleQueue = [];
let automationPauseIntent = null;

function isAutomationPaused() {
  return automationPauseIntent !== null || configStore.getGlobalSetting('folderMonitor')?.paused === true;
}

let automationLifecycleRunning = false;
let automationLifecycleGeneration = 0;
let automationStatusSuppressionDepth = 0;

function drainAutomationLifecycleQueue() {
  if (automationLifecycleRunning) return;
  const next = automationLifecycleQueue.shift();
  if (!next) return;
  automationLifecycleRunning = true;
  let result;
  try {
    result = next.operation(next.generation);
  } catch (error) {
    result = Promise.reject(error);
  }
  Promise.resolve(result).then(next.resolve, next.reject).finally(() => {
    automationLifecycleRunning = false;
    drainAutomationLifecycleQueue();
  });
}

function enqueueAutomationLifecycle(operation) {
  const generation = ++automationLifecycleGeneration;
  return new Promise((resolve, reject) => {
    automationLifecycleQueue.push({ generation, operation, resolve, reject });
    drainAutomationLifecycleQueue();
  });
}

async function withAutomationStatusSuppressed(operation) {
  automationStatusSuppressionDepth++;
  try {
    return await operation();
  } finally {
    automationStatusSuppressionDepth--;
  }
}

function automationStatusSnapshot() {
  const settings = configStore.getGlobalSetting('folderMonitor') || {};
  const normalized = normalizeAutomationSettings(settings);
  return Object.freeze({
    ...folderMonitor.status(),
    enabled: settings.enabled === true,
    configured: String(settings.folderPath || '').trim().length > 0,
    paused: isAutomationPaused(),
    pausedAt: automationPauseIntent?.pausedAt ?? settings.pausedAt ?? null,
    queueLimitJobs: normalized.queueLimitJobs,
    reconcileIntervalMinutes: normalized.reconcileIntervalMinutes
  });
}

function publishAutomationStatus(extra = null, generation = null) {
  const snapshot = Object.freeze({ ...automationStatusSnapshot(), ...(extra || {}) });
  const currentGeneration = generation === null || generation === automationLifecycleGeneration;
  if (automationStatusSuppressionDepth === 0 && currentGeneration) safeSend('automation:status', snapshot);
  return snapshot;
}

const SELF_HEAL_DEBOUNCE_MS = 1500;
const SELF_HEAL_MIN_INTERVAL_MS = 30000;
const _pendingSelfHealCandidates = new Map();
let _selfHealTimer = null;
let _selfHealRunning = false;
let _lastSelfHealAt = 0;

function canonicalLocalPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  if (process.platform === 'win32') return normalizeCleanupFile(filePath, 'win32');
  return path.resolve(filePath);
}

function trackActiveLocalUploadTasks(manager, tasks) {
  if (!manager || !Array.isArray(tasks)) return [];
  if (!manager._activeLocalJobIdsByPath) manager._activeLocalJobIdsByPath = new Map();
  const added = [];
  for (const task of tasks) {
    if (!task || !task.jobId || typeof task.file !== 'string' || !task.file || task.file.startsWith('mega://')) continue;
    const key = canonicalLocalPath(task.file);
    if (!key) continue;
    let ids = manager._activeLocalJobIdsByPath.get(key);
    if (!ids) {
      ids = new Set();
      manager._activeLocalJobIdsByPath.set(key, ids);
    }
    if (!ids.has(task.jobId)) {
      ids.add(task.jobId);
      added.push([key, task.jobId]);
    }
  }
  return added;
}

function untrackActiveLocalUploadJob(manager, filePath, jobId) {
  if (!manager || !manager._activeLocalJobIdsByPath || !jobId) return;
  const key = canonicalLocalPath(filePath);
  if (key) {
    const ids = manager._activeLocalJobIdsByPath.get(key);
    if (ids) {
      ids.delete(jobId);
      if (ids.size === 0) manager._activeLocalJobIdsByPath.delete(key);
    }
    return;
  }
  for (const [entryKey, ids] of manager._activeLocalJobIdsByPath.entries()) {
    ids.delete(jobId);
    if (ids.size === 0) manager._activeLocalJobIdsByPath.delete(entryKey);
  }
}

function hasActiveLocalUploadPath(filePath) {
  if (uploadManager?.sourceFileCleanup?.hasActivePath?.(filePath)) return true;
  const map = uploadManager?._activeLocalJobIdsByPath;
  if (!map || map.size === 0) return false;
  const key = canonicalLocalPath(filePath);
  return Boolean(key && map.get(key)?.size > 0);
}

function clearPendingSelfHealTimer() {
  if (_selfHealTimer) {
    clearTimeout(_selfHealTimer);
    _selfHealTimer = null;
  }
  _pendingSelfHealCandidates.clear();
}

function scheduleCompletedOrphanSelfHeal(files) {
  if (!completedSourceSelfHealer || !Array.isArray(files) || files.length === 0) return;
  if (closeFlushRequested || quitTeardownStarted || isAutomationPaused()) return;
  if (configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') !== true) return;
  let queued = 0;
  for (const item of files) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path) continue;
    if (item.filterMatched === false) continue;
    const key = canonicalLocalPath(item.path);
    if (!key) continue;
    _pendingSelfHealCandidates.set(key, item);
    queued += 1;
  }
  if (queued === 0 || _selfHealTimer || _selfHealRunning) return;
  const elapsed = Date.now() - _lastSelfHealAt;
  const waitMs = Math.max(SELF_HEAL_DEBOUNCE_MS, elapsed < SELF_HEAL_MIN_INTERVAL_MS ? SELF_HEAL_MIN_INTERVAL_MS - elapsed : 0);
  _selfHealTimer = setTimeout(() => {
    _selfHealTimer = null;
    void runCompletedOrphanSelfHeal();
  }, waitMs);
  _selfHealTimer.unref?.();
}

async function runCompletedOrphanSelfHeal() {
  if (_selfHealRunning || !completedSourceSelfHealer || _pendingSelfHealCandidates.size === 0) return;
  if (closeFlushRequested || quitTeardownStarted || isAutomationPaused()) {
    _pendingSelfHealCandidates.clear();
    return;
  }
  if (!settingsImportGate.canStartUpload() || (mcpUpdate.blocksTransfers() && !mcpUpdateResuming)) return;
  if (configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') !== true) {
    _pendingSelfHealCandidates.clear();
    return;
  }
  const folderSettings = configStore.getGlobalSetting('folderMonitor') || {};
  const requiredHosters = [...new Set(
    (Array.isArray(folderSettings.hosters) ? folderSettings.hosters : [])
      .map(value => String(value || '').trim().toLowerCase())
      .filter(Boolean)
  )];
  if (folderSettings.enabled !== true || !folderSettings.folderPath || requiredHosters.length === 0) {
    _pendingSelfHealCandidates.clear();
    return;
  }
  const candidates = [..._pendingSelfHealCandidates.values()];
  _pendingSelfHealCandidates.clear();
  _selfHealRunning = true;
  _lastSelfHealAt = Date.now();
  try {
    const completionRows = await configStore.loadAutomationCompletions({ clone: false });
    const completedHostersByPath = new Map();
    for (const row of Array.isArray(completionRows) ? completionRows : []) {
      if (!row || typeof row.path !== 'string' || typeof row.hoster !== 'string') continue;
      const key = canonicalLocalPath(row.path);
      const hoster = row.hoster.trim().toLowerCase();
      if (!key || !hoster) continue;
      let hosters = completedHostersByPath.get(key);
      if (!hosters) {
        hosters = new Set();
        completedHostersByPath.set(key, hosters);
      }
      hosters.add(hoster);
    }
    const eligibleCandidates = candidates.filter(candidate => {
      const key = canonicalLocalPath(candidate.path);
      if (!key || hasActiveLocalUploadPath(candidate.path)) return false;
      const completed = completedHostersByPath.get(key);
      return Boolean(completed && requiredHosters.every(hoster => completed.has(hoster)));
    });
    if (eligibleCandidates.length === 0) return;
    const queuePersisted = await requestQueuePersist();
    if (!queuePersisted) return;
    if (closeFlushRequested || quitTeardownStarted || isAutomationPaused()) return;
    if (configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') !== true) return;
    const pendingQueue = configStore.getGlobalSetting('pendingQueue');
    const dismissals = await configStore.loadAutomationDismissals();
    const result = await completedSourceSelfHealer.healCandidates({
      candidates: eligibleCandidates,
      folderPath: folderSettings.folderPath,
      recursive: folderSettings.recursive === true,
      requiredHosters,
      completionRows,
      dismissals,
      openQueueJobs: Array.isArray(pendingQueue?.queueJobs) ? pendingQueue.queueJobs : [],
      selectedFilePaths: Array.isArray(pendingQueue?.selectedFiles)
        ? pendingQueue.selectedFiles.map(file => file?.path).filter(Boolean)
        : [],
      hasActivePath: hasActiveLocalUploadPath,
      queueSnapshotFresh: true
    });
    if (result.deleted.length > 0) {
      debugLog(`source-cleanup self-heal: deleted=${result.deleted.length} skipped=${result.skipped.length}`);
    }
  } catch (error) {
    debugLog(`source-cleanup self-heal failed: ${error && error.message ? error.message : error}`);
  } finally {
    _selfHealRunning = false;
  }
}

function bindFolderMonitorEvents(settings) {
  folderMonitor.removeAllListeners();
  folderMonitor.on('new-files', (files) => {
    debugLog(`folder-monitor: ${files.length} new file(s)`);
    safeSend('folder-monitor:new-files', files);
    if (Array.isArray(files) && files.length > 0 && typeof files[0] === 'object' && files[0] !== null) {
      scheduleCompletedOrphanSelfHeal(files);
    }
  });
  folderMonitor.on('error', (err) => {
    debugLog(`folder-monitor error: ${err.message}`);
  });
  folderMonitor.on('status', () => publishAutomationStatus());
  folderMonitor.on('initial-scan-complete', async () => {
    try {
      await configStore.updateGlobalSettings((gs) => {
        const current = gs.folderMonitor;
        if (!current?.includeExisting || path.resolve(current.folderPath || '') !== path.resolve(settings.folderPath || '')) return null;
        return {
          ...gs,
          folderMonitor: { ...current, includeExisting: false }
        };
      });
    } catch (error) {
      debugLog(`folder-monitor initial scan state failed: ${error.message}`);
    }
  });
}

function invalidateFolderMonitorLifecycle() {
  folderMonitorLifecycleGeneration++;
  folderMonitorStartupReconcile = null;
  return folderMonitorLifecycleGeneration;
}

function stopFolderMonitor() {
  clearPendingSelfHealTimer();
  invalidateFolderMonitorLifecycle();
  return folderMonitor.stop();
}

function releaseFolderMonitorStartupReconcile() {
  const pending = folderMonitorStartupReconcile;
  if (!pending || pending.monitorGeneration !== folderMonitorLifecycleGeneration) return false;
  if (folderMonitorRendererReadyGeneration !== folderMonitorRendererGeneration) return false;
  if (quitTeardownStarted || !folderMonitor.running) {
    folderMonitorStartupReconcile = null;
    return false;
  }
  folderMonitorStartupReconcile = null;
  try {
    void folderMonitor.scan({ emitFiles: true, trigger: 'startup' }).catch(error => {
      debugLog(`folder-monitor startup scan failed: ${error.message}`);
    });
  } catch (error) {
    debugLog(`folder-monitor startup scan failed: ${error.message}`);
  }
  return true;
}

function deferFolderMonitorStartupReconcile(monitorGeneration) {
  if (monitorGeneration !== folderMonitorLifecycleGeneration || folderMonitorStartupReconcile) return false;
  folderMonitorStartupReconcile = Object.freeze({ monitorGeneration });
  releaseFolderMonitorStartupReconcile();
  return true;
}

async function startFolderMonitor(settings, options = {}) {
  try {
    const monitorGeneration = invalidateFolderMonitorLifecycle();
    const persisted = configStore.getGlobalSetting('folderMonitor') || {};
    const normalized = normalizeAutomationSettings(settings);
    const effectiveSettings = {
      ...settings,
      queueLimitJobs: normalized.queueLimitJobs,
      reconcileIntervalMinutes: normalized.reconcileIntervalMinutes,
      paused: isAutomationPaused(),
      pausedAt: isAutomationPaused() ? (automationPauseIntent?.pausedAt ?? persisted.pausedAt ?? null) : null
    };
    bindFolderMonitorEvents(effectiveSettings);
    if (isAutomationPaused()) {
      folderMonitor.configure(effectiveSettings);
      debugLog(`folder-monitor configured while paused: ${effectiveSettings.folderPath}`);
      return { includesExisting: false, paused: true };
    }
    const result = folderMonitor.start(effectiveSettings);
    if (options.deferStartupReconcile === true) deferFolderMonitorStartupReconcile(monitorGeneration);
    else await folderMonitor.scan({ emitFiles: true, trigger: 'startup' });
    debugLog(`folder-monitor started: ${settings.folderPath}`);
    return result;
  } catch (err) {
    debugLog(`folder-monitor start failed: ${err.message}`);
    throw err;
  }
}

async function resumeFolderMonitor(settings) {
  invalidateFolderMonitorLifecycle();
  bindFolderMonitorEvents(settings);
  const result = await folderMonitor.resume(settings, { reconcile: false });
  debugLog(`folder-monitor resumed: ${settings.folderPath}`);
  return result;
}

ipcMain.handle('folder-monitor:start', async (_event, settings) => {
  assertConfigWriteAllowed();
  if (closeFlushRequested || quitTeardownStarted) return { error: 'Die Anwendung wird gerade beendet' };
  if (!isPlainObject(settings)) return { error: 'Ungültige Ordnerüberwachungs-Einstellungen' };
  const result = await startFolderMonitor(settings);
  if (result?.paused === true) return { error: 'Automatik ist pausiert' };
  return { ok: true, includesExisting: result?.includesExisting === true };
});

ipcMain.handle('folder-monitor:stop', () => {
  stopFolderMonitor();
  debugLog('folder-monitor stopped');
  return { ok: true };
});

ipcMain.handle('folder-monitor:status', () => {
  return folderMonitor.status();
});

ipcMain.handle('automation:get-status', () => {
  return automationStatusSnapshot();
});

ipcMain.handle('automation:get-completions', () => {
  return configStore.loadAutomationCompletions({ clone: false });
});

ipcMain.handle('automation:record-completions', async (_event, entries) => {
  const source = Array.isArray(entries) ? entries.slice(0, 10000) : [];
  const normalized = source.map(normalizeAutomationCompletion);
  if (source.length === 0 || normalized.some(entry => !entry)) throw new Error('Automatik-Abschlussnachweise sind ungültig');
  await configStore.saveAutomationCompletions(normalized);
  return true;
});

ipcMain.handle('automation:get-dismissals', () => {
  return configStore.loadAutomationDismissals();
});

ipcMain.handle('automation:dismiss-files', async (_event, entries) => {
  const source = Array.isArray(entries) ? entries.slice(0, 5000) : [];
  const normalized = source.map(normalizeAutomationDismissal);
  if (source.length === 0 || normalized.some(entry => !entry)) throw new Error('Entfernte Automatik-Dateien sind ungültig');
  await configStore.addAutomationDismissals(normalized);
  return true;
});

ipcMain.handle('automation:undismiss-files', async (_event, paths) => {
  const source = Array.isArray(paths) ? paths.slice(0, 5000).filter(value => typeof value === 'string' && value.trim()) : [];
  if (source.length === 0) return true;
  await configStore.removeAutomationDismissals(source);
  return true;
});

ipcMain.handle('automation:pause-after-active', () => {
  assertConfigWriteAllowed();
  const intent = { pausedAt: Date.now() };
  automationPauseIntent = intent;
  if (uploadManager) uploadManager.pauseImmediately();
  invalidateFolderMonitorLifecycle();
  const stopped = folderMonitor.pause().then(() => '', () => 'Ordnerüberwachung konnte nicht pausiert werden');
  publishAutomationStatus();
  return enqueueAutomationLifecycle(async generation => {
    let monitorError = '';
    await withAutomationStatusSuppressed(async () => {
      const settings = configStore.getGlobalSetting('folderMonitor') || {};
      await configStore.saveFolderMonitorRuntimeState({ ...settings, paused: true, pausedAt: intent.pausedAt });
      monitorError = await stopped;
    });
    return publishAutomationStatus(monitorError ? { monitorError } : null, generation);
  });
});

ipcMain.handle('automation:resume', () => {
  assertConfigWriteAllowed();
  if (closeFlushRequested || quitTeardownStarted) return { error: 'Die Anwendung wird gerade beendet' };
  return enqueueAutomationLifecycle(async generation => {
    const pauseIntent = automationPauseIntent;
    let result;
    await withAutomationStatusSuppressed(async () => {
      const settings = configStore.getGlobalSetting('folderMonitor') || {};
      const normalized = normalizeAutomationSettings(settings);
      const pausedSettings = {
        ...settings,
        queueLimitJobs: normalized.queueLimitJobs,
        reconcileIntervalMinutes: normalized.reconcileIntervalMinutes,
        paused: isAutomationPaused(),
        pausedAt: pauseIntent?.pausedAt ?? settings.pausedAt ?? null
      };
      const resumedSettings = { ...pausedSettings, paused: false, pausedAt: null };
      try {
        if (resumedSettings.enabled && resumedSettings.folderPath) {
          await resumeFolderMonitor(resumedSettings);
        }
        if (automationPauseIntent !== pauseIntent) throw new Error('Resume superseded by pause');
        await configStore.saveFolderMonitorRuntimeState(resumedSettings);
        if (automationPauseIntent !== pauseIntent) throw new Error('Resume superseded by pause');
        automationPauseIntent = null;
        if (uploadManager) await uploadManager.resumeAfterActive();
        if (automationPauseIntent !== null) throw new Error('Resume superseded by pause');
        if (resumedSettings.enabled && resumedSettings.folderPath) {
          await folderMonitor.scan({ emitFiles: true, trigger: 'resume' });
        }
      } catch {
        if (automationPauseIntent === null && pausedSettings.paused) automationPauseIntent = { pausedAt: pausedSettings.pausedAt };
        if (uploadManager) uploadManager.finishAfterActive();
        stopFolderMonitor();
        if (pausedSettings.enabled && pausedSettings.folderPath) {
          bindFolderMonitorEvents(pausedSettings);
          folderMonitor.configure(pausedSettings);
        }
        try {
          await configStore.saveFolderMonitorRuntimeState(pausedSettings);
        } catch {}
        result = { error: 'Automatik konnte nicht fortgesetzt werden' };
      }
    });
    return publishAutomationStatus(result, generation);
  });
});

ipcMain.handle('folder-monitor:test-scan', () => {
  return folderMonitor.testScan(configStore.getGlobalSetting('folderMonitor') || {});
});

ipcMain.handle('folder-monitor:reconcile', () => {
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  return folderMonitor.scan({ emitFiles: true, trigger: 'manual' });
});

ipcMain.handle('folder-monitor:select-folder', async () => {
  const result = await dialog.showOpenDialog(getActiveDialogWindow(), {
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// --- Remote Diagnostics (read-only) ---
function _diagAppInfo() {
  return {
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    packaged: app.isPackaged,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime())
  };
}

async function _diagSystemInfo() {
  const os = require('os');
  let disk = null;
  try {
    const sf = await fs.promises.statfs(app.getPath('userData'));
    disk = { freeBytes: sf.bavail * sf.bsize, totalBytes: sf.blocks * sf.bsize };
  } catch {}
  return {
    platform: process.platform,
    arch: process.arch,
    osType: os.type(),
    osRelease: os.release(),
    hostname: os.hostname(),
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    cpuCount: (os.cpus() || []).length,
    osUptimeSec: Math.round(os.uptime()),
    disk
  };
}

function _diagAgentInfo() {
  const state = mcpService?.state();
  return { version: app.getVersion(), transport: 'mcp-relay', enabled: state?.enabled === true, connection: state?.connection || 'disabled', activeRequests: state?.activeRequests || 0, lastContact: state?.lastContact || null };
}

function createAppCollectors() {
  return createCollectors({
    loadConfig: () => configStore.load(), loadHistory: () => configStore.loadHistory(), getAllLogPaths,
    support: { sanitizeConfig, collectSecretValues, compileRedactor, redactLogText, valueScrub, collectFile, collectFileSnapshot, REDACTED },
    stats, appInfo: _diagAppInfo, systemInfo: _diagSystemInfo, agentInfo: _diagAgentInfo
  });
}

function assertMcpRequestLive(event) {
  if (event?.mcpContext && (event.mcpContext.signal?.aborted || Date.now() >= event.mcpContext.deadline || !mcpService?.active)) throw new McpAccessError('REQUEST_EXPIRED');
}

function mcpRendererAction(action, args, context) {
  if (!mainWindow || mainWindow.isDestroyed() || context.signal?.aborted) return Promise.reject(new McpAccessError('RENDERER_UNAVAILABLE'));
  const id = require('node:crypto').randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', cancel);
      mcpRendererRequests.delete(id);
      if (error) reject(error); else resolve(result);
    };
    const cancel = () => { safeSend('mcp:cancel', id); finish(new McpAccessError('REQUEST_EXPIRED')); };
    const timer = setTimeout(cancel, Math.max(1, Math.min(120000, context.deadline - Date.now())));
    context.signal?.addEventListener('abort', cancel, { once: true });
    mcpRendererRequests.set(id, { finish, context });
    safeSend('mcp:action', { id, action, args, deadline: context.deadline });
  });
}

async function startMcpService() {
  const secretStore = require('./lib/secret-store');
  const allowed = new Set(['get-app-info', 'automation:get-status', 'run-health-check', 'save-config', 'save-global-settings', 'save-hoster-settings',
    'automation:pause-after-active', 'automation:resume', 'reset-session-failed-account', 'folder-monitor:stop', 'folder-monitor:start', 'folder-monitor:test-scan',
    'folder-monitor:reconcile', 'get-history', 'prune-history', 'clear-history', 'cloud-log:status', 'cloud-log:configure', 'cloud-log:backfill',
    'online-backup:list-managed', 'online-backup:create-managed', 'online-backup:delete-managed', 'online-backup:restore', 'app:check-updates', 'app:install-update', 'app:restart', 'app:quit',
    'get-job-log', 'get-session-failed-account-states', 'set-shutdown-after-finish', 'cancel-shutdown']);
  const invoke = async (channel, ...args) => {
    if (!allowed.has(channel) || !mcpLocalHandlers.has(channel) || !mainWindow || mainWindow.isDestroyed()) throw new McpAccessError('ACTION_UNAVAILABLE');
    return mcpLocalHandlers.get(channel)({ sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame }, ...args);
  };
  const invokeGuarded = async (context, channel, ...args) => {
    if (!allowed.has(channel) || !mcpLocalHandlers.has(channel) || !mainWindow || mainWindow.isDestroyed()) throw new McpAccessError('ACTION_UNAVAILABLE');
    const event = { sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame, mcpContext: context };
    assertMcpRequestLive(event);
    return mcpLocalHandlers.get(channel)(event, ...args);
  };
  const getProtectedPaths = () => [app.getPath('userData'), configStore.filePath, configStore.historyPath, configStore.automationCompletionPath, configStore.automationDismissalPath].filter(Boolean);
  const handlers = createMcpApp({ loadConfig: () => configStore.load(), invoke, invokeGuarded, renderer: mcpRendererAction, collectors: createAppCollectors(),
    updates: mcpUpdate,
    getPerformance: () => runtimePerformance.snapshot(),
    profile: runtimeProfile,
    getSystemMetrics: args => systemMetrics.snapshot(args),
    getGrants: () => mcpService?.store.value.grants || [], trashFile: file => require('electron').shell.trashItem(file), canWrite: assertConfigWriteAllowed,
    getCapabilities: () => mcpService?.capabilities() || [],
    grantDirectory: (directory, options) => mcpService.grantDirectory(directory, options),
    getProtectedPaths,
    getInstallationId: () => mcpService?.store.value.identity?.installationId,
    getRuntimeDiagnostics: () => ({
      uploads: uploadManager ? { ...uploadManager.getDiagnostics(), running: uploadManager.running, stoppingAfterActive: uploadManager.isStoppingAfterActive(), admissionPending: uploadManager.queueAdmissionPending } : null,
      renderer: { available: !!mainWindow && !mainWindow.isDestroyed(), initialized: closeHandshakeReady, generation: folderMonitorRendererGeneration },
      memory: process.memoryUsage()
    }),
    getDiagnosticSources: async () => [
      { label: 'startup-diagnostics.jsonl', path: startupDiagnostics.filePath, directory: path.dirname(startupDiagnostics.filePath) },
      { label: 'startup-diagnostics.jsonl.1', path: startupDiagnostics.filePath + '.1', directory: path.dirname(startupDiagnostics.filePath) },
      ...(nativeStartupLog ? [...await nativeStartupLog.filesAsync(), ...await nativeStartupLog.reportsAsync()].map(file => ({ ...file, directory: nativeStartupLog.logDirectory })) : [])
    ] });
  mcpService = new McpService({ directory: app.getPath('userData'), encrypt: secretStore.encryptField, decrypt: secretStore.decryptField,
    handlers, version: app.getVersion(), loadConfig: () => configStore.load(), dialog, getWindow: () => mainWindow, getProtectedPaths,
    onStatus: status => {
      safeSend('mcp:status', status);
      void mcpUpdate.recover({ rendererReady: closeHandshakeReady, connected: status.connection === 'online' });
    },
    requiresConfirmation: (name, args) => requiresMcpConfirmation(name, args, configStore.load().globalSettings),
    audit: event => logInfo(`mcp ${JSON.stringify({ time: new Date().toISOString(), ...event })}`)
  });
  await mcpService.start();
}

ipcMain.handle('mcp:status', event => isTrustedOnlineBackupIpcEvent(event) ? mcpService?.state() || { available: false, connection: 'starting' } : null);
ipcMain.handle('mcp:check', (event, id) => {
  const pending = mcpRendererRequests.get(id);
  return !!(isTrustedOnlineBackupIpcEvent(event) && closeHandshakeReady && pending && !pending.context.signal?.aborted && Date.now() < pending.context.deadline && (pending.context.internalUpdate === true || mcpService?.active));
});
ipcMain.on('mcp:reply', (event, payload) => {
  if (!isTrustedOnlineBackupIpcEvent(event) || typeof payload?.id !== 'string') return;
  const pending = mcpRendererRequests.get(payload.id);
  if (!pending) return;
  pending.finish(payload.ok === true ? null : new McpAccessError('ACTION_FAILED'), payload.result);
});
ipcMain.handle('mcp:configure', async (event, args) => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService) throw new Error('MCP_ACCESS_DENIED');
  if (!isPlainObject(args) || (args.capabilities !== undefined && !Array.isArray(args.capabilities))) {
    throw new Error('INVALID_MCP_CONFIG');
  }
  const caps = Array.isArray(args.capabilities) ? args.capabilities.filter(item => typeof item === 'string') : [];
  if (args.enabled && (caps.includes('secrets') || (caps.includes('full_access') && !mcpService.capabilities().includes('full_access')) || (caps.includes('updates') && !mcpService.capabilities().includes('updates')) || !mcpService.active)) {
    const result = await dialog.showMessageBox(getActiveDialogWindow(), { type: 'warning', title: 'MCP-Zugriff / MCP access', message: 'MCP-Zugriff mit diesen Berechtigungen aktivieren? / Enable MCP with these capabilities?',
      detail: String(caps.join(', ')).slice(0, 100), buttons: ['Abbrechen / Cancel', 'Aktivieren / Enable'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return mcpService.state();
  }
  return mcpService.configure({ ...args, ...(args.capabilities !== undefined ? { capabilities: caps } : {}) });
});
ipcMain.handle('mcp:rotate', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService) throw new Error('MCP_ACCESS_DENIED');
  const result = await dialog.showMessageBox(getActiveDialogWindow(), { type: 'warning', message: shellText('MCP-Zugang erneuern? Der bisherige Code wird ungültig.', 'Rotate MCP access? The previous code becomes invalid.'), buttons: ['Abbrechen / Cancel', 'Erneuern / Rotate'], defaultId: 0, cancelId: 0, noLink: true });
  return result.response === 1 ? mcpService.rotate() : mcpService.state();
});
ipcMain.handle('mcp:copy-code', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService?.active) throw new Error('MCP_ACCESS_DENIED');
  await clipboard.writeText(mcpService.store.code());
  return true;
});
ipcMain.handle('mcp:add-grant', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService) throw new Error('MCP_ACCESS_DENIED');
  const chosen = await dialog.showOpenDialog(getActiveDialogWindow(), { properties: ['openDirectory'] });
  return chosen.canceled ? mcpService.state() : mcpService.addGrant(chosen.filePaths[0]);
});
ipcMain.handle('mcp:update-grant', async (event, args) => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService || typeof args?.id !== 'string' || typeof args.remove !== 'boolean' || typeof args.readOnly !== 'boolean'
    || (args.allowTransfer !== undefined && typeof args.allowTransfer !== 'boolean')) throw new Error('MCP_ACCESS_DENIED');
  const grant = mcpService.store.value.grants.find(item => item.id === args.id);
  if (!grant) throw new Error('MCP_ACCESS_DENIED');
  if (!args.remove && !args.readOnly && grant.readOnly !== false) {
    const result = await dialog.showMessageBox(getActiveDialogWindow(), { type: 'warning', message: shellText('Dateien in diesem Ordner per MCP löschen dürfen?', 'Allow MCP file deletion in this directory?'), detail: grant.path,
      buttons: ['Abbrechen / Cancel', 'Erlauben / Allow'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return mcpService.state();
  }
  if (!args.remove && args.allowTransfer === true && grant.allowTransfer !== true) {
    const result = await dialog.showMessageBox(getActiveDialogWindow(), { type: 'warning', message: shellText('Dateiinhalte aus diesem Ordner per MCP übertragen dürfen?', 'Allow MCP to transfer file contents from this directory?'),
      detail: grant.path + '\n\n' + shellText('Freigegebene Dateien können vertrauliche Inhalte enthalten. Die Originale bleiben unverändert.', 'Granted files may contain confidential content. Originals remain unchanged.'),
      buttons: ['Abbrechen / Cancel', 'Erlauben / Allow'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return mcpService.state();
  }
  return mcpService.updateGrant(args.id, args.remove, args.readOnly, args.allowTransfer);
});

const retiredRemoteState = Object.freeze({ retired: true, enabled: false, running: false, token: '', code: '', port: null, clientCount: 0 });
for (const channel of ['remote:get-settings', 'remote:save-settings', 'remote:status', 'diagnostics:get-settings', 'diagnostics:save-settings', 'diagnostics:regenerate', 'diagnostics:status']) {
  ipcMain.handle(channel, () => ({ ...retiredRemoteState }));
}
ipcMain.handle('remote:generate-token', () => '');
ipcMain.handle('remote:get-capture-source-id', () => null);

// --- Always on top ---
ipcMain.handle('set-always-on-top', async (_event, value) => {
  assertConfigWriteAllowed();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(!!value);
  }
  await configStore.updateGlobalSettings((gs) => ({ ...gs, alwaysOnTop: !!value }));
  return true;
});

ipcMain.handle('get-always-on-top', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow.isAlwaysOnTop();
  }
  return false;
});

function createDropTargetWindow() {
  if (dropTargetWindow && !dropTargetWindow.isDestroyed()) return;
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  dropTargetWindow = new BrowserWindow({
    width: 120,
    height: 120,
    x: Math.max(area.x, area.x + area.width - 140),
    y: Math.max(area.y, area.y + area.height - 140),
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload-drop-target.js')
    }
  });
  attachWindowNavigationGuards(dropTargetWindow, DROP_TARGET_RENDERER_URL);
  dropTargetWindow.loadFile(path.join(__dirname, 'renderer', 'drop-target.html'));
  dropTargetWindow.on('closed', () => { dropTargetWindow = null; });
}

function destroyDropTargetWindow() {
  if (dropTargetWindow && !dropTargetWindow.isDestroyed()) {
    dropTargetWindow.close();
    dropTargetWindow = null;
  }
}

ipcMain.handle('show-drop-target', () => {
  createDropTargetWindow();
  return true;
});

ipcMain.handle('hide-drop-target', () => {
  destroyDropTargetWindow();
  return true;
});

ipcMain.on('drop-target:files', async (event, paths) => {
  if (!isTrustedDropTargetIpcEvent(event)) return;
  if (!Array.isArray(paths)) return;
  const sanitized = paths.filter(p => typeof p === 'string' && p.trim().length > 0);
  if (sanitized.length === 0) return;
  const expanded = [];
  for (const itemPath of sanitized) {
    try {
      const st = await fs.promises.stat(itemPath);
      if (st.isDirectory()) {
        const walked = await walkFolderAsync(itemPath);
        for (const entry of walked) {
          if (entry && typeof entry.path === 'string') expanded.push(entry.path);
        }
        continue;
      }
    } catch {}
    expanded.push(itemPath);
  }
  if (expanded.length === 0) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    safeSend('drop-target:files', expanded);
  }
});

function clearShutdownTimer() {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
}

ipcMain.handle('set-shutdown-after-finish', (_event, mode) => {
  shutdownMode = typeof mode === 'string' && ALLOWED_SHUTDOWN_MODES.has(mode) ? mode : 'nothing';
  if (shutdownMode === 'nothing') clearShutdownTimer();
  return true;
});

ipcMain.handle('get-shutdown-after-finish', () => {
  return shutdownMode;
});

ipcMain.handle('cancel-shutdown', () => {
  clearShutdownTimer();
  shutdownMode = 'nothing';
  return true;
});

function handleShutdownAfterFinish() {
  if (closeFlushRequested || quitTeardownStarted) return;
  if (mcpUpdate.blocksTransfers()) return;
  if (shutdownMode === 'nothing') return;

  const { exec } = require('child_process');

  safeSend('shutdown-countdown', { mode: shutdownMode, seconds: 60 });

  clearShutdownTimer();

  shutdownTimer = setTimeout(() => {
    shutdownTimer = null;
    if (closeFlushRequested || quitTeardownStarted) return;
    if (shutdownMode === 'shutdown') {
      exec('shutdown /s /t 0', (err) => { if (err) debugLog(`shutdown failed: ${err.message}`); });
    } else if (shutdownMode === 'restart') {
      exec('shutdown /r /t 0', (err) => { if (err) debugLog(`restart failed: ${err.message}`); });
    } else if (shutdownMode === 'sleep') {
      exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', (err) => { if (err) debugLog(`sleep failed: ${err.message}`); });
    }
  }, 60000);
}

// Restore always-on-top from config on window creation
app.on('browser-window-created', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (configStore.getGlobalSetting('alwaysOnTop')) {
      mainWindow.setAlwaysOnTop(true);
    }
  } catch {}
});
