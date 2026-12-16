const { contextBridge, ipcRenderer, webUtils } = require('electron');
ipcRenderer.on('performance:ping', (_event, id) => {
  if (Number.isSafeInteger(id)) ipcRenderer.send('performance:pong', id);
});

const reportStartupPhase = phase => ipcRenderer.send('app:startup-phase', phase);
reportStartupPhase('preload-started');
window.addEventListener('DOMContentLoaded', () => reportStartupPhase('dom-ready'), { once: true });
window.addEventListener('load', () => reportStartupPhase('page-loaded'), { once: true });
window.addEventListener('error', event => reportStartupPhase(event.target === window ? 'renderer-error' : 'resource-error'), true);
window.addEventListener('unhandledrejection', () => reportStartupPhase('renderer-rejection'));

let folderMonitorCandidateListenerReady = false;
let folderMonitorRendererGeneration = null;
let folderMonitorReadySentGeneration = null;

function signalFolderMonitorReady() {
  if (!folderMonitorCandidateListenerReady || !Number.isSafeInteger(folderMonitorRendererGeneration) || folderMonitorRendererGeneration <= 0 || folderMonitorReadySentGeneration === folderMonitorRendererGeneration) return false;
  folderMonitorReadySentGeneration = folderMonitorRendererGeneration;
  ipcRenderer.send('folder-monitor:renderer-ready', folderMonitorRendererGeneration);
  return true;
}

ipcRenderer.on('folder-monitor:renderer-generation', (_event, generation) => {
  if (!Number.isSafeInteger(generation) || generation <= 0 || (folderMonitorRendererGeneration !== null && generation <= folderMonitorRendererGeneration)) return;
  folderMonitorRendererGeneration = generation;
  signalFolderMonitorReady();
});

