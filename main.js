const { monitorEventLoopDelay, PerformanceObserver } = require('perf_hooks');
const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme, Tray, Menu, nativeImage, powerMonitor } = require('electron');
const { relaunchWithThreadpoolSize } = require('./lib/threadpool-relaunch');
const _hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!_hasSingleInstanceLock) {
  app.quit();
} else if (relaunchWithThreadpoolSize(app)) {
  app.exit(0);
  process.exit(0);
}
const { createStartupWindow, createStartupQuery, createStartupDiagnostics, summarizeStartupPixels, createNativeStartupLog } = require('./lib/startup-renderer');
nativeTheme.themeSource = 'dark';
const path = require('path');
const os = require('os');
const net = require('node:net');
const { pathToFileURL } = require('node:url');
const fs = require('fs');
const startupDiagnostics = createStartupDiagnostics({
  fs, path, directory: app.getPath('userData'),
  metadata: { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, osRelease: require('os').release(), remoteSession: /^RDP-/i.test(process.env.SESSIONNAME || ''), packaged: app.isPackaged }
});
app.once('before-quit', () => startupDiagnostics.write('process-quit-requested'));
const ConfigStore = require('./lib/config-store');
const UploadManager = require('./lib/upload-manager');
const { createSourceFileCleanup } = require('./lib/source-file-cleanup');
const { createEarlySourceCleanup } = require('./lib/early-source-cleanup');
const SourceDeleteJournal = require('./lib/source-delete-journal');
const { HOSTER_CONFIGS } = require('./lib/hosters');
const VidmolyUploader = require('./lib/vidmoly-upload');
const VoeUploader = require('./lib/voe-upload');
const DoodstreamUploader = require('./lib/doodstream-upload');
const { createDoodstreamOtpCoordinator, selectUploadAuth } = require('./lib/account-auth');
const { createAccountCooldownController, createAccountPicker, selectFallbackAccount } = require('./lib/account-rotation');
const ClouddropUploader = require('./lib/clouddrop-upload');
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
const { sanitizeConfig, buildSupportBundleText, collectSecretValues, compileRedactor, applyPatternRedaction, redactLogText, scrubProxyCredentials, valueScrub, collectFile, collectFileSnapshot, REDACTED } = require('./lib/support-bundle');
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
const { isVoeStorageFull } = require('./lib/voe-account-storage');
const { MegaStageCoordinator } = require('./lib/mega-stage-coordinator');
const {
  CloudDropBridgeClient,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  normalizeHosterList,
  resolveBridgeSelectedHosters,
  buildBridgeHosterLabels,
  normalizeCloudDropBridgeSettings,
  redactBridgeSecrets
} = require('./lib/clouddrop-bridge');
const systemMetrics = new SystemMetrics({ shouldCollect: () => mcpService?.active === true });
runtimePerformance.observeSyncFileOperations(fs);
const { McpUpdate } = require('./lib/mcp-update');
const mcpLocalHandlers = new Map();
const mcpRawHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => {
  mcpLocalHandlers.set(channel, handler);
  return mcpRawHandle(channel, handler);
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
  prepare: (checkResult, progress) => prepareUpdate(progress, { checkResult }),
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
let _cachedMainRedactorConfig = null;
let _cachedMainRedactor = null;

function getCachedMainSecretRedactor() {
  try {
    const cfg = configStore?._cache;
    if (!cfg || typeof cfg !== 'object') return null;
    if (cfg === _cachedMainRedactorConfig && _cachedMainRedactor) {
      return _cachedMainRedactor;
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
    _cachedMainRedactorConfig = cfg;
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
  text = scrubProxyCredentials(text, {
    keepUsername: false,
    authReplacement: '[redacted]',
    proxyUrls
  });
  text = redactBridgeMessage(text)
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
  const pools = buildAccountPools(cfg || configStore.load());
  const poolKeys = Object.keys(pools).filter(h => h !== 'clouddrop.cc');
  const ordered = CLOUDDROP_BRIDGE_HOSTER_ORDER.filter(h => poolKeys.includes(h));
  for (const h of poolKeys) {
    if (!ordered.includes(h)) ordered.push(h);
  }
  return ordered;
}

function getCloudDropBridgeSettings(cfg) {
  const loaded = cfg || configStore.load();
  const mega = loaded.globalSettings?.mega;
  const raw = mega && typeof mega === 'object' ? mega.cloudDropBridge : null;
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
  const loaded = cfg || configStore.load();
  const activeHosters = getCloudDropBridgeAvailableHosters(loaded);
  const bridge = getCloudDropBridgeSettings(loaded);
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

function prepareIncomingMegaBridgeSettings(incomingMega, existingMega) {
  if (!incomingMega || typeof incomingMega !== 'object') return incomingMega;
  const existingBridge = normalizeCloudDropBridgeSettings((existingMega && existingMega.cloudDropBridge) || {});
  const incomingBridge = incomingMega.cloudDropBridge && typeof incomingMega.cloudDropBridge === 'object'
    ? incomingMega.cloudDropBridge
    : null;
  if (!incomingBridge && incomingMega.clearCloudDropBridgeToken !== true) {
    return { ...incomingMega, cloudDropBridge: existingBridge };
  }
  const clearToken = incomingMega.clearCloudDropBridgeToken === true || incomingBridge?.clearToken === true;
  const rawToken = typeof incomingBridge?.token === 'string' ? incomingBridge.token.trim() : '';
  const mergedBridge = normalizeCloudDropBridgeSettings({
    ...(incomingBridge || {}),
    clearToken,
    token: clearToken ? '' : (rawToken || existingBridge.token || '')
  }, existingBridge);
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
  if (proxiesAction !== 'replace') return { ok: true };
  const rawReplacement = typeof incomingMega.customProxiesInput === 'string'
    ? incomingMega.customProxiesInput
    : (typeof incomingMega.customProxiesEnc === 'string' ? incomingMega.customProxiesEnc : '');
  const normalized = normalizeIncomingProxyText(rawReplacement);
  if (!normalized) return { ok: true };
  const summary = summarizeProxyText(normalized);
  if (summary.validCount === 0 && summary.listUrlCount === 0 && summary.invalidCount > 0) {
    return {
      ok: false,
      code: 'INVALID_PROXY_LIST',
      invalidCount: summary.invalidCount,
      error: 'Keine gültigen Proxy-Einträge erkannt. Gespeicherte Proxy-Liste wurde nicht überschrieben.'
    };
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
    4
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

function destroySharedMegaProxyManager() {
  const stale = sharedMegaSmartProxyManager;
  sharedMegaSmartProxyManager = null;
  sharedMegaSmartProxyConfigKey = '';
  if (!stale) return Promise.resolve();
  try {
    if (typeof stale.destroy === 'function') {
      return Promise.resolve(stale.destroy()).catch(() => {});
    }
    if (typeof stale.close === 'function') {
      return Promise.resolve(stale.close()).catch(() => {});
    }
  } catch {}
  return Promise.resolve();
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
      if (typeof uploadManager._closeProxyManagerSafe === 'function') {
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
    const hasBridgeHosters = Array.isArray(bridgeSettings.hosters) && bridgeSettings.hosters.length > 0;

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
    } else if (hasBridgeHosters) {
      const configuredDefaults = [...new Set(
        bridgeSettings.hosters
          .filter(h => typeof h === 'string')
          .map(h => h.trim().toLowerCase())
          .filter(h => h && h !== 'clouddrop.cc')
      )];
      effectiveTargetHosters = configuredDefaults.filter(h => availableHosters.includes(h));
      if (effectiveTargetHosters.length === 0) {
        const errMsg = 'Keiner der in der Bridge konfigurierten Ziel-Hoster hat einen aktiven Account.';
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
      if (availableHosters.length === 0) {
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
      effectiveTargetHosters = [...availableHosters];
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
            .filter(h => h && h !== 'clouddrop.cc')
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
    const cfg = configStore.load();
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

function isExpectedOnlineBackupRendererUrl(value) {
  try {
    const candidate = new URL(value);
    return candidate.protocol === ONLINE_BACKUP_RENDERER_URL.protocol
      && candidate.username === ONLINE_BACKUP_RENDERER_URL.username
      && candidate.password === ONLINE_BACKUP_RENDERER_URL.password
      && candidate.host === ONLINE_BACKUP_RENDERER_URL.host
      && candidate.pathname === ONLINE_BACKUP_RENDERER_URL.pathname
      && candidate.hash === '';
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
  closeFolderMonitorWasRunning = !!folderMonitor.running;
  closeCloudDropBridgeWasRunning = closeCloudDropBridgeWasRunning || cloudDropBridgeStarted || cloudDropBridge.getStatus()?.enabled === true;
  try { stopFolderMonitor(); } catch {}
  stopCloudDropBridge();
  try { if (uploadManager) uploadManager.cancel(); } catch {}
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

function getDebugLogPath() {
  if (_resolvedDebugLogPath) return _resolvedDebugLogPath;
  const preferredDir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  const preferredPath = path.join(preferredDir, 'upload-debug.log');
  try {
    fs.accessSync(preferredDir, fs.constants.W_OK);
    _resolvedDebugLogPath = preferredPath;
    return _resolvedDebugLogPath;
  } catch {}
  const fallback = _resolveInternalLogPath('upload-debug.log');
  _resolvedDebugLogPath = fallback || preferredPath;
  return _resolvedDebugLogPath;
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
      await maybeRotateLogFileAsync(target, DEBUG_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
      await fs.promises.appendFile(target, chunk, 'utf-8');
      if (_debugLogInFlight === chunk) _debugLogInFlight = '';
    } catch {
      const fallback = _resolveInternalLogPath('upload-debug.log');
      if (fallback && fallback !== _resolvedDebugLogPath) _resolvedDebugLogPath = fallback;
      if (_debugLogInFlight === chunk) {
        _debugLogInFlight = '';
        _debugLogBuffer.unshift(chunk);
        _capLogBufferBytes(_debugLogBuffer);
      }
      if (!_debugLogFlushTimer) {
        _debugLogFlushTimer = setTimeout(() => { _debugLogFlushTimer = null; _flushDebugLog(); }, 1000);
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
  try {
    fs.appendFileSync(getDebugLogPath(), pending, 'utf-8');
  } catch {
    const fallback = _resolveInternalLogPath('upload-debug.log');
    if (fallback) {
      _resolvedDebugLogPath = fallback;
      try { fs.appendFileSync(fallback, pending, 'utf-8'); } catch {}
    }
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
  const configuredUpload = getLogFilePath();
  const upload = _cachedUploadLogKey === configuredUpload && _cachedUploadLogTarget ? _cachedUploadLogTarget.path : configuredUpload;
  const debugPath = getDebugLogPath();
  const internalDirectory = path.join(app.getPath('userData'), 'logs');
  const rot = _rotLogWriter.getActivePath() || path.join(internalDirectory, 'account-rotation.log');
  const dir = path.dirname(debugPath);
  return {
    fileuploader: upload,
    uploadAudit: _uploadAuditWriter.getActivePath() || path.join(internalDirectory, 'upload-audit.log'),
    debug: debugPath,
    accountRotation: rot,
    doodstreamDebug: path.join(dir, 'doodstream-debug.log'),
    crashLog: path.join(dir, 'crash.log'),
    logDir: dir
  };
}

function rotLog(msg, ts) {
  try {
    const iso = new Date(ts || Date.now()).toISOString();
    const line = `[${iso}] ${msg}\n`;
    _rotLogBuffer.push(line);
    if (!_rotLogFlushTimer) {
      _rotLogFlushTimer = setTimeout(() => { _rotLogFlushTimer = null; _flushRotLog(); }, 500);
    }
    _debugLogBuffer.push(`[${iso}] [ROT] ${msg}\n`);
    if (!_debugLogFlushTimer) {
      _debugLogFlushTimer = setTimeout(() => { _debugLogFlushTimer = null; _flushDebugLog(); }, 500);
    }
  } catch {}
}

function _sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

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
  if (typeof webhookNotify.validateWebhookUrl === 'function') {
    return webhookNotify.validateWebhookUrl(url);
  }
  const trimmed = String(url || '').trim();
  if (!trimmed) return { ok: false, error: 'Webhook-URL fehlt', isDiscord: false };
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
    try {
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000)
      });
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 429) {
        const waitMs = _parseWebhookRetryAfterMs(res.headers.get('retry-after'), 2000 * attempt, 60_000);
        debugLog(`webhook: 429 rate-limited, retrying in ${waitMs}ms (attempt ${attempt}/${maxAttempts})`);
        if (attempt < maxAttempts) { await _sleepMs(waitMs); continue; }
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
    if (attempt < maxAttempts) await _sleepMs(2000 * attempt);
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

function _writeCrashLog(prefix, err, extra) {
  try {
    const line = _formatCrashLogLine(prefix, err, extra);
    try {
      const target = getDebugLogPath();
      fs.appendFileSync(target, line, 'utf-8');
    } catch {}
    try {
      const crashPath = path.join(path.dirname(getDebugLogPath()), 'crash.log');
      maybeRotateLogFile(crashPath, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
      fs.appendFileSync(crashPath, line, 'utf-8');
    } catch {}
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
  const crashPath = path.join(path.dirname(getDebugLogPath()), 'crash.log');
  maybeRotateLogFileAsync(crashPath, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS)
    .then(() => fs.promises.appendFile(crashPath, chunk, 'utf-8'))
    .then(() => {
      if (_crashLogInFlight === chunk) _crashLogInFlight = '';
    })
    .catch(() => {
      if (_crashLogInFlight === chunk) {
        _crashLogInFlight = '';
        _crashLogAsyncBuffer.unshift(chunk);
        _capLogBufferBytes(_crashLogAsyncBuffer);
      }
    })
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
  try {
    const crashPath = path.join(path.dirname(getDebugLogPath()), 'crash.log');
    maybeRotateLogFile(crashPath, CRASH_LOG_MAX_BYTES, INTERNAL_LOG_MAX_BACKUPS);
    fs.appendFileSync(crashPath, pending, 'utf-8');
  } catch {}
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

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      _writeCrashLog('SIGNAL ' + sig, `process received ${sig}`);
      _flushAllLogsAndStateSync();
      process.exit(0);
    });
  } catch {}
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} Timeout`));
    }, timeoutMs);

    promise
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
let _uploadLogFlushTimer = null;
let _uploadLogWriting = false;
let _uploadLogWrite = Promise.resolve();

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

function _resolveUploadLogTarget(excludedPath) {
  const primary = getLogFilePath();
  // The primary path already encodes the mode + date/session, so it changes
  // when the user toggles mode, daily rolls at midnight, or this is a new
  // process — cache invalidates naturally on path change.
  const key = primary;
  if (_cachedUploadLogKey === key && _cachedUploadLogTarget && _cachedUploadLogTarget.path !== excludedPath) return _cachedUploadLogTarget;

  const commit = (t) => {
    _cachedUploadLogTarget = t;
    _cachedUploadLogKey = key;
    return t;
  };

  // Try primary → desktop → userData, mirror the original fallback ladder.
  if (primary !== excludedPath) {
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
      if (p !== excludedPath) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        return commit({ path: p, isFallback: true });
      }
    } catch {}
  }
  try {
    const p = buildFallbackLogName(app.getPath('userData'));
    if (p === excludedPath) return null;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return commit({ path: p, isFallback: true });
  } catch (err) {
    debugLog(`uploadLog: no writable target (${err.message})`);
    return null;
  }
}

// Cap the upload log file size. Beyond this we rotate to .1 (and shift
// older numbered backups up) so a multi-month-running install can't fill
// the disk. 50 MB ≈ ~600k log lines, plenty for human inspection.
const UPLOAD_LOG_MAX_BYTES = 50 * 1024 * 1024;
const UPLOAD_LOG_MAX_BACKUPS = 3;
const _uploadAuditWriter = createUploadAuditWriter({
  fs,
  path,
  resolveInternalLogPath: _resolveInternalLogPath,
  rotateLogFile: maybeRotateLogFile,
  rotateLogFileAsync: maybeRotateLogFileAsync,
  reportError: (label, error) => debugLog(`${label} audit append failed: ${error.message}`)
});

async function _resolveUploadLogTargetAsync(excludedPath) {
  const primary = getLogFilePath();
  if (_cachedUploadLogKey === primary && _cachedUploadLogTarget && _cachedUploadLogTarget.path !== excludedPath) return _cachedUploadLogTarget;
  const candidates = [{ path: primary, isFallback: false }];
  for (const name of ['desktop', 'userData']) {
    try { candidates.push({ path: buildFallbackLogName(app.getPath(name)), isFallback: true }); } catch {}
  }
  for (const target of candidates) {
    if (target.path === excludedPath) continue;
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
  _uploadLogInFlight = chunk;
  _uploadLogWriting = true;
  _uploadLogWrite = runtimePerformance.measure('log.upload.write', async () => {
    try {
      const target = await _resolveUploadLogTargetAsync();
      if (!target) throw new Error('Upload log directory unavailable');
      await fs.promises.mkdir(path.dirname(target.path), { recursive: true });
      await maybeRotateLogFileAsync(target.path, UPLOAD_LOG_MAX_BYTES, UPLOAD_LOG_MAX_BACKUPS, debugLog);
      await fs.promises.appendFile(target.path, chunk, 'utf-8');
      if (_uploadLogInFlight === chunk) _uploadLogInFlight = '';
      _invalidateUploadLogEvidenceCache();
      if (target.isFallback && !_uploadLogFallbackWarned) {
        _uploadLogFallbackWarned = true;
        void _persistFallbackLogPath(target.path);
        safeSend('upload-log-fallback', { fallbackPath: target.path });
      }
    } catch (error) {
      debugLog('uploadLog append failed: ' + error.message);
      _invalidateUploadLogTargetCache();
      if (_uploadLogInFlight === chunk) {
        _uploadLogInFlight = '';
        _uploadLogBuffer.unshift(chunk);
        _capLogBufferBytes(_uploadLogBuffer);
      }
      if (!_uploadLogFlushTimer) {
        _uploadLogFlushTimer = setTimeout(() => { _uploadLogFlushTimer = null; _flushUploadLog(); }, 1000);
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
  _uploadLogInFlight = '';
  _uploadLogBuffer.length = 0;
  try {
    const target = _resolveUploadLogTarget();
    if (target) fs.appendFileSync(target.path, pending, 'utf-8');
  } catch {}
}

async function flushUploadLogDurably() {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (_uploadLogFlushTimer) {
      clearTimeout(_uploadLogFlushTimer);
      _uploadLogFlushTimer = null;
    }
    await _flushUploadLog();
    if (!_uploadLogWriting && _uploadLogBuffer.length === 0) return true;
  }
  if (_uploadLogBuffer.length && !_uploadLogFlushTimer) {
    _uploadLogFlushTimer = setTimeout(() => { _uploadLogFlushTimer = null; _flushUploadLog(); }, 1000);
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
  _uploadLogBuffer.push(line);
  const cloudLogSourcePath = _cachedUploadLogTarget?.path || getLogFilePath();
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
  }
}

async function appendUploadAuditLine(line, label) {
  return _uploadAuditWriter.append(line, label);
}

async function appendSourceCleanupAudit(event) {
  debugLog(`source-cleanup: ${event.outcome} ${event.file} trigger=${event.trigger || '-'}`);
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
  const text = value === null || value === undefined ? '' : String(value);
  if (!/[",\r\n]/.test(text)) return text;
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

function persistRotation(pick) {
  if (!pick.dirty()) return;
  _rotationCursors = { ...rotationCursors(), ...pick.indices() };
  configStore.saveRotationCursors(_rotationCursors).catch(error => debugLog(`rotation cursor save failed: ${error.message}`));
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
    maxConcurrentFiles: clampMegaInt(src.maxConcurrentFiles, 12, 1, 25),
    maxActiveMegaDownloads: clampMegaInt(src.maxActiveMegaDownloads, 2, 1, 4),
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
  const folderSettings = configStore.load().globalSettings?.folderMonitor || {};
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

async function checkDoodstreamHealth(hosterConfig, otp, options = {}) {
  const auth = selectUploadAuth('doodstream.com', hosterConfig);
  const apiKey = auth.apiKey ? String(auth.apiKey).trim() : '';

  if (!apiKey && auth.username && auth.password) {
    return doodstreamHealthCoordinator.check({
      username: String(auth.username).trim(),
      password: String(auth.password).trim(),
      otp,
      requestNewChallenge: options.requestNewOtp === true
    });
  }

  if (!apiKey) {
    return { status: 'error', message: 'Login oder API Key fehlt' };
  }

  const apiBase = HOSTER_CONFIGS['doodstream.com'].apiBase;

  const accountRes = await fetch(`${apiBase}/api/account/info?key=${encodeURIComponent(apiKey)}`, {
    method: 'GET',
    redirect: 'follow'
  });
  const accountPayload = await accountRes.json().catch(() => null);
  if (!accountPayload || typeof accountPayload !== 'object') {
    return { status: 'error', message: 'Account-Check lieferte kein gültiges JSON' };
  }

  if (Number(accountPayload.status || 0) !== 200) {
    return {
      status: 'error',
      message: normalizeApiError(accountPayload, 'Account-Check fehlgeschlagen')
    };
  }

  const serverRes = await fetch(`${apiBase}/api/upload/server?key=${encodeURIComponent(apiKey)}`, {
    method: 'GET',
    redirect: 'follow'
  });
  const serverPayload = await serverRes.json().catch(() => null);
  if (!serverPayload || typeof serverPayload !== 'object') {
    return { status: 'warn', message: 'Upload-Server-Check lieferte kein gültiges JSON' };
  }

  const serverResult = serverPayload.result;
  if (typeof serverResult === 'string' && /^https?:\/\//i.test(serverResult.trim())) {
    return { status: 'ok', message: 'API Key gültig, Upload-Server verfügbar' };
  }

  const serverMsg = String(serverPayload.msg || serverPayload.message || '').trim();
  if (/no servers available/i.test(serverMsg)) {
    return {
      status: 'warn',
      message: 'API Key gültig, aktuell kein Server von API (Uploader nutzt Fallback)'
    };
  }

  return {
    status: 'warn',
    message: serverMsg || 'API Key gültig, Upload-Server aktuell nicht geliefert'
  };
}

async function checkVidmolyHealth(hosterConfig) {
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
  await uploader.login(username, password);
  const { uploadUrl, fileFieldName } = await uploader.getUploadParams();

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
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const uploader = new VoeUploader();
  await uploader.login(username, password);
  if (options.signal && options.signal.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const { storage } = await uploader._getUploadParams();
  if (storage) {
    _voeStorageCache.set(cacheKey, { storage, checkedAt: Date.now() });
  }
  return storage || null;
}

async function checkVoeHealth(hosterConfig) {
  const username = hosterConfig && hosterConfig.username
    ? String(hosterConfig.username).trim()
    : '';
  const password = hosterConfig && hosterConfig.password
    ? String(hosterConfig.password).trim()
    : '';

  if (!username || !password) {
    const apiKey = hosterConfig && hosterConfig.apiKey
      ? String(hosterConfig.apiKey).trim()
      : '';
    if (!apiKey) {
      return { status: 'error', message: 'Login oder API Key fehlt' };
    }
    const res = await fetch(`https://voe.sx/api/upload/server?key=${encodeURIComponent(apiKey)}`, { method: 'GET' });
    const data = await res.json().catch(() => null);
    if (data && data.result && typeof data.result === 'string' && /^https?:\/\//i.test(data.result.trim())) {
      return { status: 'ok', message: 'API Key gültig, Upload-Server verfügbar' };
    }
    const msg = data && (data.msg || data.message) ? String(data.msg || data.message).trim() : '';
    if (/no servers/i.test(msg)) {
      return { status: 'warn', message: 'API Key gültig, aktuell kein Server verfügbar' };
    }
    return { status: 'error', message: msg || 'API Key ungültig oder Server nicht erreichbar' };
  }

  const uploader = new VoeUploader();
  await uploader.login(username, password);
  const { csrfToken, storage } = await uploader._getUploadParams();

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

async function checkByseHealth(hosterConfig) {
  const apiKey = hosterConfig && hosterConfig.apiKey
    ? String(hosterConfig.apiKey).trim()
    : '';

  if (!apiKey) {
    return { status: 'error', message: 'API Key fehlt' };
  }

  const apiBase = 'https://api.byse.sx';

  const serverRes = await fetch(`${apiBase}/upload/server?key=${encodeURIComponent(apiKey)}`, {
    method: 'GET',
    redirect: 'follow'
  });
  const serverPayload = await serverRes.json().catch(() => null);

  if (!serverPayload || typeof serverPayload !== 'object') {
    return { status: 'error', message: 'API lieferte kein gültiges JSON' };
  }

  let storage = null;
  try {
    storage = await fetchByseAccountStorage(hosterConfig, { forceRefresh: true });
  } catch {}

  const serverResult = serverPayload.result;
  const msg = String(serverPayload.msg || serverPayload.message || '').trim();
  const hasServerUrl = typeof serverResult === 'string' && /^https?:\/\//i.test(serverResult.trim());
  const isServerOk = hasServerUrl || /^ok$/i.test(msg);

  if (isServerOk) {
    if (storage && isByseStorageFull(storage)) {
      if (hosterConfig.id) {
        _accountCooldowns.markFailure({ hoster: 'byse.sx', accountId: hosterConfig.id, mode: 'storage-exhausted' });
      }
      return { status: 'warn', message: 'Speicher voll - Account pausiert', storage };
    }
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

  return { status: 'error', message: 'API Key ungültig oder Server nicht erreichbar', storage };
}

async function checkClouddropHealth(hosterConfig) {
  const apiKey = hosterConfig && hosterConfig.apiKey
    ? String(hosterConfig.apiKey).trim()
    : '';
  if (!apiKey) return { status: 'error', message: 'API Key fehlt' };
  try {
    const uploader = new ClouddropUploader(apiKey);
    await uploader.checkAuth();
    return { status: 'ok', message: 'API Key gültig' };
  } catch (err) {
    return { status: 'error', message: err && err.message ? err.message : 'Clouddrop Auth fehlgeschlagen' };
  }
}

// requestedChecks can be:
// - array of strings (hoster names) for legacy/all-accounts check
// - array of { hoster, accountId } for specific account checks
async function runHosterHealthCheck(config, requestedChecks, onResult = null) {
  const allowed = ['doodstream.com', 'vidmoly.me', 'voe.sx', 'byse.sx', 'clouddrop.cc'];

  // Normalize input to [{ hoster, accountId? }]
  let checks;
  if (!Array.isArray(requestedChecks) || requestedChecks.length === 0) {
    // Check all accounts for all hosters
    checks = [];
    for (const name of allowed) {
      const accounts = config.hosters[name];
      if (Array.isArray(accounts)) {
        for (const acc of accounts) {
          if (hosterAccountHasCreds(name, acc)) checks.push({ hoster: name, accountId: acc.id });
        }
      }
    }
  } else if (typeof requestedChecks[0] === 'string') {
    // Legacy: array of hoster names — check all accounts for each
    checks = [];
    for (const name of requestedChecks) {
      const accounts = config.hosters[name];
      if (Array.isArray(accounts)) {
        for (const acc of accounts) {
          if (hosterAccountHasCreds(name, acc)) checks.push({ hoster: name, accountId: acc.id });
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
    const accounts = config.hosters[hoster];
    const hosterConfig = Array.isArray(accounts) ? accounts.find(a => a.id === accountId) : null;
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
  const groupResults = await Promise.all(Array.from(groups.values()).map(async (group) => {
    const out = [];
    for (const c of group) {
      const result = await runOne(c);
      out.push(result);
      if (typeof onResult === 'function') {
        try { onResult(result); } catch {}
      }
    }
    return out;
  }));
  const indexByCheck = new Map();
  groupResults.flat().forEach((r) => { indexByCheck.set(`${r.hoster}|${r.accountId || ''}`, r); });
  const results = checks.map(c => indexByCheck.get(`${c.hoster}|${c.accountId || ''}`));

  return { checkedAt: new Date().toISOString(), results };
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
            if (exported.error) await dialog.showMessageBox(diagnosticWindow, { type: 'error', message: shellText('Diagnose-Paket konnte nicht gespeichert werden.', 'Could not save diagnostics package.') });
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
  statisticsReady = uploadStatistics.init(() => configStore.loadHistory());
  await statisticsReady.catch(error => debugLog(`statistics init failed: ${error.message}`));
  statisticsTimer = setInterval(() => { void uploadStatistics.flush().catch(error => debugLog(`statistics save failed: ${error.message}`)); }, 30000);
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
    const stageTempRoot = configStore.load()?.globalSettings?.mega?.tempDir || os.tmpdir();
    const cleaned = await MegaStageCoordinator.cleanupOrphanedStages(stageTempRoot);
    if (cleaned.removedCount > 0) debugLog(`mega-stage: removed ${cleaned.removedCount} orphaned stage directories`);
  } catch (error) {
    debugLog(`mega-stage orphan cleanup failed: ${error.message}`);
  }
  sourceDeleteJournal = new SourceDeleteJournal(
    path.join(app.getPath('userData'), 'source-delete-journal.jsonl')
  );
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
  try {
    powerMonitor?.on?.('resume', () => {
      if (quitTeardownStarted || closeFlushRequested || !cloudDropBridgeStarted) return;
      logCloudDropBridge('info', 'System aus Standby zurückgekehrt, stelle Bridge-Verbindung wieder her');
      try {
        cloudDropBridge.nudgeReconnect({ abortInFlightPoll: true, reason: 'power-resume' });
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
  if (!closeFlushApproved && mainWindow && !mainWindow.isDestroyed() && closeHandshakeReady) {
    event.preventDefault();
    requestClosePreparation();
    return;
  }
  stopCloudDropBridge();
});

app.on('will-quit', () => {
  if (quitTeardownStarted) return;
  quitTeardownStarted = true;
  stopCloudDropBridge();
  rejectPendingCloudDropBridgeEnqueues('Anwendung wird beendet');
  try { _activeMegaProxyTestController?.abort(); } catch {}
  _activeMegaProxyTestController = null;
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
  const pendingUpdateToLaunch = preparedUpdate && updateQuitPending && closeFlushApproved && !preparedUpdateLaunchStarted
    ? preparedUpdate
    : null;
  preparedUpdate = null;
  updateQuitPending = false;
  if (uploadManager) {
    try { uploadManager.cancel(); } catch {}
    try { uploadManager.dispose?.(); } catch {}
  }
  try { void destroySharedMegaProxyManager(); } catch {}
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
    await Promise.all([...cloudLogWrites]);
    const result = await cloudLogSync.backfill(_cachedUploadLogTarget?.path || getLogFilePath());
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

ipcMain.handle('save-config', async (_event, config) => {
  assertConfigWriteAllowed();
  if (config?.globalSettings && typeof config.globalSettings === 'object') {
    const webhookCheck = validateIncomingWebhookUrl(config.globalSettings);
    if (!webhookCheck.ok) {
      return { ok: false, error: webhookCheck.error };
    }
    const proxyCheck = validateIncomingMegaProxyReplacement(config.globalSettings.mega);
    if (!proxyCheck.ok) {
      return { ok: false, error: proxyCheck.error, code: proxyCheck.code, invalidCount: proxyCheck.invalidCount };
    }
  }
  let prevMega = null;
  let prevActiveHostersKey = '';
  try {
    prevActiveHostersKey = getCloudDropBridgeAvailableHosters(configStore.load()).join(',');
  } catch {}
  await configStore.save((current) => {
    const existingGlobal = current.globalSettings || {};
    prevMega = existingGlobal.mega ? { ...existingGlobal.mega } : null;
    const next = {};
    if (config?.hosters) next.hosters = config.hosters;
    if (config?.hosterSettings) next.hosterSettings = config.hosterSettings;
    if (config?.globalSettings && typeof config.globalSettings === 'object') {
      const currentFolderMonitor = existingGlobal.folderMonitor || {};
      const incomingFolderMonitor = config.globalSettings.folderMonitor || {};
      next.globalSettings = {
        ...existingGlobal,
        ...config.globalSettings,
        speedUnits: 'decimal',
        pendingQueue: existingGlobal.pendingQueue ?? null,
        uploadRecovery: existingGlobal.uploadRecovery ?? null,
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
  notifyUploadManagerMegaSettingsChanged(prevMega, nextGlobal);
  reconfigureCloudDropBridge();
  if (nextActiveHostersKey !== prevActiveHostersKey) {
    emitCloudDropBridgeHostersUpdated('accounts');
  }
  if (config && config.globalSettings) _invalidateLogSettings(nextGlobal);
  try {
    if (config && config.globalSettings && Object.prototype.hasOwnProperty.call(config.globalSettings, 'logVerbose')) {
      setLogVerbose(!!config.globalSettings.logVerbose);
    }
  } catch {}
  // If a batch is running and some accounts got marked failed before any
  // fallback existed, re-resolve now — the user may have just added one.
  // Without this re-probe, those accounts stay stuck with no override until
  // the app restarts, and every subsequent job wastes an attempt on them.
  if (uploadManager && typeof uploadManager.getFailedAccountKeys === 'function') {
    try {
      const cfg = configStore.load();
      const keys = uploadManager.getFailedAccountKeys();
      for (const key of keys) {
        const sep = key.indexOf(':');
        if (sep < 0) continue;
        const hoster = key.slice(0, sep);
        const failedAccountId = key.slice(sep + 1);
        const fallback = getNextFallbackAccount(cfg, hoster, failedAccountId);
        if (fallback) {
          rotLog(`main: config-updated → late fallback ${fallback.id} for ${hoster} (was stuck on ${failedAccountId})`);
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
  if (uploadManager && typeof uploadManager.updateAccountPools === 'function') {
    try {
      uploadManager.updateAccountPools(buildAccountPools(configStore.load()));
    } catch (err) {
      debugLog(`save-config pool refresh failed: ${err && err.message ? err.message : err}`);
    }
  }
  return true;
});

ipcMain.handle('get-statistics', async (_event, range) => {
  await statisticsReady;
  return uploadStatistics.snapshot(range);
});

ipcMain.handle('reset-statistics', async (_event, scope) => {
  assertConfigWriteAllowed();
  await statisticsReady;
  await uploadStatistics.reset(scope);
  return true;
});

ipcMain.handle('get-history', () => {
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
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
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

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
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
  const config = configStore.load();
  const hosters = payload && Array.isArray(payload.hosters) ? payload.hosters : [];
  const requestId = typeof payload?.requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(payload.requestId)
    ? payload.requestId
    : null;
  return runHosterHealthCheck(config, hosters, requestId ? (result) => {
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
  // Mirrors the per-hoster switch in runHosterHealthCheck so both code paths
  // (batch check by accountId and ephemeral validate) go through identical
  // checkers + timeout wrappers and surface identical result shapes.
  if (hoster === 'doodstream.com') {
    return withTimeout(checkDoodstreamHealth(hosterConfig, otp, options), HEALTH_CHECK_TIMEOUT, 'Doodstream-Check');
  }
  if (hoster === 'vidmoly.me') {
    return withTimeout(checkVidmolyHealth(hosterConfig), HEALTH_CHECK_TIMEOUT, 'Vidmoly-Check');
  }
  if (hoster === 'voe.sx') {
    return withTimeout(checkVoeHealth(hosterConfig), HEALTH_CHECK_TIMEOUT, 'VOE-Check');
  }
  if (hoster === 'byse.sx') {
    return withTimeout(checkByseHealth(hosterConfig), HEALTH_CHECK_TIMEOUT, 'Byse-Check');
  }
  if (hoster === 'clouddrop.cc') {
    return withTimeout(checkClouddropHealth(hosterConfig), HEALTH_CHECK_TIMEOUT, 'Clouddrop-Check');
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
  const result = await dialog.showOpenDialog(mainWindow, {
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
  const result = await dialog.showOpenDialog(mainWindow, {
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
  const result = await dialog.showOpenDialog(mainWindow, {
    defaultPath: await getUploadBrowseDirectory(),
    properties: ['openDirectory', 'multiSelections']
  });
  if (result.canceled || !result.filePaths.length) return null;
  await rememberUploadBrowseDirectory(result.filePaths[0], true);

  const files = [];
  for (const folder of result.filePaths) files.push(...await walkFolderAsync(folder));
  return files.length > 0 ? files : null;
});

ipcMain.handle('resolve-folder-files', async (_event, folderPath) => {
  return walkFolderAsync(folderPath);
});

ipcMain.handle('export-session-report', async (_event, format) => {
  if (!lastSessionSummary) return { ok: false, error: 'Für diese Sitzung liegt noch kein abgeschlossener Upload vor' };
  const normalizedFormat = String(format || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const report = buildSessionReport(lastSessionSummary);
  const datePrefix = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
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
            if (uploadManager === manager) { uploadManager = null; globalThis._mhuUploadManagerRef = null; }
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
      && (existingManager._acceptingAdditionalJobs === false || !existingManager.running);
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
  const files = payload && Array.isArray(payload.files) ? payload.files : [];
  const hosters = payload && Array.isArray(payload.hosters) ? payload.hosters : [];
  const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
  const isAutoRetry = !!(payload && payload.isAutoRetry);
  const sourceCleanupGroups = filterLocalSourceCleanupGroups(
    payload && Array.isArray(payload.sourceCleanupGroups) ? payload.sourceCleanupGroups : [],
    jobs
  );
  const batchPlan = summarizeBatchPlan({ files, hosters, jobs });

  // At 500+ jobs JSON.stringify blew up the debug log with MB-sized lines
  // per start-upload and added noticeable delay — log counts only.
  logMarker('BATCH START', batchPlan);
  debugLog(`start-upload: files=${batchPlan.fileCount}, hosters=${batchPlan.destinationCount}, jobs=${batchPlan.plannedUploadCount}`);

  const pick = makeAccountPicker(config);
  const tasks = jobs.length > 0
    ? buildUploadTasksFromJobs(config, jobs, pick)
    : buildUploadTasks(config, files, hosters, pick);
  persistRotation(pick);

  // Identify jobs that were skipped (no account/credentials)
  const taskJobIds = new Set(tasks.map(t => t.jobId).filter(Boolean));
  const skippedJobs = jobs.filter(j => j.id && !taskJobIds.has(j.id)).map(j => ({
    jobId: j.id,
    file: j.file,
    fileName: j.fileName || path.basename(j.file || ''),
    size: Number(j.bytesTotal) || 0,
    hoster: j.hoster,
    reason: 'Kein gültiger Account für diesen Hoster'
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

  const sharedMegaProxyManager = getOrCreateSharedMegaProxyManager(config.globalSettings?.mega);
  uploadManager = new UploadManager(config.hosterSettings || {}, config.globalSettings || {}, buildAccountPools(config), {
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
  globalThis._mhuUploadManagerRef = uploadManager;
  const _thisManager = uploadManager;
  await registerAutomationCompletionJobs(_thisManager, jobs);

  await appendUploadPlanAudit(batchPlan, 'start');
  if (isAutomationPaused()) {
    if (uploadManager === _thisManager) { uploadManager = null; globalThis._mhuUploadManagerRef = null; }
    return { error: 'Automatik ist pausiert' };
  }

  const recovery = {
    id: `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    startedAt: new Date().toISOString(),
    jobIds: tasks.map(task => task.jobId).filter(Boolean)
  };

  // Pre-resolve a fallback for every hoster that has one. Lets the upload
  // manager break out of the retry loop after a single generic failure and
  // try the alternate account immediately, instead of hammering a probably-
  // dead primary 5× before the account-failed event even fires. Doesn't
  // trigger pre-job-swap (which only fires when the current account is in
  // _failedAccounts), so jobs still start on the primary as expected.
  const hostersInBatch = new Set(tasks.map(t => t.hoster).filter(Boolean));
  for (const hoster of hostersInBatch) {
    const accounts = config.hosters && config.hosters[hoster];
    if (!Array.isArray(accounts) || accounts.length < 2) continue;
    const primary = accounts.find(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
    if (!primary) continue;
    const next = getNextFallbackAccount(config, hoster, primary.id);
    if (next) {
      _sessionAccountOverrides.set(hoster, next);
      rotLog(`main: pre-resolved fallback for ${hoster} → ${next.id} (primary ${primary.id} will try acc2 on first failure)`);
    }
  }

  // Fresh collector for this new batch — old entries from the previous
  // batch's jobs are dropped (user's signal for "fresh log" is starting a
  // new upload; addJobs during a running batch keeps them).
  _jobLogCollector.clear();

  const _loggedLinkJobIds = new Set();
  let earlySourceCleanup = null;
  const sourceCleanup = createSourceFileCleanup({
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
      if (configStore.getGlobalSetting('deleteSourceAfterSuccessfulUpload') !== true) return null;
      const durableJobIds = new Set(_loggedLinkJobIds);
      await _thisManager._automationCompletionWriter?.flush();
      if (!(await flushUploadLogDurably())) return null;
      if (!_flushProgressToRendererNow()) return null;
      const queuePersisted = await requestQueuePersist();
      return { queuePersisted, isDurable: (job) => durableJobIds.has(job.jobId) };
    },
    onError: (error) => debugLog(`source-cleanup per file skipped: ${error && error.message ? error.message : error}`)
  });
  let sourceCleanupFingerprints;
  try {
    sourceCleanupFingerprints = await sourceCleanup.registerGroups(sourceCleanupGroups);
  } catch (error) {
    if (uploadManager === _thisManager) {
      uploadManager = null;
      globalThis._mhuUploadManagerRef = null;
    }
    return { error: `Quelldatei-Schutz konnte nicht vorbereitet werden: ${error.message}` };
  }
  if (isAutomationPaused()) {
    if (uploadManager === _thisManager) { uploadManager = null; globalThis._mhuUploadManagerRef = null; }
    try { await configStore.saveUploadRecovery(null); } catch (error) { debugLog(`upload recovery state could not be cleared after automation pause: ${error.message}`); }
    return { error: 'Automatik ist pausiert' };
  }
  for (const skipped of skippedJobs) sourceCleanup.markSkipped(skipped.jobId);
  _thisManager.sourceFileCleanup = sourceCleanup;
  const _producerTracker = trackUploadProducer(_thisManager);

  const _progressByJob = new Map();
  const _progressTerminalQueue = [];
  let _progressFlushTimer = null;
  const PROGRESS_BATCH_INTERVAL_MS = 200;
  function _scheduleProgressFlush() {
    if (_progressFlushTimer) return;
    _progressFlushTimer = setTimeout(() => {
      _progressFlushTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) {
        _progressByJob.clear();
        _progressTerminalQueue.length = 0;
        return;
      }
      const batch = _progressTerminalQueue.splice(0);
      for (const v of _progressByJob.values()) batch.push(v);
      _progressByJob.clear();
      if (batch.length) safeSend('upload-progress-batch', batch);
    }, PROGRESS_BATCH_INTERVAL_MS);
  }

  function _flushProgressToRendererNow() {
    if (_progressFlushTimer) {
      clearTimeout(_progressFlushTimer);
      _progressFlushTimer = null;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const batch = _progressTerminalQueue.splice(0);
    for (const value of _progressByJob.values()) batch.push(value);
    _progressByJob.clear();
    if (batch.length) safeSend('upload-progress-batch', batch);
    return true;
  }

  function _queueProgressForRenderer(data) {
    const isTerminal = data.status === 'done' || data.status === 'error' || data.status === 'aborted' || data.status === 'skipped';
    if (isTerminal) {
      if (data.jobId) _progressByJob.delete(data.jobId);
      _progressTerminalQueue.push(data);
    } else if (data.jobId) {
      _progressByJob.set(data.jobId, data);
    } else {
      _progressTerminalQueue.push(data);
    }
    _scheduleProgressFlush();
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
    onError: error => debugLog(`automation completion ledger failed: ${error.message}`)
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
          if (data.jobId) _loggedLinkJobIds.add(data.jobId);
        } else {
          debugLog(`upload-log: skip ${data.fileName} @ ${data.hoster} (logToFile disabled for hoster)`);
        }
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
    if (!event || !event.sourceCleanupToken || String(event.file || '').startsWith('mega://')) return;
    sourceCleanup.settle(event);
  });

  uploadManager.on('account-paused', ({ hoster, accountId, mode }) => {
    const record = _accountCooldowns.markFailure({ hoster, accountId, mode });
    if (record) rotLog(`main: account-paused ${hoster} ${accountId} mode=${record.mode} failures=${record.failures} until=${record.pausedUntil || 'manual'}`);
  });

  uploadManager.on('account-succeeded', ({ hoster, accountId }) => {
    if (_accountCooldowns.markSuccess(hoster, accountId)) rotLog(`main: account-pause reset after success ${hoster} ${accountId}`);
  });

  uploadManager.on('account-failed', ({ hoster, accountId }) => {
    const cfg = configStore.load();
    const fallback = getNextFallbackAccount(cfg, hoster, accountId);
    if (fallback) {
      rotLog(`main: account-failed ${hoster} ${accountId} → resolved fallback ${fallback.id}`);
      uploadManager.switchAccount(hoster, fallback);
      _sessionAccountOverrides.set(hoster, fallback);
      safeSend('account-switched', { hoster, fromAccountId: accountId, toAccountId: fallback.id });
    } else {
      rotLog(`main: account-failed ${hoster} ${accountId} → NO fallback available (end of chain)`);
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
          return `${k}=${sv}`;
        })
        .join(' ');
      rotLog(`[${event}] ${pairs}`, ts);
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
    if (_progressFlushTimer) {
      clearTimeout(_progressFlushTimer);
      _progressFlushTimer = null;
    }
    const finalProgressBatch = _progressTerminalQueue.splice(0);
    for (const value of _progressByJob.values()) finalProgressBatch.push(value);
    _progressByJob.clear();
    if (finalProgressBatch.length) safeSend('upload-progress-batch', finalProgressBatch);
    const queuePersisted = await requestUploadFinalization(summary, !automationCompletionsPersisted);
    const finalizationPersisted = queuePersisted && automationCompletionsPersisted;
    if (finalizationPersisted) {
      try { await configStore.saveUploadRecovery(null); } catch (error) { debugLog(`upload recovery state could not be cleared: ${error.message}`); }
    }
    if (!finalizationPersisted) debugLog('upload finalization blocked: queue or automation completion evidence was not persisted');
    await earlySourceCleanup.close();
    await sourceCleanup.finishBatch({ historyPersisted, queuePersisted: finalizationPersisted });
    _producerTracker.finish();

    if (uploadManager === _thisManager) {
      uploadManager = null;
      globalThis._mhuUploadManagerRef = null;
      try { _thisManager.dispose?.(); } catch {}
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

    if (shutdownMode !== 'nothing' && webhookPromise) {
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

    handleShutdownAfterFinish();
  });

  const startResult = await startPreparedUploadBatch({
    manager: _thisManager,
    tasks,
    producerTracker: _producerTracker,
    recovery,
    isAutoRetry
  });
  if (!startResult.started) return startResult;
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

ipcMain.handle('add-jobs-to-batch', async (_event, payload) => {
  if (mcpUpdate.blocksTransfers() && !mcpUpdateResuming) return { error: 'MCP-Update wird vorbereitet' };
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  if (closeFlushRequested) return { error: 'Die Anwendung wird gerade beendet' };
  if (!uploadManager || !uploadManager.running) {
    return { error: 'Kein Upload aktiv' };
  }
  const batchManager = uploadManager;
  if (batchManager.isStoppingAfterActive()) {
    return { error: 'Warteschlange angehalten' };
  }
  const config = configStore.load();
  const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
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
    .map(j => ({ jobId: j.id, hoster: j.hoster, reason: 'Kein gültiger Account für diesen Hoster' }));
  const sourceCleanupFingerprints = batchManager.sourceFileCleanup
    ? await batchManager.sourceFileCleanup.registerGroups(sourceCleanupGroups)
    : {};
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  if (uploadManager !== batchManager || !batchManager.running) {
    return { error: 'Kein Upload aktiv' };
  }
  if (batchManager.isStoppingAfterActive()) {
    return { error: 'Warteschlange angehalten' };
  }
  if (batchManager.sourceFileCleanup) {
    for (const skipped of skippedJobs) batchManager.sourceFileCleanup.markSkipped(skipped.jobId);
  }

  if (tasks.length === 0) {
    debugLog(`add-jobs-to-batch: 0 tasks built (${skippedJobs.length} skipped: no account)`);
    if (jobs.length > 0) await appendUploadPlanAudit(summarizeBatchPlan({ jobs }), 'add');
    return { added: 0, skippedJobs, alreadyInBatchJobIds: [], sourceCleanupFingerprints };
  }

  await registerAutomationCompletionJobs(batchManager, jobs);
  batchManager.updateAccountPools(buildAccountPools(config));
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
    if (sessionOverride && !_accountCooldowns.isExcluded(hoster, sessionOverride.id)) {
      batchManager.switchAccount(hoster, sessionOverride);
      continue;
    }
    const accounts = config.hosters && config.hosters[hoster];
    if (!Array.isArray(accounts) || accounts.length < 2) continue;
    const primary = accounts.find(a => a && a.enabled !== false && hosterAccountHasCreds(hoster, a));
    if (!primary) continue;
    const next = getNextFallbackAccount(config, hoster, primary.id);
    if (next) {
      _sessionAccountOverrides.set(hoster, next);
      batchManager.switchAccount(hoster, next);
      rotLog(`main: pre-resolved fallback for ${hoster} (add-jobs-to-batch) -> ${next.id}`);
    }
  }
  const addResult = batchManager.addJobs(tasks);
  if (addResult && addResult.rejected === 'batch-ending') {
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
  rotLog(`session-failed: manual reset ${key} (was set: ${removed})`);
  return { ok: true, removed };
});

ipcMain.handle('reset-all-session-failed-accounts', () => {
  const count = _accountCooldowns.clear();
  clearByseStorageCache();
  clearVoeStorageCache();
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
  const target = (typeof payload === 'string' ? payload : (payload && payload.url) || '').trim();
  const mention = (payload && typeof payload === 'object' && payload.mention) || '';
  const validated = _validateWebhookTargetUrl(target);
  if (!validated || !validated.ok || typeof validated.url !== 'string') {
    return { ok: false, error: (validated && validated.error) || 'Ungültige Webhook-URL' };
  }
  try {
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
      timestamp: new Date().toISOString()
    });
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      redirect: 'manual',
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
    const res = await dialog.showSaveDialog(mainWindow || undefined, {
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
        { label: 'crash.log', path: path.join(paths.logDir || path.dirname(paths.debug), 'crash.log'), maxBytes: 1 * 1024 * 1024 },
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
      const existingMega = configStore.load().globalSettings?.mega;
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
  if (password !== undefined && (password.length < 8 || password.length > 1024)) {
    throw new Error('Das Backup-Passwort muss zwischen 8 und 1024 Zeichen lang sein');
  }
  const _bd = new Date();
  const _bdate = `${String(_bd.getDate()).padStart(2, '0')}-${String(_bd.getMonth() + 1).padStart(2, '0')}-${_bd.getFullYear()}`;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: shellText('Backup exportieren', 'Export backup'),
    defaultPath: `${_bdate}-multihoster-backup.mhu`,
    filters: [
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
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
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
  if (!normalizedHoster || normalizedHoster === 'clouddrop.cc') return;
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

async function _scanOwnUploadLog() {
  const entries = new Map();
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
        if (directoryEntries > 50000) throw new Error('Upload-Log-Verzeichnis enthält zu viele Einträge');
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
  if (logFiles.size > 256) throw new Error('Zu viele verwaltete Upload-Logs');

  let expectedBytes = 0;
  let actualBytes = 0;
  for (const logPath of [...logFiles].sort()) {
    try {
      if (typeof fs.promises.stat === 'function') {
        const stat = await fs.promises.stat(logPath);
        expectedBytes += Number(stat.size) || 0;
        if (expectedBytes > 256 * 1024 * 1024) throw new Error('Upload-Logs überschreiten das Leselimit');
      }
      for await (const parsed of iterateUploadLogEntries(logPath, {
        maxBytes: 256 * 1024 * 1024,
        onBytes(bytes) {
          actualBytes += bytes;
          if (actualBytes > 256 * 1024 * 1024) throw new Error('Upload-Logs überschreiten das Leselimit');
        }
      })) {
        if (parsed.confirmed !== true) continue;
        const key = `${parsed.hoster.toLowerCase()}\u0000${parsed.fileName.toLowerCase()}`;
        const previous = entries.get(key);
        const timestamp = Number.isFinite(parsed.ts) ? parsed.ts : -Infinity;
        const previousTimestamp = Number.isFinite(previous?.ts) ? previous.ts : -Infinity;
        if (!previous || timestamp >= previousTimestamp) entries.set(key, parsed);
        if (entries.size > 250000) throw new Error('Upload-Log enthält zu viele eindeutige Einträge');
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  return [...entries.values()];
}

async function _getCachedOwnUploadLog() {
  const now = Date.now();
  if (_uploadLogEvidenceCache?.expiresAt > now) return _uploadLogEvidenceCache.entries;
  const generation = _uploadLogEvidenceGeneration;
  if (_uploadLogEvidenceInFlight?.generation === generation) return _uploadLogEvidenceInFlight.promise;
  const pending = _scanOwnUploadLog().then(entries => {
    if (generation === _uploadLogEvidenceGeneration) {
      _uploadLogEvidenceCache = { entries, expiresAt: Date.now() + 5000 };
    }
    return entries;
  });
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
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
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
  const readline = require('node:readline');
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const entries = [];
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parts = trimmed.split('|');
      if (parts.length >= 5) {
        const hoster = (parts[1] || '').trim();
        const fileName = (parts[4] || '').trim();
        if (hoster && fileName) entries.push({ hoster, fileName });
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { entries, path: filePath };
});

ipcMain.handle('copy-to-clipboard', async (_event, text) => {
  await clipboard.writeText(text);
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
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && Number.isSafeInteger(id)) runtimePerformance.rendererReply(id);
});

ipcMain.on('app:close-handshake-ready', (event) => {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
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
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && Number.isSafeInteger(generation) && generation === folderMonitorRendererGeneration) {
    folderMonitorRendererReadyGeneration = generation;
    releaseFolderMonitorStartupReconcile();
  }
});

ipcMain.on('app:close-preparation-started', (event, attempt) => {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && isClosePreparationActive(attempt)) {
    armCloseFlushTimer(attempt, CLOSE_RENDERER_FLUSH_TIMEOUT_MS);
  }
});

ipcMain.handle('app:finish-close', async (event, payload = true) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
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
    if (!acquireCloseQuiesce(attempt)) return false;
    await waitForCloseOperation(waitForConfigStoreWrites(), CLOSE_STORAGE_TIMEOUT_MS);
    await waitForCloseOperation(cloudLogSync.close(), CLOSE_STORAGE_TIMEOUT_MS);
    await waitForCloseOperation(drainRuntimeLogs(), CLOSE_STORAGE_TIMEOUT_MS);
    if (!isClosePreparationActive(attempt)) return false;
    if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'pendingQueue')) {
      await waitForCloseOperation(configStore.savePendingQueue(payload.pendingQueue, { allowDuringQuiesce: true }), CLOSE_STORAGE_TIMEOUT_MS);
    }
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

// --- Hoster settings ---
ipcMain.handle('get-hoster-settings', () => {
  const config = configStore.load();
  return config.hosterSettings || {};
});

ipcMain.handle('save-hoster-settings', async (_event, hosterSettings) => {
  assertConfigWriteAllowed();
  await configStore.save({ hosterSettings });
  if (uploadManager) {
    try { uploadManager.updateSettings(hosterSettings, null); } catch (error) { debugLog(`hoster settings runtime update failed: ${error.message}`); }
  }
  return true;
});

// --- Global settings ---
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
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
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
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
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
  const skipDuplicateScan = opts.skipDuplicateScan === true;
  const concurrency = Number.isFinite(Number(opts.concurrency)) ? Number(opts.concurrency) : 6;
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 15000;
  const parsed = parseMegaUrls(String(rawText || ''));
  if (parsed.length === 0) {
    return { ok: true, files: [], errors: [], linkCount: 0 };
  }
  debugLog(`mega-resolve-links: resolving ${parsed.length} link(s): ${parsed.slice(0, 5).map(p => redactMegaUrl(p.redactedUrl || p.rawUrl)).join(', ')}`);
  const metaResult = await resolveMegaMetadata(parsed, { bestEffort, concurrency, timeoutMs });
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
    const duplicateHosters = dupMap && dupMap.has(lowerName) ? [...dupMap.get(lowerName)] : [];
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
  const rawText = typeof payload === 'string' ? payload : String(payload?.rawText || '');
  return resolveMegaLinksForImport(rawText);
});

ipcMain.handle('save-pending-queue', async (_event, pendingQueue) => {
  await configStore.savePendingQueue(pendingQueue);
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
  if (!value) return;
  let candidate = path.resolve(value);
  let isTarget = true;
  while (true) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (isTarget ? !stat.isFile() : !stat.isDirectory()) {
        throw new Error(shellText('Upload-Log-Pfad ungültig: Datei und Ordner verwechselt.', 'Invalid upload log path: file and directory do not match.'));
      }
      return;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return;
    candidate = parent;
    isTarget = false;
  }
}

ipcMain.handle('save-global-settings', async (_event, globalSettings) => {
  assertConfigWriteAllowed();
  const incomingSnapshot = globalSettings && typeof globalSettings === 'object' ? globalSettings : {};
  const webhookCheck = validateIncomingWebhookUrl(incomingSnapshot);
  if (!webhookCheck.ok) {
    return { ok: false, error: webhookCheck.error };
  }
  const proxyCheck = validateIncomingMegaProxyReplacement(incomingSnapshot.mega);
  if (!proxyCheck.ok) {
    return { ok: false, error: proxyCheck.error, code: proxyCheck.code, invalidCount: proxyCheck.invalidCount };
  }
  const initialLogPath = String(configStore.getGlobalSetting('logFilePath') || '').trim();
  if (String(globalSettings?.logFilePath || '').trim() !== initialLogPath) {
    await validateUploadLogPath(globalSettings?.logFilePath);
  }
  let prevMega = null;
  await configStore.updateGlobalSettings((currentGlobalSettings) => {
    prevMega = currentGlobalSettings.mega ? { ...currentGlobalSettings.mega } : null;
    const currentFolderMonitor = currentGlobalSettings.folderMonitor || {};
    const incomingFolderMonitor = incomingSnapshot.folderMonitor || {};
    const preparedMega = prepareIncomingMegaSettings(incomingSnapshot.mega, currentGlobalSettings.mega);
    const nextMega = configStore._normalizeMegaSettings(preparedMega, currentGlobalSettings.mega);
    return {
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
  });
  const nextGlobal = configStore.load().globalSettings;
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
    const isAlive = (pid) => {
      try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
    };
    const orphans = selectOrphanTmps(fs.readdirSync(dir), {
      baseName: path.basename(configStore.filePath),
      currentPid: process.pid,
      isAlive
    });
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
  const settings = configStore.load().globalSettings?.folderMonitor || {};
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

function bindFolderMonitorEvents(settings) {
  folderMonitor.removeAllListeners();
  folderMonitor.on('new-files', (files) => {
    debugLog(`folder-monitor: ${files.length} new file(s)`);
    safeSend('folder-monitor:new-files', files);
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
    const persisted = configStore.load().globalSettings?.folderMonitor || {};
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
  return configStore.loadAutomationCompletions();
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
      const latest = configStore.load();
      const settings = latest.globalSettings?.folderMonitor || {};
      await configStore.saveFolderMonitorRuntimeState({ ...settings, paused: true, pausedAt: intent.pausedAt });
      monitorError = await stopped;
    });
    return publishAutomationStatus(monitorError ? { monitorError } : null, generation);
  });
});

ipcMain.handle('automation:resume', () => enqueueAutomationLifecycle(async generation => {
  const pauseIntent = automationPauseIntent;
  let result;
  await withAutomationStatusSuppressed(async () => {
    const latest = configStore.load();
    const settings = latest.globalSettings?.folderMonitor || {};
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
}));

ipcMain.handle('folder-monitor:test-scan', () => {
  return folderMonitor.testScan(configStore.load().globalSettings?.folderMonitor || {});
});

ipcMain.handle('folder-monitor:reconcile', () => {
  if (isAutomationPaused()) {
    return { error: 'Automatik ist pausiert' };
  }
  return folderMonitor.scan({ emitFiles: true, trigger: 'manual' });
});

ipcMain.handle('folder-monitor:select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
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
  if (args?.enabled && (args.capabilities?.includes('secrets') || (args.capabilities?.includes('full_access') && !mcpService.capabilities().includes('full_access')) || (args.capabilities?.includes('updates') && !mcpService.capabilities().includes('updates')) || !mcpService.active)) {
    const result = await dialog.showMessageBox(mainWindow, { type: 'warning', title: 'MCP-Zugriff / MCP access', message: 'MCP-Zugriff mit diesen Berechtigungen aktivieren? / Enable MCP with these capabilities?',
      detail: String(args.capabilities?.join(', ') || '').slice(0, 100), buttons: ['Abbrechen / Cancel', 'Aktivieren / Enable'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return mcpService.state();
  }
  return mcpService.configure(args);
});
ipcMain.handle('mcp:rotate', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService) throw new Error('MCP_ACCESS_DENIED');
  const result = await dialog.showMessageBox(mainWindow, { type: 'warning', message: shellText('MCP-Zugang erneuern? Der bisherige Code wird ungültig.', 'Rotate MCP access? The previous code becomes invalid.'), buttons: ['Abbrechen / Cancel', 'Erneuern / Rotate'], defaultId: 0, cancelId: 0, noLink: true });
  return result.response === 1 ? mcpService.rotate() : mcpService.state();
});
ipcMain.handle('mcp:copy-code', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService?.active) throw new Error('MCP_ACCESS_DENIED');
  await clipboard.writeText(mcpService.store.code());
  return true;
});
ipcMain.handle('mcp:add-grant', async event => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService) throw new Error('MCP_ACCESS_DENIED');
  const chosen = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  return chosen.canceled ? mcpService.state() : mcpService.addGrant(chosen.filePaths[0]);
});
ipcMain.handle('mcp:update-grant', async (event, args) => {
  if (!isTrustedOnlineBackupIpcEvent(event) || !mcpService || typeof args?.id !== 'string' || typeof args.remove !== 'boolean' || typeof args.readOnly !== 'boolean'
    || (args.allowTransfer !== undefined && typeof args.allowTransfer !== 'boolean')) throw new Error('MCP_ACCESS_DENIED');
  const grant = mcpService.store.value.grants.find(item => item.id === args.id);
  if (!grant) throw new Error('MCP_ACCESS_DENIED');
  if (!args.remove && !args.readOnly && grant.readOnly !== false) {
    const result = await dialog.showMessageBox(mainWindow, { type: 'warning', message: shellText('Dateien in diesem Ordner per MCP löschen dürfen?', 'Allow MCP file deletion in this directory?'), detail: grant.path,
      buttons: ['Abbrechen / Cancel', 'Erlauben / Allow'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response !== 1) return mcpService.state();
  }
  if (!args.remove && args.allowTransfer === true && grant.allowTransfer !== true) {
    const result = await dialog.showMessageBox(mainWindow, { type: 'warning', message: shellText('Dateiinhalte aus diesem Ordner per MCP übertragen dürfen?', 'Allow MCP to transfer file contents from this directory?'),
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

// --- Drop Target Window ---
function createDropTargetWindow() {
  if (dropTargetWindow && !dropTargetWindow.isDestroyed()) return;
  const { screen } = require('electron');
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  dropTargetWindow = new BrowserWindow({
    width: 120,
    height: 120,
    x: width - 140,
    y: height - 140,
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

ipcMain.on('drop-target:files', (event, paths) => {
  if (!dropTargetWindow || dropTargetWindow.isDestroyed() || event.sender !== dropTargetWindow.webContents) return;
  if (!Array.isArray(paths)) return;
  const sanitized = paths.filter(p => typeof p === 'string' && p.trim().length > 0);
  if (sanitized.length === 0) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
      mainWindow.show();
      mainWindow.focus();
    }
    safeSend('drop-target:files', sanitized);
  }
});

// --- Shutdown after finish ---
let shutdownMode = 'nothing';
let shutdownTimer = null;

ipcMain.handle('set-shutdown-after-finish', (_event, mode) => {
  shutdownMode = mode || 'nothing';
  // Cancel active countdown if mode changed to 'nothing'
  if (shutdownMode === 'nothing' && shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
  return true;
});

ipcMain.handle('get-shutdown-after-finish', () => {
  return shutdownMode;
});

ipcMain.handle('cancel-shutdown', () => {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
  shutdownMode = 'nothing';
  return true;
});

function handleShutdownAfterFinish() {
  if (mcpUpdate.blocksTransfers()) return;
  if (shutdownMode === 'nothing') return;

  const { exec } = require('child_process');

  // Notify renderer
  safeSend('shutdown-countdown', { mode: shutdownMode, seconds: 60 });

  // Clear any previous countdown to prevent orphaned timers
  if (shutdownTimer) clearTimeout(shutdownTimer);

  shutdownTimer = setTimeout(() => {
    // Read current mode at execution time (not captured at scheduling time)
    if (shutdownMode === 'shutdown') {
      exec('shutdown /s /t 0', (err) => { if (err) debugLog(`shutdown failed: ${err.message}`); });
    } else if (shutdownMode === 'restart') {
      exec('shutdown /r /t 0', (err) => { if (err) debugLog(`restart failed: ${err.message}`); });
    } else if (shutdownMode === 'sleep') {
      exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', (err) => { if (err) debugLog(`sleep failed: ${err.message}`); });
    }
    // else: mode was changed to 'nothing' during countdown — do nothing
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