contextBridge.exposeInMainWorld('api', {
  getStatistics: range => ipcRenderer.invoke('get-statistics', range),
  resetStatistics: scope => ipcRenderer.invoke('reset-statistics', scope),
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  mcpConfigure: args => ipcRenderer.invoke('mcp:configure', args),
  mcpRotate: () => ipcRenderer.invoke('mcp:rotate'),
  mcpCopyCode: () => ipcRenderer.invoke('mcp:copy-code'),
  mcpAddGrant: () => ipcRenderer.invoke('mcp:add-grant'),
  mcpUpdateGrant: args => ipcRenderer.invoke('mcp:update-grant', args),
  mcpCheck: id => ipcRenderer.invoke('mcp:check', id),
  mcpReply: reply => ipcRenderer.send('mcp:reply', reply),
  onMcpAction: callback => ipcRenderer.on('mcp:action', (_event, value) => callback(value)),
  onMcpCancel: callback => ipcRenderer.on('mcp:cancel', (_event, value) => callback(value)),
  onMcpStatus: callback => ipcRenderer.on('mcp:status', (_event, value) => callback(value)),
  reportStartupPhase,
  // Config
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  getHistory: () => ipcRenderer.invoke('get-history'),
  getHistorySnapshot: revision => ipcRenderer.invoke('get-history', { revision }),
  clearHistory: () => ipcRenderer.invoke('clear-history'),
  pruneHistory: (retention, opts) => ipcRenderer.invoke('prune-history', { retention, dryRun: !!(opts && opts.dryRun) }),
  exportHistory: (format) => ipcRenderer.invoke('export-history', format),
  exportSessionReport: (format) => ipcRenderer.invoke('export-session-report', format),
  saveTextFile: (defaultName, content, filters) => ipcRenderer.invoke('save-text-file', defaultName, content, filters),

  // Hoster settings
  getHosterSettings: () => ipcRenderer.invoke('get-hoster-settings'),
  saveHosterSettings: (settings) => ipcRenderer.invoke('save-hoster-settings', settings),

  // Global settings
  getGlobalSettings: () => ipcRenderer.invoke('get-global-settings'),
  saveGlobalSettings: (settings) => ipcRenderer.invoke('save-global-settings', settings),
  getMegaSettings: () => ipcRenderer.invoke('get-mega-settings'),
  saveMegaSettings: (settings) => ipcRenderer.invoke('save-mega-settings', settings),
  importMegaProxyFile: () => ipcRenderer.invoke('import-mega-proxy-file'),
  importMddProxyList: (opts) => ipcRenderer.invoke('import-mdd-proxy-list', opts),
  testMegaProxies: (opts) => ipcRenderer.invoke('test-mega-proxies', opts),
  cancelMegaProxyTest: () => ipcRenderer.invoke('cancel-mega-proxy-test'),
  megaResolveLinks: (payload) => ipcRenderer.invoke('mega-resolve-links', payload),
  cancelMegaResolveLinks: () => ipcRenderer.invoke('mega-cancel-resolve-links'),
  megaSelectLinkFile: () => ipcRenderer.invoke('mega-select-link-file'),
  savePendingQueue: (pendingQueue) => ipcRenderer.invoke('save-pending-queue', pendingQueue),
  finishClosePreparation: (payload = true) => ipcRenderer.invoke('app:finish-close', payload),
  onPrepareClose: (callback) => {
    ipcRenderer.on('app:prepare-close', (_event, attempt) => {
      ipcRenderer.send('app:close-preparation-started', attempt);
      callback(attempt);
    });
  },
  signalCloseHandshakeReady: () => ipcRenderer.send('app:close-handshake-ready'),

  // Always on top
  setAlwaysOnTop: (value) => ipcRenderer.invoke('set-always-on-top', value),
  getAlwaysOnTop: () => ipcRenderer.invoke('get-always-on-top'),

  // Shutdown after finish
  setShutdownAfterFinish: (mode) => ipcRenderer.invoke('set-shutdown-after-finish', mode),
  getShutdownAfterFinish: () => ipcRenderer.invoke('get-shutdown-after-finish'),
  cancelShutdown: () => ipcRenderer.invoke('cancel-shutdown'),

  // File selection
  selectFiles: () => ipcRenderer.invoke('select-files'),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectFolderWithSizes: () => ipcRenderer.invoke('select-folder-with-sizes'),
  resolveFolderFiles: (folderPath) => ipcRenderer.invoke('resolve-folder-files', folderPath),
  getFileSizes: (paths) => ipcRenderer.invoke('get-file-sizes', paths),
  inspectImportFiles: (entries, existingPaths) => ipcRenderer.invoke('inspect-import-files', { entries, existingPaths }),

  // Upload control
  startUpload: (payload) => ipcRenderer.invoke('start-upload', payload),
  cancelUpload: () => ipcRenderer.invoke('cancel-upload'),
  cancelSelectedJobs: (jobIds) => ipcRenderer.invoke('cancel-selected-jobs', jobIds),
  addJobsToBatch: (payload) => ipcRenderer.invoke('add-jobs-to-batch', payload),
  completeUploadFinalization: (payload) => ipcRenderer.invoke('complete-upload-finalization', payload),
  completeQueuePersist: (payload) => ipcRenderer.invoke('complete-queue-persist', payload),
  finishAfterActive: () => ipcRenderer.invoke('finish-after-active'),
  runHealthCheck: (payload) => ipcRenderer.invoke('run-health-check', payload),
  onHealthCheckResult: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('health-check:result', listener);
    return () => ipcRenderer.removeListener('health-check:result', listener);
  },
  validateCredentials: (payload) => ipcRenderer.invoke('validate-credentials', payload),

  // Log import
  readOwnUploadLog: () => ipcRenderer.invoke('read-own-upload-log'),
  importUploadLog: () => ipcRenderer.invoke('import-upload-log'),
  getCloudLogStatus: () => ipcRenderer.invoke('cloud-log:status'),
  configureCloudLog: (settings) => ipcRenderer.invoke('cloud-log:configure', settings),
  backfillCloudLog: () => ipcRenderer.invoke('cloud-log:backfill'),
  onCloudLogStatus: callback => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('cloud-log:status', listener);
    return () => ipcRenderer.removeListener('cloud-log:status', listener);
  },
  getCloudDropBridgeStatus: () => ipcRenderer.invoke('clouddrop-bridge:status'),
  setCloudDropBridgeHosters: (hosters) => ipcRenderer.invoke('clouddrop-bridge:set-hosters', hosters),
  testCloudDropBridge: (override) => ipcRenderer.invoke('clouddrop-bridge:test', override),
  onCloudDropBridgeStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('clouddrop-bridge:status', listener);
    return () => ipcRenderer.removeListener('clouddrop-bridge:status', listener);
  },
  onCloudDropBridgeHostersUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('clouddrop-bridge:hosters-updated', listener);
    return () => ipcRenderer.removeListener('clouddrop-bridge:hosters-updated', listener);
  },
  onCloudDropBridgeEnqueue: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('clouddrop-bridge:enqueue', listener);
    return () => ipcRenderer.removeListener('clouddrop-bridge:enqueue', listener);
  },
  onCloudDropBridgeNotice: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('clouddrop-bridge:notice', listener);
    return () => ipcRenderer.removeListener('clouddrop-bridge:notice', listener);
  },
  replyCloudDropBridgeEnqueue: (requestId, result) => ipcRenderer.send('clouddrop-bridge:enqueue-reply', { requestId, ...(result && typeof result === 'object' ? result : {}) }),

  // Clipboard
  copyToClipboard: (text) => ipcRenderer.invoke('copy-to-clipboard', text),

  // Updates
  checkForUpdate: (options = {}) => ipcRenderer.invoke('app:check-updates', { forceRefresh: options && options.forceRefresh === true }),
  installUpdate: () => ipcRenderer.invoke('app:install-update'),
  abortUpdate: () => ipcRenderer.invoke('app:abort-update'),
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  restartApp: () => ipcRenderer.invoke('app:restart'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  onUpdateAvailable: (callback) => {
    ipcRenderer.on('app:update-available', (_event, data) => callback(data));
  },
  onUpdateProgress: (callback) => {
    ipcRenderer.on('app:update-progress', (_event, data) => callback(data));
  },

  // Backup
  exportBackup: (options) => ipcRenderer.invoke('export-backup', options),
  importBackup: (legacyPassword) => ipcRenderer.invoke('import-backup', legacyPassword),
  listManagedOnlineBackups: () => ipcRenderer.invoke('online-backup:list-managed'),
  createManagedOnlineBackup: (retention) => ipcRenderer.invoke('online-backup:create-managed', retention),
  copyManagedOnlineBackup: (id) => ipcRenderer.invoke('online-backup:copy-managed', id),
  deleteManagedOnlineBackup: (id) => ipcRenderer.invoke('online-backup:delete-managed', id),
  restoreOnlineBackup: (key) => ipcRenderer.invoke('online-backup:restore', key),

  // Folder Monitor
  folderMonitorStart: (settings) => ipcRenderer.invoke('folder-monitor:start', settings),
  folderMonitorStop: () => ipcRenderer.invoke('folder-monitor:stop'),
  folderMonitorStatus: () => ipcRenderer.invoke('folder-monitor:status'),
  folderMonitorSelectFolder: () => ipcRenderer.invoke('folder-monitor:select-folder'),
  folderMonitorTestScan: () => ipcRenderer.invoke('folder-monitor:test-scan'),
  folderMonitorReconcile: () => ipcRenderer.invoke('folder-monitor:reconcile'),
  automationGetStatus: () => ipcRenderer.invoke('automation:get-status'),
  getAutomationCompletions: () => ipcRenderer.invoke('automation:get-completions'),
  recordAutomationCompletions: (entries) => ipcRenderer.invoke('automation:record-completions', entries),
  getAutomationDismissals: () => ipcRenderer.invoke('automation:get-dismissals'),
  dismissAutomationFiles: (entries) => ipcRenderer.invoke('automation:dismiss-files', entries),
  undismissAutomationFiles: (paths) => ipcRenderer.invoke('automation:undismiss-files', paths),
  automationPauseAfterActive: () => ipcRenderer.invoke('automation:pause-after-active'),
  automationResume: () => ipcRenderer.invoke('automation:resume'),
  onFolderMonitorNewFiles: (callback) => {
    ipcRenderer.on('folder-monitor:new-files', (_event, data) => callback(data));
    folderMonitorCandidateListenerReady = true;
  },
  signalFolderMonitorReady,
  onAutomationStatus: (callback) => {
    ipcRenderer.on('automation:status', (_event, data) => callback(data));
  },

  // Account switched event
  onAccountSwitched: (callback) => {
    ipcRenderer.on('account-switched', (_event, data) => callback(data));
  },

  // Drop Target
  showDropTarget: () => ipcRenderer.invoke('show-drop-target'),
  hideDropTarget: () => ipcRenderer.invoke('hide-drop-target'),
  onDropTargetFiles: (callback) => {
    ipcRenderer.on('drop-target:files', (_event, paths) => callback(paths));
  },

  // Debug
  debugTestUpload: () => ipcRenderer.invoke('debug-test-upload'),
  debugLog: (msg) => ipcRenderer.invoke('debug-log', msg),

  // Events (main -> renderer)
  onUploadProgress: (callback) => {
    ipcRenderer.on('upload-progress', (_event, data) => callback(data));
  },
  onUploadProgressBatch: (callback) => {
    ipcRenderer.on('upload-progress-batch', (_event, batch) => callback(batch));
  },
  onUploadBatchDone: (callback) => {
    ipcRenderer.on('upload-batch-done', (_event, data) => callback(data));
  },
  onPersistUploadQueue: (callback) => {
    ipcRenderer.on('persist-upload-queue', (_event, data) => callback(data));
  },
  onUploadStats: (callback) => {
    ipcRenderer.on('upload-stats', (_event, data) => callback(data));
  },
  onShutdownCountdown: (callback) => {
    ipcRenderer.on('shutdown-countdown', (_event, data) => callback(data));
  },
  onUploadLogFallback: (callback) => {
    ipcRenderer.on('upload-log-fallback', (_event, data) => callback(data));
  },
  onAccountRotationLog: (callback) => {
    ipcRenderer.on('account-rotation-log', (_event, data) => callback(data));
  },
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),
  getJobLog: (jobId) => ipcRenderer.invoke('get-job-log', jobId),
  getSessionFailedAccounts: () => ipcRenderer.invoke('get-session-failed-accounts'),
  getSessionFailedAccountStates: () => ipcRenderer.invoke('get-session-failed-account-states'),
  resetSessionFailedAccount: (payload) => ipcRenderer.invoke('reset-session-failed-account', payload),
  resetAllSessionFailedAccounts: () => ipcRenderer.invoke('reset-all-session-failed-accounts'),
  onSessionFailedAccountsChanged: (callback) => {
    ipcRenderer.on('session-failed-accounts-changed', (_event, data) => callback(data));
  },
  getLogPaths: () => ipcRenderer.invoke('get-log-paths'),
  testWebhook: (payload) => ipcRenderer.invoke('test-webhook', payload),
  revealLogFile: (target) => ipcRenderer.invoke('reveal-log-file', target),
  setLogVerbose: (enabled) => ipcRenderer.invoke('set-log-verbose', enabled),
  createSupportBundle: () => ipcRenderer.invoke('create-support-bundle'),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  onLogPathAutoUpdated: (callback) => {
    ipcRenderer.on('log-path-auto-updated', (_event, data) => callback(data));
  },
  // File path from drag & drop (Electron 33+ compatible)
  getPathForFile: (file) => webUtils.getPathForFile(file),
  removeAllListeners: () => {
    folderMonitorCandidateListenerReady = false;
    folderMonitorReadySentGeneration = null;
    ipcRenderer.removeAllListeners('upload-progress');
    ipcRenderer.removeAllListeners('upload-progress-batch');
    ipcRenderer.removeAllListeners('upload-batch-done');
    ipcRenderer.removeAllListeners('persist-upload-queue');
    ipcRenderer.removeAllListeners('upload-stats');
    ipcRenderer.removeAllListeners('upload-log-fallback');
    ipcRenderer.removeAllListeners('account-rotation-log');
    ipcRenderer.removeAllListeners('log-path-auto-updated');
    ipcRenderer.removeAllListeners('app:update-available');
    ipcRenderer.removeAllListeners('app:update-progress');
    ipcRenderer.removeAllListeners('app:prepare-close');
    ipcRenderer.removeAllListeners('shutdown-countdown');
    ipcRenderer.removeAllListeners('folder-monitor:new-files');
    ipcRenderer.removeAllListeners('automation:status');
    ipcRenderer.removeAllListeners('drop-target:files');
    ipcRenderer.removeAllListeners('account-switched');
    ipcRenderer.removeAllListeners('session-failed-accounts-changed');
    ipcRenderer.removeAllListeners('clouddrop-bridge:status');
    ipcRenderer.removeAllListeners('clouddrop-bridge:hosters-updated');
    ipcRenderer.removeAllListeners('clouddrop-bridge:enqueue');
    ipcRenderer.removeAllListeners('clouddrop-bridge:notice');
    ipcRenderer.removeAllListeners('mcp:action');
    ipcRenderer.removeAllListeners('mcp:cancel');
    ipcRenderer.removeAllListeners('mcp:status');
  }
});
