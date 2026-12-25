const HOSTERS = ['doodstream.com', 'voe.sx', 'vidmoly.me', 'byse.sx', 'clouddrop.cc'];
window.api?.reportStartupPhase?.('script-started');
function _markI18nIgnoredSubtrees() {
  for (const id of ['queueBody', 'recentFilesBody', 'historyBody', 'queueHosterFilter', 'uploadSpeedValue']) {
    const el = document.getElementById(id);
    if (el) el.setAttribute('data-i18n-ignore', '1');
  }
  document.querySelectorAll('.upload-telemetry-value').forEach(el => {
    el.setAttribute('data-i18n-ignore', '1');
  });
}
_markI18nIgnoredSubtrees();
const uiLocalizer = window.I18n.createDomLocalizer(document);
uiLocalizer.start(new URLSearchParams(window.location.search).get('language'));

let _queueRenderEpoch = 1;
let _statusLabelCacheLang = '';
let _statusLabelCache = null;
let _uiNumberFormatLocale = '';
let _uiNumberFormatter = null;
const _uiDecimalFormatters = new Map();
let _lastQueueHosterFilterSig = '';

function _formatUiInteger(value) {
  const locale = getUiLocale();
  if (locale !== _uiNumberFormatLocale || !_uiNumberFormatter) {
    _uiNumberFormatLocale = locale;
    _uiNumberFormatter = new Intl.NumberFormat(locale);
  }
  return _uiNumberFormatter.format(Number(value) || 0);
}

function _formatUiDecimal(value, digits = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  const locale = getUiLocale();
  const key = `${locale}|${digits}`;
  let formatter = _uiDecimalFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
    _uiDecimalFormatters.set(key, formatter);
  }
  return formatter.format(num);
}

async function _copyTextWithToast(text, toastMessage) {
  if (!text) return false;
  try {
    await window.api.copyToClipboard(text);
    if (toastMessage) showCopyToast(toastMessage);
    return true;
  } catch {
    return false;
  }
}

function setUiLanguage(value) {
  const language = uiLocalizer.setLanguage(window.I18n.normalizeLanguage(value));
  _statusLabelCacheLang = '';
  _statusLabelCache = null;
  _uiNumberFormatLocale = '';
  _uiNumberFormatter = null;
  _uiDecimalFormatters.clear();
  _lastQueueHosterFilterSig = '';
  _queueRenderEpoch++;
  if (document.body && typeof queueJobs !== 'undefined') refreshLocalizedRuntimeUi();
  return language;
}

function getUiLocale() {
  return uiLocalizer.getLanguage() === 'de' ? 'de-DE' : 'en-US';
}

function localizeUiText(value) {
  return window.I18n.translateText(value, uiLocalizer.getLanguage());
}

function refreshLocalizedRuntimeUi() {
  renderQueueTable();
  renderAccounts();
  sessionFilesData.forEach(row => {
    if (Number.isFinite(row.dateTs)) row.date = formatDateTime(row.dateTs).text;
  });
  renderRecentUploadsPanel();
  historyRowsData.forEach(row => {
    if (row.rawTimestamp !== undefined) {
      const formatted = formatDateTime(row.rawTimestamp);
      row.date = formatted.text;
      row.dateTs = formatted.ts;
    }
  });
  const historyContainer = document.getElementById('historyContainer');
  if (historyContainer && historyRowsData.length) renderHistoryTable(historyContainer);
  updateStatusBar();
  updateMegaStageStrip();
  refreshAutomationControlCenter();
  refreshAutomationTestOverlay();
  renderCloudLogStatus(cloudLogLastStatus);
  renderCloudDropBridgeStatus(cloudDropBridgeLastStatus);
  _renderCloudDropBridgeHostersDom();
  refreshMegaProxyCardUi();
  const activeRecentTab = document.querySelector('.recent-tab.active');
  const hint = document.getElementById('recentFilesHint');
  if (hint && activeRecentTab) hint.textContent = localizeUiText(activeRecentTab.dataset.panel === 'statsTab' ? 'Upload-Statistiken' : 'Zuletzt erzeugte Upload-Links');
  renderManagedOnlineBackups();
  renderManagedOnlineBackupRefreshIssue();
  if (_currentAppVersion) setApplicationVersion(_currentAppVersion);
  window.UploadStatisticsView?.localize();
  _syncAllActiveSidebarIndicators(true);
}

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

const KEYBOARD_NAVIGATION_ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const KEYBOARD_NAVIGATION_CONTAINERS = '[role="menu"], [role="menubar"], [role="listbox"], [role="tablist"], [role="radiogroup"], .menu-dropdown, .menu-submenu-dropdown, .context-menu';

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const navigatesByArrow = KEYBOARD_NAVIGATION_ARROW_KEYS.has(event.key) && event.target instanceof window.Element && event.target.closest(KEYBOARD_NAVIGATION_CONTAINERS);
  if (event.key === 'Tab' || navigatesByArrow) document.documentElement.classList.add('keyboard-navigation');
}, true);

document.addEventListener('pointerdown', () => {
  document.documentElement.classList.remove('keyboard-navigation');
}, true);

{
  let tooltip = null;
  let anchor = null;
  let pinned = false;
  const ensureTooltip = () => {
    if (!tooltip) {
      tooltip = document.createElement('div');
      tooltip.id = 'infoTooltip';
      tooltip.className = 'info-tooltip';
      tooltip.setAttribute('role', 'tooltip');
      document.body.append(tooltip);
    }
    return tooltip;
  };
  const positionTooltip = () => {
    if (!anchor || !tooltip) return;
    const margin = 12;
    const anchorRect = anchor.getBoundingClientRect();
    const tooltipRect = tooltip.getBoundingClientRect();
    const left = Math.max(margin, Math.min(anchorRect.left + anchorRect.width / 2 - tooltipRect.width / 2, window.innerWidth - tooltipRect.width - margin));
    let top = anchorRect.bottom + 8;
    if (top + tooltipRect.height > window.innerHeight - margin) top = Math.max(margin, anchorRect.top - tooltipRect.height - 8);
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  };
  const hideTooltip = () => {
    if (!tooltip) return;
    tooltip.classList.remove('is-visible');
    anchor?.removeAttribute('aria-describedby');
    anchor = null;
    pinned = false;
  };
  let followGeneration = 0;
  const followAnchor = (generation) => {
    if (generation !== followGeneration || !anchor) return;
    if (!anchor.isConnected || anchor.getClientRects().length === 0) {
      hideTooltip();
      return;
    }
    positionTooltip();
    window.requestAnimationFrame(() => followAnchor(generation));
  };
  const showTooltip = (target, pin) => {
    if (anchor && anchor !== target) hideTooltip();
    const element = ensureTooltip();
    anchor = target;
    pinned = pin;
    element.textContent = target.getAttribute('data-tooltip') || '';
    target.setAttribute('aria-describedby', element.id);
    element.classList.add('is-visible');
    positionTooltip();
    const generation = ++followGeneration;
    window.requestAnimationFrame(() => followAnchor(generation));
  };
  const infoTipFrom = (node) => (node instanceof window.Element ? node.closest('.info-tip') : null);
  document.addEventListener('mouseover', (event) => {
    const target = infoTipFrom(event.target);
    if (target && !pinned && target !== anchor) showTooltip(target, false);
  });
  document.addEventListener('mouseout', (event) => {
    const target = infoTipFrom(event.target);
    if (target && target === anchor && !pinned && !target.contains(event.relatedTarget)) hideTooltip();
  });
  document.addEventListener('click', (event) => {
    const target = infoTipFrom(event.target);
    if (target) {
      event.preventDefault();
      if (target === anchor && pinned) hideTooltip();
      else showTooltip(target, true);
    } else if (pinned) {
      hideTooltip();
    }
  });
  document.addEventListener('focusin', (event) => {
    const target = infoTipFrom(event.target);
    if (target && document.documentElement.classList.contains('keyboard-navigation')) showTooltip(target, false);
  });
  document.addEventListener('focusout', (event) => {
    if (event.target === anchor && !pinned) hideTooltip();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && anchor) hideTooltip();
  }, true);
  window.addEventListener('scroll', () => { if (anchor) hideTooltip(); }, true);
  window.addEventListener('resize', () => { if (anchor) hideTooltip(); });
}

// --- State ---
let selectedFiles = []; // { path, name, size }
let selectedUploadHosters = [];
let config = { hosters: {}, hosterSettings: {}, globalSettings: {} };
let hosterSettings = {};
let uploading = false;
let _uploadStartInFlight = false;
let _uploadStartPromise = null;
let _cancelUploadInFlight = false;
let _cancelUploadGen = 0;
let _batchManuallyAborted = false;
let _hasCompletedSessionBatch = false;
let _currentAppVersion = '';
let _importLogInFlight = false;
let _applyingHosterSelection = false;
let _jobLogRequestGen = 0;
let _queueStructureRev = 0;
let pendingUploadStartCount = 0;
let _rendererBatchGen = 0;
const _inFlightRetryJobIds = new Set();
const _inFlightRetryCounts = new Map();
const _modalFocusStack = [];
const MODAL_FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function _isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.style.display === 'none' || el.hidden) return false;
  return window.getComputedStyle(el).display !== 'none';
}

function _getVisibleModalFocusables(modal) {
  if (!modal) return [];
  return Array.from(modal.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)).filter(el => {
    if (el.hidden || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function _pushModalFocus(modal, options = {}) {
  if (!modal) return;
  const existingIdx = _modalFocusStack.findIndex(entry => entry.modal === modal);
  if (existingIdx >= 0) {
    const [existing] = _modalFocusStack.splice(existingIdx, 1);
    _modalFocusStack.push(existing);
  } else {
    const returnFocus = options.returnFocus instanceof HTMLElement
      ? options.returnFocus
      : (document.activeElement instanceof HTMLElement && !modal.contains(document.activeElement) ? document.activeElement : null);
    _modalFocusStack.push({ modal, returnFocus, fallbackFocusId: options.fallbackFocusId || '' });
  }
  const focusInitial = () => {
    if (!_isElementVisible(modal)) return;
    if (options.initialFocus) {
      const target = typeof options.initialFocus === 'function' ? options.initialFocus() : options.initialFocus;
      if (target instanceof HTMLElement && target.isConnected && !target.disabled && _isElementVisible(target)) {
        target.focus();
        return;
      }
    }
    const focusables = _getVisibleModalFocusables(modal);
    if (focusables.length > 0) focusables[0].focus();
  };
  if (options.syncFocus) focusInitial();
  else requestAnimationFrame(focusInitial);
}

function _popModalFocus(modal, options = {}) {
  if (!modal) return;
  const idx = _modalFocusStack.findIndex(entry => entry.modal === modal);
  let entry = null;
  if (idx >= 0) [entry] = _modalFocusStack.splice(idx, 1);
  if (options.skipRestore) return;
  const target = entry?.returnFocus && entry.returnFocus.isConnected && _isElementVisible(entry.returnFocus)
    ? entry.returnFocus
    : (entry?.fallbackFocusId ? document.getElementById(entry.fallbackFocusId) : null);
  if (target instanceof HTMLElement && target.isConnected && _isElementVisible(target)) {
    target.focus();
  }
}

function _getTopActiveModal() {
  for (let i = _modalFocusStack.length - 1; i >= 0; i--) {
    const entry = _modalFocusStack[i];
    if (_isElementVisible(entry.modal)) return entry.modal;
    _modalFocusStack.splice(i, 1);
  }
  return null;
}

function _markInFlightRetryJobs(jobs, batchGen = null) {
  if (!Array.isArray(jobs)) return;
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    if (!j || !j.id) continue;
    _inFlightRetryCounts.set(j.id, (_inFlightRetryCounts.get(j.id) || 0) + 1);
    _inFlightRetryJobIds.add(j.id);
    if (batchGen !== null) j._batchGen = batchGen;
  }
}

function _releaseInFlightRetryJobs(jobs) {
  if (!Array.isArray(jobs)) return;
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    if (!j || !j.id) continue;
    const next = (_inFlightRetryCounts.get(j.id) || 0) - 1;
    if (next <= 0) {
      _inFlightRetryCounts.delete(j.id);
      _inFlightRetryJobIds.delete(j.id);
    } else {
      _inFlightRetryCounts.set(j.id, next);
    }
  }
}
let healthCheckRunning = false;
let healthCheckRequestSequence = 0;
let automationRuntimeStatus = Object.freeze({});
let automationRuntimeStatusAvailable = false;
let automationPauseResumeBusy = false;
let automationTestGeneration = 0;
let automationTestReturnFocus = null;
let automationTestInertState = [];
let automationTestViewState = Object.freeze({ loading: false, summary: null, error: '' });
const automationEventBatchSize = 8;
const automationEvidenceReuseMs = 5000;
const automationEventQueue = new Map();
const automationEventInFlight = new Set();
let automationEventDrainPromise = null;
let automationEvidenceSnapshotCache = null;
let automationEvidenceSnapshotGeneration = 0;
const sessionAutomationCompletions = new Map();
let managedOnlineBackups = [];
let managedOnlineBackupsAuthoritative = false;
let managedOnlineBackupMutationGeneration = 0;
let managedOnlineBackupNavigationLoadGeneration = 0;
let managedOnlineBackupAuthoritativeLoadGeneration = 0;
let managedOnlineBackupActiveMutations = 0;
let onlineBackupStatusContextGeneration = 0;
let managedOnlineBackupRefreshIssue = null;
let managedOnlineBackupExpiryTimer = null;
const managedOnlineBackupOperationQueues = new Map();

let _rLongTasks = 0, _rLongTaskMax = 0, _rFrameLast = 0, _rFrameWorst = 0, _rFrameCount = 0, _rFrameJank = 0, _rPerfLastLog = 0, _rPerfWindowStart = 0;
function _rElLabel(el) {
  try {
    if (!el || !el.tagName) return '?';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (el.className && typeof el.className === 'string') { const c = el.className.trim().split(/\s+/)[0]; if (c) s += '.' + c; }
    const a = el.getAttribute && (el.getAttribute('data-action') || el.getAttribute('data-tab') || el.getAttribute('aria-label') || el.getAttribute('title'));
    if (a) s += `[${String(a).slice(0, 24)}]`;
    return s;
  } catch { return '?'; }
}
try {
  if (window.PerformanceObserver) {
    new window.PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        _rLongTasks++;
        if (e.duration > _rLongTaskMax) _rLongTaskMax = e.duration;
        if (e.duration >= 100 && window.api && window.api.debugLog) window.api.debugLog(`renderer-longtask dur=${Math.round(e.duration)}ms`);
      }
    }).observe({ entryTypes: ['longtask'] });
  }
} catch {}
try {
  if (window.PerformanceObserver) {
    new window.PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const proc = Math.round((e.processingEnd || 0) - (e.processingStart || 0));
        if (window.api && window.api.debugLog) window.api.debugLog(`renderer-interaction ${e.name} dur=${Math.round(e.duration)}ms proc=${proc}ms target=${_rElLabel(e.target)}`);
      }
    }).observe({ type: 'event', durationThreshold: 50, buffered: true });
  }
} catch {}
let _rFrameRafId = 0;
function _rFrameTick(ts) {
  if (!uploading || document.hidden) {
    _rFrameRafId = 0;
    _rFrameLast = 0;
    return;
  }
  if (_rFrameLast) { const d = ts - _rFrameLast; _rFrameCount++; if (d > _rFrameWorst) _rFrameWorst = d; if (d > 33) _rFrameJank++; }
  _rFrameLast = ts;
  _rFrameRafId = requestAnimationFrame(_rFrameTick);
}
function _syncRendererPerfLoop() {
  if (uploading && !document.hidden) {
    if (!_rFrameRafId) {
      _rFrameLast = 0;
      _rFrameRafId = requestAnimationFrame(_rFrameTick);
    }
  } else if (_rFrameRafId) {
    if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(_rFrameRafId);
    _rFrameRafId = 0;
    _rFrameLast = 0;
  }
}
document.addEventListener('visibilitychange', () => {
  _syncRendererPerfLoop();
  if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
});
function _resetRendererPerf() {
  _rPerfWindowStart = Date.now();
  _rFrameCount = 0; _rFrameJank = 0; _rFrameWorst = 0; _rLongTasks = 0; _rLongTaskMax = 0;
}
function _maybeLogRendererPerf(activeJobs) {
  const now = Date.now();
  if (!_rPerfWindowStart) _rPerfWindowStart = now;
  if (now - _rPerfLastLog < 5000) return;
  const winSec = (now - _rPerfWindowStart) / 1000;
  const fps = winSec > 0 ? Math.round(_rFrameCount / winSec) : 0;
  if (window.api && window.api.debugLog) {
    window.api.debugLog(`renderer-perf active=${activeJobs} fps=${fps} jankFrames=${_rFrameJank} worstFrame=${Math.round(_rFrameWorst)}ms longtasks=${_rLongTasks} maxTask=${Math.round(_rLongTaskMax)}ms`);
  }
  _rPerfLastLog = now;
  _resetRendererPerf();
}
let accountStatuses = {}; // { accountId: { status: 'ok'|'warn'|'error'|'checking'|'unchecked', message: '' } }
let accountStatusGenerationSequence = 0;
const accountStatusGenerations = new Map();
let editingAccountId = null; // null = adding, string = editing account by ID
let autoHealthCheckEnabled = true;
const queuePersistThrottle = (window.ThrottleTimer && window.ThrottleTimer.makeThrottleTimer)
  ? window.ThrottleTimer.makeThrottleTimer()
  : (function () {
      let h = null;
      let fn = null;
      let burstStart = null;
      function go() { h = null; burstStart = null; const g = fn; fn = null; if (g) g(); }
      return {
        request(f, d, maxWait) {
          if (typeof f === 'function') fn = f;
          const t = Date.now();
          if (burstStart === null) burstStart = t;
          let wait = typeof d === 'number' && d >= 0 ? d : 0;
          if (typeof maxWait === 'number' && maxWait >= 0) {
            const remaining = maxWait - (t - burstStart);
            wait = Math.min(wait, remaining < 0 ? 0 : remaining);
          }
          clearTimeout(h);
          h = setTimeout(go, wait);
        },
        flushSync() { clearTimeout(h); h = null; burstStart = null; const g = fn; fn = null; if (g) g(); },
        cancel() { clearTimeout(h); h = null; burstStart = null; fn = null; },
        isPending() { return h !== null; }
      };
    })();
let configWriteQueue = Promise.resolve();
const failedConfigWriteOperations = [];
let configFlushPromise = null;
let pendingQueueWriteQueue = Promise.resolve();
let queuedSnapshot = null;
const failedPendingQueueWriteOperations = [];
let pendingQueueFlushPromise = null;
let configWriteEpoch = 0;
let configImportInProgress = false;
let closePreparationState = 'open';
let closeWriteAccessDepth = 0;

function createSupersededConfigWriteError() {
  const error = new Error('Einstellungen wurden durch einen Import ersetzt');
  error.code = 'CONFIG_WRITE_SUPERSEDED';
  return error;
}

function createClosedConfigWriteError() {
  const error = new Error('Die Anwendung wird gerade beendet');
  error.code = 'CONFIG_WRITE_CLOSED';
  return error;
}

function beginConfigImport() {
  if (configImportInProgress) throw new Error('Ein Einstellungsimport läuft bereits');
  configImportInProgress = true;
  configWriteEpoch++;
}

function endConfigImport() {
  configImportInProgress = false;
}

function isConfigWriteImportGateError(error) {
  return String(error && error.message ? error.message : error).includes('Einstellungen werden gerade importiert');
}

function isRejectedConfigWrite(error) {
  if (isConfigWriteImportGateError(error)) return true;
  if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) return true;
  const code = String(error?.code || '');
  if (['VALIDATION_ERROR', 'INVALID_INPUT', 'INVALID_PROXY_LIST', 'INVALID_PROXY_URL', 'EINVAL', 'EISDIR', 'ENOTDIR'].includes(code)) return true;
  const message = String(error && error.message ? error.message : error);
  if (message.includes('MCP-Update wird vorbereitet')) return true;
  if (/Upload-Log-Pfad ungültig|Invalid upload log path|Datei und Ordner verwechselt|file and directory do not match|ungültig|invalid|verwechselt|nicht zulässig|nicht erlaubt|erforderlich|rejected|must be|required/i.test(message)) {
    return true;
  }
  return false;
}

function supersedeFailedConfigWriteKind(kind) {
  if (!kind) return;
  for (let i = failedConfigWriteOperations.length - 1; i >= 0; i--) {
    if (failedConfigWriteOperations[i].kind === kind) {
      failedConfigWriteOperations.splice(i, 1);
    }
  }
}

function retainFailedConfigWrite(operation, epoch, preserveAcrossImport, kind = '') {
  if (kind) supersedeFailedConfigWriteKind(kind);
  if (!failedConfigWriteOperations.some(entry => entry.operation === operation)) {
    failedConfigWriteOperations.push({ operation, epoch, preserveAcrossImport, kind });
  }
}

async function retryFailedConfigWrites() {
  while (failedConfigWriteOperations.length > 0) {
    const entry = failedConfigWriteOperations[0];
    if (entry.epoch !== configWriteEpoch && !entry.preserveAcrossImport) {
      failedConfigWriteOperations.shift();
      continue;
    }
    try {
      await entry.operation();
      failedConfigWriteOperations.shift();
    } catch (error) {
      if (isRejectedConfigWrite(error)) {
        failedConfigWriteOperations.shift();
        continue;
      }
      throw error;
    }
  }
}

function enqueueConfigWriteOperation(operation) {
  const promise = configWriteQueue.then(operation, operation);
  const tail = promise.then(() => undefined, () => undefined);
  configWriteQueue = tail;
  return { promise, tail };
}

function runConfigWrite(operation, options = {}) {
  const epoch = configWriteEpoch;
  const preserveAcrossImport = options.preserveAcrossImport === true;
  const kind = typeof options.kind === 'string' ? options.kind : '';
  const allowedDuringClose = options.allowDuringClose === true || closeWriteAccessDepth > 0;
  const blockedByImport = configImportInProgress && !preserveAcrossImport;
  const blockedByClose = closePreparationState !== 'open' && !allowedDuringClose;
  return enqueueConfigWriteOperation(async () => {
    if (blockedByClose || (closePreparationState === 'sealed' && !allowedDuringClose)) throw createClosedConfigWriteError();
    if (!preserveAcrossImport && (blockedByImport || configImportInProgress || epoch !== configWriteEpoch)) throw createSupersededConfigWriteError();
    if (kind) supersedeFailedConfigWriteKind(kind);
    try {
      await retryFailedConfigWrites();
    } catch (error) {
      retainFailedConfigWrite(operation, epoch, preserveAcrossImport, kind);
      throw error;
    }
    try {
      return await operation();
    } catch (error) {
      if (!isRejectedConfigWrite(error)) retainFailedConfigWrite(operation, epoch, preserveAcrossImport, kind);
      throw error;
    }
  }).promise;
}

async function withCloseWriteAccess(operation) {
  closeWriteAccessDepth++;
  try {
    return await operation();
  } finally {
    closeWriteAccessDepth--;
  }
}

function snapshotConfigWritePayload(payload) {
  return structuredClone(payload);
}

function saveConfigTracked(configPatch) {
  const payload = snapshotConfigWritePayload(configPatch);
  const patchKeys = payload && typeof payload === 'object' ? Object.keys(payload).sort().join(',') : '';
  return runConfigWrite(() => window.api.saveConfig(payload), { kind: patchKeys ? `save-config:${patchKeys}` : 'save-config' });
}

function saveHosterSettingsTracked(settings) {
  const payload = snapshotConfigWritePayload(settings);
  return runConfigWrite(() => window.api.saveHosterSettings(payload), { kind: 'save-hoster-settings' });
}

function saveGlobalSettingsTracked(settings, options = {}) {
  const { pendingQueue: _queue, ...settingsOnly } = settings || {};
  const payload = snapshotConfigWritePayload(settingsOnly);
  const kind = typeof options.kind === 'string' && options.kind ? options.kind : 'save-global-settings';
  return runConfigWrite(() => window.api.saveGlobalSettings(payload), { kind });
}

function enqueuePendingQueueWriteOperation(operation) {
  const promise = pendingQueueWriteQueue.then(operation, operation);
  const tail = promise.then(() => undefined, () => undefined);
  pendingQueueWriteQueue = tail;
  return { promise, tail };
}

function retainFailedPendingQueueWrite(operation, epoch) {
  failedPendingQueueWriteOperations.length = 0;
  failedPendingQueueWriteOperations.push({ operation, epoch, preserveAcrossImport: true, kind: 'save-pending-queue' });
}

async function retryFailedPendingQueueWrites() {
  while (failedPendingQueueWriteOperations.length > 0) {
    const entry = failedPendingQueueWriteOperations[0];
    try {
      await entry.operation();
      failedPendingQueueWriteOperations.shift();
    } catch (error) {
      if (isRejectedConfigWrite(error)) {
        failedPendingQueueWriteOperations.shift();
        continue;
      }
      throw error;
    }
  }
}

function runPendingQueueWrite(operation, options = {}) {
  const epoch = configWriteEpoch;
  const allowedDuringClose = options.allowDuringClose === true || closeWriteAccessDepth > 0;
  const blockedByClose = closePreparationState !== 'open' && !allowedDuringClose;
  const merge = options.coalesce === true && !allowedDuringClose && !configImportInProgress && !blockedByClose;
  if (merge && queuedSnapshot?.tail === pendingQueueWriteQueue && queuedSnapshot.epoch === epoch) {
    queuedSnapshot.operation = operation;
    return queuedSnapshot.promise;
  }
  const entry = { operation, epoch };
  const { promise, tail } = enqueuePendingQueueWriteOperation(async () => {
    if (queuedSnapshot === entry) queuedSnapshot = null;
    if (blockedByClose || (closePreparationState === 'sealed' && !allowedDuringClose)) throw createClosedConfigWriteError();
    failedPendingQueueWriteOperations.length = 0;
    try {
      return await entry.operation();
    } catch (error) {
      if (!isRejectedConfigWrite(error)) retainFailedPendingQueueWrite(entry.operation, epoch);
      throw error;
    }
  });
  queuedSnapshot = merge ? Object.assign(entry, { promise, tail }) : null;
  return promise;
}

function savePendingQueueTracked(pendingQueue, signature, force = false) {
  const payload = pendingQueue && signature && Number.isSafeInteger(pendingQueue.savedAt)
    ? '{"savedAt":' + pendingQueue.savedAt + ',' + signature.slice(1)
    : pendingQueue;
  return runPendingQueueWrite(() => window.api.savePendingQueue(payload), { coalesce: !force && typeof payload === 'string' });
}

function setAlwaysOnTopTracked(value) {
  const enabled = !!value;
  return runConfigWrite(() => window.api.setAlwaysOnTop(enabled), { kind: 'set-always-on-top' });
}

function flushPendingQueueWrites() {
  if (pendingQueueFlushPromise) return pendingQueueFlushPromise;
  pendingQueueFlushPromise = (async () => {
    while (true) {
      const { promise, tail } = enqueuePendingQueueWriteOperation(retryFailedPendingQueueWrites);
      await promise;
      if (pendingQueueWriteQueue === tail && failedPendingQueueWriteOperations.length === 0) return;
    }
  })();
  pendingQueueFlushPromise.then(
    () => { pendingQueueFlushPromise = null; },
    () => { pendingQueueFlushPromise = null; }
  );
  return pendingQueueFlushPromise;
}

function flushConfigWrites() {
  if (configFlushPromise) return configFlushPromise;
  configFlushPromise = (async () => {
    await Promise.all([
      (async () => {
        while (true) {
          const { promise, tail } = enqueueConfigWriteOperation(retryFailedConfigWrites);
          await promise;
          if (configWriteQueue === tail && failedConfigWriteOperations.length === 0) return;
        }
      })(),
      flushPendingQueueWrites()
    ]);
  })();
  configFlushPromise.then(
    () => { configFlushPromise = null; },
    () => { configFlushPromise = null; }
  );
  return configFlushPromise;
}

let _restoredSnapshotSavedAt = null;
let settingsSaveTimer = null;
const settingsSaveCoordinator = window.SerializedRunner.createSerializedRunner(performSaveSettings);
let settingsBaseline = '';
let settingsDirty = false;
let settingsSaving = false;
let lastUploadStats = { state: 'idle', globalSpeedKbs: 0, totalBytes: 0, elapsed: 0, activeJobs: 0, megaStage: null };
const uploadSpeedState = window.SpeedHistory.createInitialSpeedHistoryState();
let uploadSpeedTimer = null;
let megaSpeedState = window.SpeedHistory.createInitialSpeedHistoryState();
let megaSpeedBps = 0;
let megaSpeedVisible = false;
const AUTO_CHECK_PREF_KEY = 'autoHealthCheckBeforeUpload';
const QUEUE_COL_WIDTHS_KEY = 'queueColumnWidthsPx';
const STARTABLE_QUEUE_STATUSES = new Set(['preview', 'queued', 'error', 'aborted', 'skipped']);

function isStartableQueueStatus(status) {
  return STARTABLE_QUEUE_STATUSES.has(status);
}

function isStartableQueueJob(job) {
  return !!job && isStartableQueueStatus(job.status);
}

function isMissingSourceError(error) {
  return /Datei nicht gefunden|ENOENT|no such file or directory/i.test(String(error || ''));
}

function getConfiguredAutoRetryRounds() {
  return Math.max(0, Math.min(5, Number(config?.globalSettings?.autoRetryRounds) || 0));
}

function getJobAutoRetryRoundsUsed(job) {
  const used = Number(job?.autoRetryRoundsUsed);
  return Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
}

function isJobAutoRetryExhausted(job) {
  if (!job) return false;
  if (job.autoRetryExhausted === true) return true;
  const maxRounds = getConfiguredAutoRetryRounds();
  return getJobAutoRetryRoundsUsed(job) >= maxRounds;
}

function isAutoRetryableErrorCategory(error) {
  if (!window.Stats || typeof window.Stats.classifyErrorCategory !== 'function') return true;
  const category = window.Stats.classifyErrorCategory(error);
  if (category === 'file-rejected'
    || category === 'account-error'
    || category === 'auth'
    || category === 'storage-full'
    || category === 'local-persistence'
    || category === 'aborted') {
    return false;
  }
  if (typeof window.Stats.isRetryableCategory === 'function') {
    return window.Stats.isRetryableCategory(category);
  }
  return true;
}

function _consumeJobAutoRetryRound(job) {
  if (!job) return;
  const maxRounds = getConfiguredAutoRetryRounds();
  const nextUsed = getJobAutoRetryRoundsUsed(job) + 1;
  job.autoRetryRoundsUsed = nextUsed;
  if (maxRounds <= 0 || nextUsed >= maxRounds) {
    job.autoRetryExhausted = true;
  }
}

function _resetJobAutoRetryBudget(job) {
  if (!job) return;
  delete job.autoRetryRoundsUsed;
  delete job.autoRetryExhausted;
}

function isAutomaticallyStartableQueueJob(job) {
  if (!isStartableQueueJob(job)) return false;
  if (isMissingSourceError(job.error)) return false;
  if (window.SourceCleanupPolicy?.isStagedSourceFile(job.file || job.fileName)) return false;
  if (job.status !== 'error') return true;
  if (isJobAutoRetryExhausted(job)) return false;
  return isAutoRetryableErrorCategory(job.error);
}

// Queue state
let queueJobs = []; // { id, file, fileName, hoster, status, bytesUploaded, bytesTotal, speedKbs, elapsed, remaining, error, result, attempt, maxAttempts, link }
const _jobIndexById = new Map(); // id -> job (O(1) lookup)
const _jobIndexByUploadId = new Map(); // uploadId -> job
class QueueSelection extends Set {
  #panes = new Map();

  add(id, pane) {
    if (pane) this.#panes.set(id, pane);
    else this.#panes.delete(id);
    return super.add(id);
  }

  delete(id) {
    this.#panes.delete(id);
    return super.delete(id);
  }

  clear() {
    this.#panes.clear();
    super.clear();
  }

  dropMoved(leftIds) {
    const count = this.size;
    for (const [id, pane] of this.#panes) {
      if (leftIds.has(id) !== (pane === 'megaTwinPane')) this.delete(id);
    }
    return this.size !== count;
  }
}

const selectedJobIds = new QueueSelection();
let selectionAnchorJobId = null;
let _sessionTotalBytes = 0; // Total bytes ever added to queue this session
let _sessionUploadedBytes = 0; // Bytes fully uploaded this session (done jobs)
const _sessionTrackedJobs = new Set(); // Job IDs already counted for totalBytes
const _sessionDoneJobs = new Set(); // Job IDs already counted for uploadedBytes
const _completedUploadKeys = new Set(); // 'filepath|hoster' keys for done uploads (survives removeFromQueueOnDone)
const _suppressedPreviewKeys = new Set();
const _deletedJobIds = new Set(); // IDs of jobs explicitly deleted by user (prevents re-creation from stale progress callbacks)
// Coalesce removeFromQueueOnDone removals into one filter pass per microtask
// to avoid O(N²) behaviour when a burst of jobs finish at once. Logic now
// lives in lib/coalesced-set.js so it can be unit-tested with a manual
// scheduler. Optional-chained so the renderer still works if the script
// path), better than crashing.
const _doneRemovalCoalescer = window.CoalescedSet
  ? window.CoalescedSet.makeCoalescedSet({
      apply: (drop) => { queueJobs = queueJobs.filter(j => !drop.has(j.id)); }
    })
  : null;
const queueSortState = { key: 'filename', direction: 'asc' };
let uploadSidebarFilter = 'all';
let queueSearchQuery = '';
let queueHosterFilter = '';
let queueStatusFilter = '';
let _queueFilterCache = { filter: '', source: null, result: [] };

// History state
let historyRowsData = [];
let historySortState = { key: 'date', direction: 'desc' };
let _historyLoadError = false;
let historySidebarCounts = { total: 0, success: 0, error: 0, skipped: 0 };
let accountSidebarFilter = 'all';
let historySidebarFilter = 'all';
let _knownUpdateInfo = null;
let _updateCheckBusy = false;
let _updateInstallBusy = false;
let _updateDownloadAttempt = 0;
let _updateProgressHighWater = 0;
let _updateDownloadCancelable = false;
let _updateCancelBusy = false;
let _updateDialogReturnFocus = null;
let _updateDialogInertState = [];
let _startupAutoResumeController = null;
let _startupAutoResumeCanceled = false;
let _startupQueueEvidenceAvailable = true;

// Session-specific files for the "Files" panel (resets each session)
let sessionFilesData = [];
let _recentSeqCounter = 0;
let _recentDataVersion = 0;
const recentSortState = { key: 'date', direction: 'desc' };
const selectedRecentIds = new Set();
let _sessionDoneCount = 0;
let _sessionErrorCount = 0;
// O(1) dedup for maybeAddSessionFile (was O(n) sessionFilesData.some).
// Huge with thousands of rows × thousands of incoming results.
const _sessionFileKeys = new Set();

window.addEventListener('error', (e) => {
  try {
    const msg = `RENDERER ERROR: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}${e.error && e.error.stack ? '\n' + e.error.stack : ''}`;
    if (window.api && window.api.debugLog) window.api.debugLog(msg);
  } catch {}
});
window.addEventListener('unhandledrejection', (e) => {
  try {
    const reason = e.reason && e.reason.stack ? e.reason.stack : (e.reason && e.reason.message) || String(e.reason);
    if (window.api && window.api.debugLog) window.api.debugLog(`RENDERER UNHANDLED REJECTION: ${reason}`);
  } catch {}
});

function resolveFolderMonitorQueueAction({ autoStart, uploading: isUploading, healthCheckRunning: isHealthCheckRunning }) {
  if (!autoStart) return 'queue';
  if (isUploading) return 'inject';
  return isHealthCheckRunning ? 'queue' : 'start';
}

function freezeAutomationValue(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) freezeAutomationValue(nested);
  return Object.freeze(value);
}

function normalizeAutomationPath(value) {
  return String(value || '').replace(/\\/g, '/').toLowerCase();
}

function normalizeAutomationCandidate(value, index) {
  const source = value && typeof value === 'object' ? value : { path: value };
  const filePath = String(source.path || '').trim();
  return {
    ...source,
    path: filePath,
    name: String(source.name || filePath.split(/[\\/]/).pop() || ''),
    size: Number.isFinite(Number(source.size)) ? Number(source.size) : null,
    mtimeMs: Number(source.mtimeMs) || index,
    filterMatched: source.filterMatched !== false && source.allowed !== false && source.classification?.allowed !== false
  };
}

function flattenAutomationHistoryRows(history) {
  const rows = [];
  for (const entry of Array.isArray(history) ? history : []) {
    if (!Array.isArray(entry?.files)) {
      const status = String(entry?.status || '').toLowerCase();
      const link = entry?.download_url || entry?.embed_url || entry?.link || entry?.file_code || '';
      if (['done', 'success', 'completed'].includes(status) || link) rows.push({ ...entry, link });
      continue;
    }
    for (const file of entry.files) {
      const results = Array.isArray(file?.results) ? file.results : [];
      for (const result of results) {
        const status = String(result?.status || '').toLowerCase();
        const link = result?.download_url || result?.embed_url || result?.link || result?.file_code || '';
        if (!['done', 'success', 'completed'].includes(status) && !link) continue;
        rows.push({
          ...result,
          path: file?.path || file?.file || '',
          fileName: file?.fileName || file?.filename || file?.name || '',
          status,
          hoster: result?.hoster || '',
          link
        });
      }
    }
  }
  return rows;
}

function automationSettings() {
  return window.AutomationControl.normalizeAutomationSettings(config.globalSettings?.folderMonitor || {});
}

function applyAutomationRuntimeStatus(value) {
  const next = { ...(value || {}) };
  if (typeof next.paused === 'boolean' && config.globalSettings) {
    const folderMonitor = config.globalSettings.folderMonitor || {};
    config.globalSettings.folderMonitor = {
      ...folderMonitor,
      paused: next.paused,
      pausedAt: next.paused ? (next.pausedAt ?? folderMonitor.pausedAt ?? Date.now()) : null
    };
  }
  automationRuntimeStatus = freezeAutomationValue(next);
  automationRuntimeStatusAvailable = true;
  return automationRuntimeStatus;
}

async function refreshAutomationRuntimeStatus() {
  if (typeof window.api.automationGetStatus !== 'function') return automationRuntimeStatus;
  return applyAutomationRuntimeStatus(await window.api.automationGetStatus());
}

async function isAutomationPaused() {
  try {
    const status = await refreshAutomationRuntimeStatus();
    return status.paused === true || config.globalSettings?.folderMonitor?.paused === true;
  } catch {
    return true;
  }
}

function createAutomationStatusSnapshot() {
  const folderSettings = config.globalSettings?.folderMonitor || {};
  const normalized = window.AutomationControl.normalizeAutomationSettings(folderSettings);
  const currentJobCount = window.AutomationControl.countAutomaticQueueJobs(queueJobs);
  const availableSlots = normalized.queueLimitJobs === 0 ? null : Math.max(0, normalized.queueLimitJobs - currentJobCount);
  const configuredTargetCount = new Set((Array.isArray(folderSettings.hosters) ? folderSettings.hosters : [])
    .map(value => String(value || '').trim())
    .filter(Boolean)).size;
  const queueLimited = folderSettings.enabled === true
    && String(folderSettings.folderPath || '').trim().length > 0
    && normalized.queueLimitJobs !== 0
    && configuredTargetCount > 0
    && availableSlots < configuredTargetCount;
  const telemetry = window.AutomationControl.rollDailyTelemetry(folderSettings.telemetry);
  const error = String(automationRuntimeStatus.error || automationRuntimeStatus.monitorError || telemetry.lastError || '');
  const startedAt = automationTimestamp(automationRuntimeStatus.startedAt);
  const lastReconcileAt = automationTimestamp(automationRuntimeStatus.lastScanAt);
  const nextReconcileAt = automationTimestamp(automationRuntimeStatus.nextReconcileAt);
  const snapshot = {
    ...automationRuntimeStatus,
    enabled: folderSettings.enabled === true,
    folderPath: String(folderSettings.folderPath || automationRuntimeStatus.folderPath || ''),
    paused: automationRuntimeStatus.paused === true || normalized.paused,
    pausedAt: automationRuntimeStatus.pausedAt ?? normalized.pausedAt,
    queueLimitJobs: normalized.queueLimitJobs,
    currentJobCount,
    availableSlots,
    queueLimited,
    telemetry,
    error,
    startedAt,
    lastReconcileAt,
    nextReconcileAt,
    lastErrorAt: automationTimestamp(automationRuntimeStatus.lastErrorAt) || automationTimestamp(telemetry.lastErrorAt),
    statusAvailable: automationRuntimeStatusAvailable
  };
  snapshot.state = window.AutomationControl.deriveAutomationState(snapshot);
  return freezeAutomationValue(snapshot);
}

function automationErrorDetail(error) {
  const message = String(error?.message || error || 'Unbekannter Fehler');
  if (/(?:token|password|cookie|authorization|api[_-]?key|session)\s*[:=]/i.test(message)) return localizeUiText('Fehlerdetails enthalten geschützte Daten.');
  return _sanitizeFailureClipboardValue(message, 700);
}

let _rendererHistory = null;

async function readRendererHistory() {
  if (!window.api.getHistorySnapshot) return window.api.getHistory();
  const cached = _rendererHistory;
  const snapshot = await window.api.getHistorySnapshot(cached?.revision || '');
  if (cached && snapshot.unchanged && snapshot.revision === cached.revision) return cached.history;
  if (!Array.isArray(snapshot.history)) throw new Error('Ungültiger Verlauf');
  if (cached === _rendererHistory) _rendererHistory = snapshot.revision ? snapshot : null;
  return snapshot.history;
}

async function loadAutomationEvidenceSnapshot() {
  const readEvidence = async (label, read) => {
    try {
      return await read();
    } catch (error) {
      throw new Error(`${localizeUiText(label)}: ${automationErrorDetail(error)}`);
    }
  };
  const [history, uploadLog, automationCompletions, automationDismissals] = await Promise.all([
    readEvidence('Verlauf konnte nicht gelesen werden', readRendererHistory),
    readEvidence('Upload-Log konnte nicht gelesen werden', () => window.api.readOwnUploadLog()),
    readEvidence('Abschlussnachweis konnte nicht gelesen werden', () => typeof window.api.getAutomationCompletions === 'function' ? window.api.getAutomationCompletions() : Promise.resolve([])),
    readEvidence('Entfernte Automatik-Dateien konnten nicht gelesen werden', () => typeof window.api.getAutomationDismissals === 'function' ? window.api.getAutomationDismissals() : Promise.resolve([]))
  ]);
  return { history, uploadLog, automationCompletions, automationDismissals };
}

function invalidateAutomationEvidenceSnapshot() {
  automationEvidenceSnapshotGeneration++;
  automationEvidenceSnapshotCache = null;
}

function hasFiniteAutomationMetadata(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function recordSessionAutomationCompletion(job) {
  if (!job || job.sourceType === 'mega' || !window.AutomationControl) return false;
  const size = job.sourceSize ?? job.automationSize ?? job.bytesTotal;
  const mtimeMs = job.sourceMtimeMs ?? job.automationMtimeMs;
  if (!hasFiniteAutomationMetadata(size) || !hasFiniteAutomationMetadata(mtimeMs)) {
    automationEvidenceSnapshotCache = null;
    return false;
  }
  const row = window.AutomationControl.normalizeAutomationCompletion({
    path: job.file,
    hoster: job.hoster,
    size: Number(size),
    mtimeMs: Number(mtimeMs),
    ...(typeof job.sourceFileIdentity === 'string' && job.sourceFileIdentity ? { fileIdentity: job.sourceFileIdentity } : {}),
    completedAt: Date.now()
  });
  const key = window.AutomationControl.automationCompletionKey(row);
  if (!key) {
    automationEvidenceSnapshotCache = null;
    return false;
  }
  sessionAutomationCompletions.delete(key);
  sessionAutomationCompletions.set(key, row);
  return true;
}

function mergeSessionAutomationCompletions(rows) {
  const base = Array.isArray(rows) ? rows : [];
  if (sessionAutomationCompletions.size === 0 || !window.AutomationControl) return base;
  return window.AutomationControl.mergeAutomationCompletions(base, [...sessionAutomationCompletions.values()]);
}

async function dismissRemovedAutomationJobs(jobs) {
  const entries = window.AutomationControl.automationDismissalsForRemovedJobs(jobs);
  if (entries.length === 0 || typeof window.api.dismissAutomationFiles !== 'function') return;
  try {
    await window.api.dismissAutomationFiles(entries);
  } catch {
    showCopyToast('Entfernte Automatik-Dateien konnten nicht gespeichert werden.', 7000, 'warning');
  } finally {
    invalidateAutomationEvidenceSnapshot();
  }
}

function undismissAutomationFiles(paths) {
  const list = (Array.isArray(paths) ? paths : []).filter(Boolean);
  if (list.length === 0 || typeof window.api.undismissAutomationFiles !== 'function') return Promise.resolve();
  return window.api.undismissAutomationFiles(list)
    .catch(() => {})
    .finally(() => invalidateAutomationEvidenceSnapshot());
}

async function loadReusableAutomationEvidenceSnapshot() {
  const now = performance.now();
  if (automationEvidenceSnapshotCache?.expiresAt > now) return automationEvidenceSnapshotCache.value;
  while (true) {
    const generation = automationEvidenceSnapshotGeneration;
    const value = await loadAutomationEvidenceSnapshot();
    if (generation !== automationEvidenceSnapshotGeneration) continue;
    automationEvidenceSnapshotCache = { value, expiresAt: performance.now() + automationEvidenceReuseMs };
    return value;
  }
}

function automationBlockingPaths(candidates) {
  const identities = new Map(candidates.map(file => [normalizeAutomationPath(file.path), file.fileIdentity]));
  const blocks = (path, identity, terminal) => !terminal || !identities.get(normalizeAutomationPath(path)) || identity === identities.get(normalizeAutomationPath(path));
  return [...queueJobs.filter(job => blocks(job.file, job.sourceFileIdentity, ['done', 'error', 'skipped', 'aborted'].includes(job.status))).map(job => job.file),
    ...selectedFiles.filter(file => blocks(file.path, file.fileIdentity, true)).map(file => file.path)];
}

async function evaluateAutomationCandidates(files, options = {}) {
  const source = Array.isArray(files) ? files : [];
  const normalizedCandidates = source.map(normalizeAutomationCandidate);
  const candidateMap = new Map();
  for (const candidate of normalizedCandidates) {
    const key = normalizeAutomationPath(candidate.path);
    if (key && !candidateMap.has(key)) candidateMap.set(key, candidate);
  }
  const candidates = [...candidateMap.values()];
  const matched = candidates.filter(candidate => candidate.path && candidate.filterMatched);
  const reasons = new Map(candidates
    .filter(candidate => !candidate.path || !candidate.filterMatched)
    .map(candidate => [normalizeAutomationPath(candidate.path), 'filter-rejected']));
  const folderSettings = config.globalSettings?.folderMonitor || {};
  const ownedPendingPaths = new Set((Array.isArray(options.ownedPendingPaths) ? options.ownedPendingPaths : []).map(normalizeAutomationPath));
  const selectedHosters = Array.from(new Set((Array.isArray(options.selectedHosters) ? options.selectedHosters : folderSettings.hosters || [])
    .map(value => String(value || '').trim())
    .filter(Boolean)));
  const hasEvidenceGeneration = typeof automationEvidenceSnapshotGeneration === 'number';
  const inspection = matched.length > 0
    ? await window.api.inspectImportFiles(
        matched,
        _pendingFiles.filter(file => !ownedPendingPaths.has(normalizeAutomationPath(file.path))).map(file => file.path)
      )
    : { accepted: [], duplicates: [], unavailable: [] };
  const inspectedCandidates = Array.isArray(inspection?.accepted) ? inspection.accepted : [];
  const blockingPaths = automationBlockingPaths(inspectedCandidates);
  const currentPaths = new Set(blockingPaths.map(normalizeAutomationPath));
  const needsEvidence = inspectedCandidates.some(candidate => !currentPaths.has(normalizeAutomationPath(candidate.path)));
  let evidenceGeneration = hasEvidenceGeneration ? automationEvidenceSnapshotGeneration : null;
  let evidence = { history: [], uploadLog: [], automationCompletions: [], automationDismissals: [] };
  if (needsEvidence) {
    if (options.evidenceSnapshot) {
      evidence = options.evidenceSnapshot;
      if (options.dryRun !== true && hasEvidenceGeneration && automationEvidenceSnapshotGeneration !== evidenceGeneration && typeof loadReusableAutomationEvidenceSnapshot === 'function') {
        evidence = await loadReusableAutomationEvidenceSnapshot();
        evidenceGeneration = automationEvidenceSnapshotGeneration;
      }
    } else {
      evidence = options.reuseEvidenceSnapshot === true && typeof loadReusableAutomationEvidenceSnapshot === 'function'
        ? await loadReusableAutomationEvidenceSnapshot()
        : await loadAutomationEvidenceSnapshot();
      if (hasEvidenceGeneration) evidenceGeneration = automationEvidenceSnapshotGeneration;
    }
  }
  const { history, uploadLog, automationDismissals } = evidence;
  const automationCompletions = typeof mergeSessionAutomationCompletions === 'function'
    ? mergeSessionAutomationCompletions(evidence.automationCompletions)
    : (Array.isArray(evidence.automationCompletions) ? evidence.automationCompletions : []);
  const durableCompletionPaths = new Set((Array.isArray(automationCompletions) ? automationCompletions : []).map(row => normalizeAutomationPath(row?.path)).filter(Boolean));
  const legacyCandidates = inspectedCandidates.filter(candidate => {
    const key = normalizeAutomationPath(candidate.path);
    return currentPaths.has(key) || !durableCompletionPaths.has(key);
  });
  const matchByName = legacyCandidates.some(file => !file.fileIdentity);
  const processed = window.AutomationControl.classifyProcessedCandidates({
    candidates: legacyCandidates,
    queuePaths: blockingPaths,
    historyRows: matchByName ? flattenAutomationHistoryRows(history) : [],
    uploadLogRows: matchByName ? uploadLog : []
  });
  const processedPaths = new Set(processed.processedPaths.map(normalizeAutomationPath));
  for (const path of processedPaths) reasons.set(path, processed.reasons[path] || 'processed');
  const dismissalState = window.AutomationControl.classifyAutomationDismissals({
    candidates: inspectedCandidates.filter(candidate => !currentPaths.has(normalizeAutomationPath(candidate.path))),
    dismissals: automationDismissals
  });
  for (const path of dismissalState.dismissedPaths.map(normalizeAutomationPath)) {
    processedPaths.add(path);
    reasons.set(path, 'dismissed');
  }
  if (dismissalState.stalePaths.length > 0 && options.dryRun !== true) undismissAutomationFiles(dismissalState.stalePaths);
  const metadata = new Map(matched.map(candidate => [normalizeAutomationPath(candidate.path), candidate]));
  const inspectionDuplicatePaths = new Set((Array.isArray(inspection?.duplicates) ? inspection.duplicates : []).map(file => normalizeAutomationPath(file?.path)).filter(Boolean));
  const unavailablePaths = new Set((Array.isArray(inspection?.unavailable) ? inspection.unavailable : []).map(file => normalizeAutomationPath(file?.path)).filter(Boolean));
  for (const path of inspectionDuplicatePaths) reasons.set(path, 'inspection-duplicate');
  for (const path of unavailablePaths) reasons.set(path, 'unavailable');
  const accepted = inspectedCandidates.filter(file => !processedPaths.has(normalizeAutomationPath(file.path))).map(file => ({
    ...(metadata.get(normalizeAutomationPath(file?.path)) || {}),
    ...file
  }));
  const initialPlannedCandidates = accepted.map(file => {
    const eligibleHosters = window.ImportPreflight.getEligibleImportHosters(file, selectedHosters, hosterSettings);
    return {
      path: file.path,
      name: file.name,
      size: file.size,
      mtimeMs: file.mtimeMs,
      fileIdentity: file.fileIdentity,
      eligibleHosters,
      eligibleJobCount: eligibleHosters.length
    };
  });
  const completionState = window.AutomationControl.classifyAutomationCompletionLedger({
    candidates: initialPlannedCandidates,
    completionRows: automationCompletions
  });
  const ledgerProcessedPaths = new Set(completionState.processedPaths.map(normalizeAutomationPath));
  const completedHostersByPath = new Map(completionState.completedByPath.map(entry => [normalizeAutomationPath(entry.path), new Set(entry.hosters)]));
  for (const path of ledgerProcessedPaths) {
    processedPaths.add(path);
    reasons.set(path, 'completion');
  }
  const plannedCandidates = initialPlannedCandidates
    .filter(candidate => !ledgerProcessedPaths.has(normalizeAutomationPath(candidate.path)))
    .map(candidate => {
      const completedHosters = completedHostersByPath.get(normalizeAutomationPath(candidate.path)) || new Set();
      const eligibleHosters = candidate.eligibleHosters.filter(hoster => !completedHosters.has(String(hoster).toLowerCase()));
      return {
        ...candidate,
        eligibleHosters,
        eligibleJobCount: eligibleHosters.length,
        completedHosters: [...completedHosters]
      };
    });
  const normalizedSettings = automationSettings();
  const currentJobCount = window.AutomationControl.countAutomaticQueueJobs(queueJobs);
  const availableSlots = normalizedSettings.queueLimitJobs === 0 ? null : Math.max(0, normalizedSettings.queueLimitJobs - currentJobCount);
  const admission = window.AutomationControl.planAtomicAdmissions({
    candidates: plannedCandidates.filter(candidate => candidate.eligibleJobCount > 0),
    currentJobCount,
    queueLimitJobs: normalizedSettings.queueLimitJobs
  });
  const admittedPaths = new Set(admission.admittedPaths.map(normalizeAutomationPath));
  const deferredPaths = new Set(admission.deferredPaths.map(normalizeAutomationPath));
  const admittedFiles = plannedCandidates.filter(candidate => admittedPaths.has(normalizeAutomationPath(candidate.path)));
  const deferredFiles = plannedCandidates.filter(candidate => deferredPaths.has(normalizeAutomationPath(candidate.path)));
  for (const candidate of plannedCandidates) {
    const key = normalizeAutomationPath(candidate.path);
    if (selectedHosters.length === 0) reasons.set(key, 'awaiting-host-selection');
    else if (candidate.eligibleJobCount === 0) reasons.set(key, 'size-limited');
    else if (admittedPaths.has(key)) reasons.set(key, 'admitted');
    else if (deferredPaths.has(key)) reasons.set(key, 'deferred');
  }
  const actionableCandidates = plannedCandidates.filter(candidate => candidate.eligibleJobCount > 0);
  const resultingJobs = actionableCandidates.reduce((total, candidate) => total + candidate.eligibleJobCount, 0);
  const sizeLimitedJobs = initialPlannedCandidates.reduce((total, candidate) => total + Math.max(0, selectedHosters.length - candidate.eligibleHosters.length), 0);
  const classifications = candidates.map(candidate => ({
    path: candidate.path,
    name: candidate.name,
    reason: reasons.get(normalizeAutomationPath(candidate.path)) || 'unavailable'
  }));
  const skippedReasons = new Set(['filter-rejected', 'processed', 'completion', 'history', 'upload-log', 'in-queue', 'inspection-duplicate', 'unavailable', 'size-limited', 'dismissed']);
  const summary = {
    found: candidates.length,
    filterMatched: matched.length,
    alreadyProcessed: processed.processedPaths.length + inspectionDuplicatePaths.size + ledgerProcessedPaths.size,
    processedByCompletion: ledgerProcessedPaths.size,
    processedByHistory: classifications.filter(entry => entry.reason === 'history').length,
    processedByUploadLog: classifications.filter(entry => entry.reason === 'upload-log').length,
    dismissedByUser: dismissalState.dismissedPaths.length,
    inQueue: classifications.filter(entry => entry.reason === 'in-queue' || entry.reason === 'inspection-duplicate').length,
    filterRejected: classifications.filter(entry => entry.reason === 'filter-rejected').length,
    unavailable: unavailablePaths.size,
    sizeLimitedJobs,
    acceptedFiles: selectedHosters.length === 0 ? plannedCandidates.length : actionableCandidates.length,
    selectedTargets: selectedHosters.length,
    resultingJobs,
    availableSlots,
    deferredFiles: deferredFiles.length
  };
  if (options.dryRun !== true) window.api.debugLog(`automation-eval trigger=${String(options.trigger || 'watcher')} found=${summary.found} admitted=${admittedFiles.length} completion=${summary.processedByCompletion} history=${summary.processedByHistory} log=${summary.processedByUploadLog} dismissed=${summary.dismissedByUser} queue=${summary.inQueue} filter=${summary.filterRejected} unavailable=${summary.unavailable} sizeLimitedJobs=${summary.sizeLimitedJobs} deferred=${summary.deferredFiles}`);
  return freezeAutomationValue({
    dryRun: options.dryRun === true,
    trigger: String(options.trigger || 'watcher'),
    evidenceGeneration,
    queueJobCount: currentJobCount,
    queueLimitJobs: normalizedSettings.queueLimitJobs,
    selectedHosters,
    ownedPendingPaths: [...ownedPendingPaths],
    candidates: plannedCandidates,
    classifications,
    admittedFiles,
    deferredFiles,
    summary,
    telemetryDelta: {
      detected: summary.found,
      queued: admittedFiles.length,
      skipped: classifications.filter(entry => skippedReasons.has(entry.reason)).length,
      deferred: deferredFiles.length,
      lastDetectedName: candidates.at(-1)?.name || ''
    }
  });
}

function createAutomationPreviewJob(file, hoster) {
  return {
    id: `preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file: file.path,
    fileName: file.name,
    hoster,
    status: 'preview',
    bytesUploaded: 0,
    bytesTotal: file.size || 0,
    speedKbs: 0,
    elapsed: 0,
    remaining: 0,
    error: null,
    result: null,
    attempt: 0,
    maxAttempts: 0,
    link: '',
    automationMtimeMs: file.mtimeMs,
    automationSize: file.size,
    sourceMtimeMs: file.mtimeMs,
    sourceFileIdentity: file.fileIdentity,
    sourceSize: file.size,
    automationAdmission: true
  };
}

function _automationTelemetryEquals(prev, next) {
  if (!prev || !next) return false;
  return prev.dateKey === next.dateKey
    && Number(prev.detected || 0) === Number(next.detected || 0)
    && Number(prev.queued || 0) === Number(next.queued || 0)
    && Number(prev.skipped || 0) === Number(next.skipped || 0)
    && Number(prev.deferred || 0) === Number(next.deferred || 0)
    && String(prev.lastDetectedName || '') === String(next.lastDetectedName || '')
    && (prev.lastDetectedAt ?? null) === (next.lastDetectedAt ?? null)
    && String(prev.lastError || '') === String(next.lastError || '')
    && (prev.lastErrorAt ?? null) === (next.lastErrorAt ?? null);
}

async function persistAutomationTelemetry(delta, options = {}) {
  const globalSettings = config.globalSettings || {};
  const folderSettings = globalSettings.folderMonitor || {};
  const prevTelemetry = folderSettings.telemetry;
  const telemetry = window.AutomationControl.applyTelemetryDelta(prevTelemetry, delta);
  if (_automationTelemetryEquals(prevTelemetry, telemetry)) {
    return { telemetry, warning: '' };
  }
  const nextSettings = {
    ...globalSettings,
    folderMonitor: { ...folderSettings, telemetry }
  };
  config.globalSettings = nextSettings;
  if (options.persist === false) {
    return { telemetry, warning: '' };
  }
  try {
    await saveGlobalSettingsTracked(nextSettings);
    return { telemetry, warning: '' };
  } catch {
    return { telemetry, warning: 'Telemetrie konnte nicht gespeichert werden.' };
  }
}

async function applyAutomationEvaluation(evaluation) {
  if (!evaluation || evaluation.dryRun === true) {
    return freezeAutomationValue({ admittedFiles: [], deferredFiles: [], paused: false, dryRun: true });
  }
  const manualPreview = evaluation.trigger === 'manual-host' || evaluation.trigger === 'manual-import';
  const paused = await isAutomationPaused();
  if (paused && !manualPreview) {
    return freezeAutomationValue({ admittedFiles: [], deferredFiles: evaluation.candidates || [], paused: true, dryRun: false });
  }
  let refreshedEvidence = null;
  if (Array.isArray(evaluation.candidates) && evaluation.candidates.length > 0
    && typeof automationEvidenceSnapshotGeneration === 'number'
    && Number.isFinite(evaluation.evidenceGeneration)
    && automationEvidenceSnapshotGeneration !== evaluation.evidenceGeneration
    && typeof loadReusableAutomationEvidenceSnapshot === 'function') {
    refreshedEvidence = await loadReusableAutomationEvidenceSnapshot();
  }
  const selectedHosters = Array.from(new Set((manualPreview
    ? evaluation.selectedHosters
    : config.globalSettings?.folderMonitor?.hosters || [])
    .map(value => String(value || '').trim())
    .filter(Boolean)));
  const liveCandidates = evaluation.candidates.map(file => {
    const completedHosters = new Set((Array.isArray(file.completedHosters) ? file.completedHosters : []).map(hoster => String(hoster || '').toLowerCase()));
    const eligibleHosters = window.ImportPreflight.getEligibleImportHosters(file, selectedHosters, hosterSettings)
      .filter(hoster => !completedHosters.has(String(hoster).toLowerCase()));
    return {
      path: file.path,
      name: file.name,
      size: file.size,
      mtimeMs: file.mtimeMs,
      fileIdentity: file.fileIdentity,
      eligibleHosters,
      eligibleJobCount: eligibleHosters.length,
      completedHosters: [...completedHosters]
    };
  });
  const liveDismissedPaths = refreshedEvidence
    ? new Set(window.AutomationControl.classifyAutomationDismissals({
        candidates: liveCandidates,
        dismissals: refreshedEvidence.automationDismissals
      }).dismissedPaths.map(normalizeAutomationPath))
    : new Set();
  const sessionCompletions = typeof sessionAutomationCompletions !== 'undefined' && sessionAutomationCompletions instanceof Map
    ? [...sessionAutomationCompletions.values()]
    : [];
  const liveCompletionRows = refreshedEvidence
    ? (typeof mergeSessionAutomationCompletions === 'function'
        ? mergeSessionAutomationCompletions(refreshedEvidence.automationCompletions)
        : (Array.isArray(refreshedEvidence.automationCompletions) ? refreshedEvidence.automationCompletions : []))
    : sessionCompletions;
  const liveCompletionState = liveCompletionRows.length > 0
    ? window.AutomationControl.classifyAutomationCompletionLedger({
        candidates: liveCandidates,
        completionRows: liveCompletionRows
      })
    : null;
  const liveCompletedPaths = new Set((liveCompletionState?.processedPaths || []).map(normalizeAutomationPath));
  const liveCompletedHostersByPath = new Map((liveCompletionState?.completedByPath || []).map(entry => [normalizeAutomationPath(entry.path), new Set(entry.hosters)]));
  const replannedCandidates = liveCandidates.map(file => {
    const key = normalizeAutomationPath(file.path);
    const newlyCompleted = liveCompletedHostersByPath.get(key) || new Set();
    const completedHosters = new Set([...file.completedHosters, ...newlyCompleted]);
    const eligibleHosters = file.eligibleHosters.filter(hoster => !completedHosters.has(String(hoster).toLowerCase()));
    return {
      ...file,
      eligibleHosters,
      eligibleJobCount: eligibleHosters.length,
      completedHosters: [...completedHosters]
    };
  });
  const ownedPendingPaths = new Set(Array.isArray(evaluation.ownedPendingPaths) ? evaluation.ownedPendingPaths : []);
  const currentPaths = new Set([
    ...automationBlockingPaths(replannedCandidates),
    ..._pendingFiles.filter(file => !ownedPendingPaths.has(normalizeAutomationPath(file.path))).map(file => file.path)
  ].map(normalizeAutomationPath));
  const candidates = replannedCandidates.filter(candidate => {
    const key = normalizeAutomationPath(candidate.path);
    return !currentPaths.has(key) && !liveDismissedPaths.has(key) && !liveCompletedPaths.has(key);
  });
  if (selectedHosters.length === 0) {
    if (candidates.length > 0) {
      _pendingFiles.push(...candidates.map(file => ({ path: file.path, name: file.name, size: file.size, mtimeMs: file.mtimeMs, fileIdentity: file.fileIdentity })));
      mergePendingImportInspection({
        candidateCount: evaluation.summary.filterMatched,
        duplicateCount: evaluation.summary.alreadyProcessed,
        unavailableCount: evaluation.summary.unavailable,
        accepted: candidates
      });
      markPendingFolderMonitorFiles(candidates, config.globalSettings?.folderMonitor?.autoStart === true);
      if (document.getElementById('hosterModal')?.style.display === 'flex') renderHosterModal();
      else openHosterModal();
    }
    return freezeAutomationValue({ admittedFiles: [], deferredFiles: [], paused, awaitingHostSelection: candidates.length > 0 });
  }
  const normalizedSettings = automationSettings();
  const currentJobCount = window.AutomationControl.countAutomaticQueueJobs(queueJobs);
  const admission = window.AutomationControl.planAtomicAdmissions({
    candidates: candidates.filter(candidate => candidate.eligibleJobCount > 0),
    currentJobCount,
    queueLimitJobs: normalizedSettings.queueLimitJobs
  });
  const admittedPaths = new Set(admission.admittedPaths.map(normalizeAutomationPath));
  const deferredPaths = new Set(admission.deferredPaths.map(normalizeAutomationPath));
  const admittedFiles = candidates.filter(candidate => admittedPaths.has(normalizeAutomationPath(candidate.path)));
  const deferredFiles = candidates.filter(candidate => deferredPaths.has(normalizeAutomationPath(candidate.path)));
  const dynamicPaths = new Set(replannedCandidates.map(candidate => normalizeAutomationPath(candidate.path)));
  const dynamicReasons = new Map();
  for (const candidate of replannedCandidates) {
    const key = normalizeAutomationPath(candidate.path);
    if (currentPaths.has(key)) dynamicReasons.set(key, 'inspection-duplicate');
    else if (liveDismissedPaths.has(key)) dynamicReasons.set(key, 'dismissed');
    else if (liveCompletedPaths.has(key)) dynamicReasons.set(key, 'completion');
    else if (candidate.eligibleJobCount === 0) dynamicReasons.set(key, 'size-limited');
    else if (admittedPaths.has(key)) dynamicReasons.set(key, 'admitted');
    else dynamicReasons.set(key, 'deferred');
  }
  const classifications = (evaluation.classifications || []).map(entry => dynamicPaths.has(normalizeAutomationPath(entry.path))
    ? { ...entry, reason: dynamicReasons.get(normalizeAutomationPath(entry.path)) }
    : entry);
  const skippedReasons = new Set(['filter-rejected', 'processed', 'completion', 'history', 'upload-log', 'in-queue', 'inspection-duplicate', 'unavailable', 'size-limited', 'dismissed']);
  const isReconcileQueueNoOp = admittedFiles.length === 0
    && deferredFiles.length === 0
    && classifications.every(entry => entry.reason === 'in-queue' || entry.reason === 'inspection-duplicate');
  const hadLastError = Boolean(config.globalSettings?.folderMonitor?.telemetry?.lastError);
  const telemetryDelta = isReconcileQueueNoOp
    ? {
        detected: 0,
        queued: 0,
        skipped: 0,
        deferred: 0,
        ...(hadLastError ? { lastError: '' } : {})
      }
    : {
        detected: classifications.length,
        queued: admittedFiles.length,
        skipped: classifications.filter(entry => skippedReasons.has(entry.reason)).length,
        deferred: deferredFiles.length,
        lastDetectedName: evaluation.telemetryDelta?.lastDetectedName || '',
        ...(hadLastError ? { lastError: '' } : {})
      };
  if (admittedFiles.length === 0) {
    const shouldPersist = deferredFiles.length > 0 || hadLastError;
    const telemetryResult = await persistAutomationTelemetry(telemetryDelta, { persist: shouldPersist });
    return freezeAutomationValue({
      ok: telemetryResult.warning === '',
      error: null,
      warning: telemetryResult.warning || null,
      admittedFiles: [],
      deferredFiles,
      paused,
      dryRun: false,
      plannedJobs: 0
    });
  }
  const newJobs = admittedFiles.flatMap(file => file.eligibleHosters.map(hoster => createAutomationPreviewJob(file, hoster)));
  for (const file of admittedFiles) {
    if (!file.fileIdentity) continue;
    const key = normalizeAutomationPath(file.path);
    queueJobs = queueJobs.filter(job => normalizeAutomationPath(job.file) !== key || job.sourceFileIdentity === file.fileIdentity);
    selectedFiles = selectedFiles.filter(entry => normalizeAutomationPath(entry.path) !== key || entry.fileIdentity === file.fileIdentity);
    for (const hoster of file.eligibleHosters) {
      _completedUploadKeys.delete(`${file.path}|${hoster}`);
      _suppressedPreviewKeys.delete(`${file.path}|${hoster}`);
    }
  }
  queueJobs.push(...newJobs);
  rebuildJobIndex();
  _queueStatsCache = null;
  renderHosterSummary();
  renderQueueTable();
  updateUploadView({ rebuildPreview: false });
  updateStatusBar();
  updateStatsPanel();
  persistQueueStateSoon(true);
  const action = paused && manualPreview ? 'queue' : resolveFolderMonitorQueueAction({
    autoStart: config.globalSettings?.folderMonitor?.autoStart === true,
    uploading,
    healthCheckRunning
  });
  if (action === 'inject') {
    if (await isAutomationPaused()) {
      return freezeAutomationValue({ ok: false, error: 'Automatik ist pausiert', warning: null, admittedFiles: [], deferredFiles, paused: true, dryRun: false });
    }
    const addRequest = createAddJobsRequest(newJobs);
    const cleanupPreparation = addRequest.cleanupPreparation;
    try {
      const result = await submitAddJobsRequest(addRequest);
      if (result?.error) {
        restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
        const error = sanitizeUploadControlError(result.error, 'Jobs konnten nicht hinzugefügt werden.');
        return freezeAutomationValue({ ok: false, error, warning: null, admittedFiles: [], deferredFiles, paused: /pausiert/i.test(error), dryRun: false });
      }
      const outcome = applyAddJobsOutcome(newJobs, result, {
        analysis: addRequest,
        cleanupStates: cleanupPreparation.rollbackStates
      });
      if (!outcome.consistent) {
        renderQueueTable();
        persistQueueStateSoon(true);
        return freezeAutomationValue({ ok: false, error: 'Jobs konnten nicht eindeutig bestätigt werden.', warning: null, admittedFiles: [], deferredFiles, paused: false, dryRun: false });
      }
      applyAddJobsFingerprints(addRequest, result?.sourceCleanupFingerprints);
    } catch {
      restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
      return freezeAutomationValue({ ok: false, error: 'Jobs konnten nicht hinzugefügt werden.', warning: null, admittedFiles: [], deferredFiles, paused: false, dryRun: false });
    }
    renderQueueTable();
    persistQueueStateSoon(true);
  } else if (action === 'start') {
    const result = await startUpload({ _automationStart: true });
    if (result?.ok === false) {
      return freezeAutomationValue({ ok: false, error: result.error, warning: null, admittedFiles: [], deferredFiles, paused: /pausiert/i.test(result.error), dryRun: false });
    }
  }
  const telemetryResult = await persistAutomationTelemetry(telemetryDelta);
  return freezeAutomationValue({
    ok: telemetryResult.warning === '',
    error: null,
    warning: telemetryResult.warning || null,
    admittedFiles,
    deferredFiles,
    paused,
    dryRun: false,
    plannedJobs: admission.plannedJobs
  });
}

async function runFolderMonitorTestScan() {
  const result = await window.api.folderMonitorTestScan();
  if (result?.error) {
    throw new Error(localizeUiText(result.error) + (result.errorCode ? ` (${result.errorCode})` : ''));
  }
  return evaluateAutomationCandidates(result?.files || [], { dryRun: true, trigger: result?.trigger || 'test' });
}

const automationStatePresentation = Object.freeze({
  inactive: Object.freeze({ label: 'Inaktiv', className: 'state-inactive' }),
  active: Object.freeze({ label: 'Aktiv', className: 'state-active' }),
  paused: Object.freeze({ label: 'Pausiert', className: 'state-paused' }),
  'queue-limited': Object.freeze({ label: 'Queue-Limit erreicht', className: 'state-queue-limited' }),
  disconnected: Object.freeze({ label: 'Ordner getrennt', className: 'state-disconnected' }),
  error: Object.freeze({ label: 'Fehler', className: 'state-error' })
});

const automationTestMetricDefinitions = Object.freeze([
  Object.freeze(['found', 'Gefundene Dateien']),
  Object.freeze(['filterMatched', 'Passend zum Dateifilter']),
  Object.freeze(['alreadyProcessed', 'Bereits verarbeitet']),
  Object.freeze(['processedByCompletion', 'Bereits hochgeladen laut Abschlussnachweis']),
  Object.freeze(['processedByHistory', 'Bereits im Verlauf']),
  Object.freeze(['processedByUploadLog', 'Bereits im Upload-Log']),
  Object.freeze(['inQueue', 'Bereits in Warteschlange oder Auswahl']),
  Object.freeze(['filterRejected', 'Vom Dateifilter ausgeschlossen']),
  Object.freeze(['unavailable', 'Fehlend, leer oder nicht lesbar']),
  Object.freeze(['sizeLimitedJobs', 'Durch Größenlimits ausgeschlossen']),
  Object.freeze(['acceptedFiles', 'Akzeptierte Dateien']),
  Object.freeze(['selectedTargets', 'Ausgewählte Ziele']),
  Object.freeze(['resultingJobs', 'Entstehende Upload-Jobs']),
  Object.freeze(['availableSlots', 'Verfügbare Jobs bis zum Queue-Limit']),
  Object.freeze(['deferredFiles', 'Aktuell zurückzustellende Dateien'])
]);

function automationTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function formatAutomationNumber(value) {
  const numeric = Number(value);
  return new Intl.NumberFormat(getUiLocale(), { maximumFractionDigits: 0 }).format(Number.isFinite(numeric) ? Math.max(0, numeric) : 0);
}

function formatAutomationDateTime(value) {
  const timestamp = automationTimestamp(value);
  if (!timestamp) return localizeUiText('Nie');
  return new Intl.DateTimeFormat(getUiLocale(), { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(timestamp));
}

function setAutomationText(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}

let _automationSnapshotDirty = false;
let _lastAutomationSnapshot = null;
let _lastAutomationContextBlocked = null;

function _isSettingsTabActive() {
  const view = document.getElementById('settings-view');
  return !!(view && view.classList.contains('active'));
}

function renderAutomationStatusSnapshot(snapshot) {
  if (!snapshot) return snapshot;
  _lastAutomationSnapshot = snapshot;
  if (!_isSettingsTabActive()) {
    _automationSnapshotDirty = true;
    return snapshot;
  }
  const card = document.getElementById('automationStatusCard');
  if (!card) return snapshot;
  _automationSnapshotDirty = false;
  const presentation = automationStatePresentation[snapshot.state] || automationStatePresentation.inactive;
  const badge = document.getElementById('automationStateBadge');
  if (badge) {
    const nextClass = `automation-state-badge ${presentation.className}`;
    if (badge.className !== nextClass) badge.className = nextClass;
    const nextLabel = localizeUiText(presentation.label);
    const badgeText = badge.querySelector('.automation-state-text');
    if (badgeText) {
      if (badgeText.textContent !== nextLabel) badgeText.textContent = nextLabel;
    } else if (badge.textContent !== nextLabel) {
      badge.textContent = nextLabel;
    }
  }
  if (card.dataset.state !== snapshot.state) card.dataset.state = snapshot.state;
  const queueLimit = snapshot.queueLimitJobs === 0
    ? localizeUiText('Unbegrenzt')
    : formatAutomationNumber(snapshot.queueLimitJobs);
  const queueText = `${formatAutomationNumber(snapshot.currentJobCount)} / ${queueLimit}`;
  setAutomationText('automationQueueMeter', queueText);
  const queueBar = document.getElementById('automationQueueMeterBar');
  if (queueBar) {
    const percentage = snapshot.queueLimitJobs === 0
      ? 0
      : Math.min(100, Math.max(0, snapshot.currentJobCount / Math.max(1, snapshot.queueLimitJobs) * 100));
    const widthStr = `${percentage}%`;
    if (queueBar.style.width !== widthStr) queueBar.style.width = widthStr;
  }
  const queueTrack = document.getElementById('automationQueueMeterTrack');
  if (queueTrack) {
    if (snapshot.queueLimitJobs === 0) {
      queueTrack.removeAttribute('aria-valuenow');
      queueTrack.removeAttribute('aria-valuemax');
    } else {
      queueTrack.setAttribute('aria-valuenow', String(Math.min(snapshot.currentJobCount, snapshot.queueLimitJobs)));
      queueTrack.setAttribute('aria-valuemax', String(snapshot.queueLimitJobs));
    }
    queueTrack.setAttribute('aria-valuetext', queueText);
  }
  const telemetry = snapshot.telemetry || {};
  setAutomationText('automationMonitoringSince', snapshot.running === true ? formatAutomationDateTime(snapshot.startedAt) : localizeUiText('Nie'));
  setAutomationText('automationFolderReachable', snapshot.reachable === null || snapshot.reachable === undefined ? '-' : localizeUiText(snapshot.reachable ? 'Ja' : 'Nein'));
  setAutomationText('automationLastDetectedFile', telemetry.lastDetectedName || localizeUiText('Keine Datei erkannt'));
  setAutomationText('automationDetectedToday', formatAutomationNumber(telemetry.detected));
  setAutomationText('automationQueuedToday', formatAutomationNumber(telemetry.queued));
  setAutomationText('automationSkippedToday', formatAutomationNumber(telemetry.skipped));
  setAutomationText('automationDeferredToday', formatAutomationNumber(telemetry.deferred));
  setAutomationText('automationLastReconcile', formatAutomationDateTime(snapshot.lastReconcileAt));
  setAutomationText('automationNextReconcile', formatAutomationDateTime(snapshot.nextReconcileAt));
  const errorRow = document.getElementById('automationLastErrorRow');
  const errorText = String(snapshot.error || telemetry.lastError || '');
  if (errorRow) errorRow.hidden = errorText.length === 0;
  setAutomationText('automationLastError', errorText ? localizeUiText(errorText) : '');
  const pauseNotice = document.getElementById('automationPauseNotice');
  if (pauseNotice) {
    pauseNotice.hidden = !snapshot.paused;
    const pauseText = snapshot.paused ? `${localizeUiText('Automatik pausiert seit')} ${formatAutomationDateTime(snapshot.pausedAt)}. ${localizeUiText('Laufende Uploads werden sofort abgebrochen. Beim Fortsetzen starten diese Dateien von vorn; abgeschlossene Uploads bleiben erhalten.')}` : '';
    if (pauseNotice.textContent !== pauseText) pauseNotice.textContent = pauseText;
  }
  return snapshot;
}

function ensureAutomationPauseResumeButton() {
  const existing = document.getElementById('automationPauseResumeBtn') || document.getElementById('finishStopBtn');
  if (!existing) return null;
  if (existing.id !== 'automationPauseResumeBtn') existing.id = 'automationPauseResumeBtn';
  existing.classList.add('automation-pause-resume-btn');
  let label = existing.querySelector('.automation-pause-resume-label');
  if (!label) {
    label = document.createElement('span');
    label.className = 'automation-pause-resume-label';
    existing.appendChild(label);
  }
  return existing;
}

function syncAutomationPauseResumeButton(snapshot) {
  const button = ensureAutomationPauseResumeButton();
  if (!button || !snapshot) return;
  const label = snapshot.paused === true ? 'Automatik fortsetzen' : 'Automatik pausieren';
  const localized = localizeUiText(label);
  const text = button.querySelector('.automation-pause-resume-label');
  if (text && text.textContent !== localized) text.textContent = localized;
  if (button.title !== localized) button.title = localized;
  if (button.getAttribute('aria-label') !== localized) button.setAttribute('aria-label', localized);
  button.classList.toggle('automation-resume', snapshot.paused === true);
  if (button.disabled !== automationPauseResumeBusy) button.disabled = automationPauseResumeBusy;
  const settingsButton = document.getElementById('automationSettingsPauseResumeBtn');
  if (settingsButton) {
    if (settingsButton.textContent !== localized) settingsButton.textContent = localized;
    const nextDisabled = automationPauseResumeBusy || snapshot.statusAvailable !== true;
    if (settingsButton.disabled !== nextDisabled) settingsButton.disabled = nextDisabled;
    const nextTitle = localizeUiText('Laufende Uploads werden sofort abgebrochen. Beim Fortsetzen starten diese Dateien von vorn; abgeschlossene Uploads bleiben erhalten.');
    if (settingsButton.title !== nextTitle) settingsButton.title = nextTitle;
  }
}

function syncAutomationContextStartControls(blocked) {
  const nextBlocked = Boolean(blocked);
  if (_lastAutomationContextBlocked === nextBlocked) return;
  _lastAutomationContextBlocked = nextBlocked;
  document.querySelectorAll('[data-action="start-selected"], [data-action="retry-selected"]').forEach(element => {
    element.setAttribute('aria-disabled', String(nextBlocked));
    element.classList.toggle('ctx-item-disabled', nextBlocked);
  });
}

function refreshAutomationControlCenter() {
  const snapshot = createAutomationStatusSnapshot();
  updateQueueActionButtons(snapshot);
  return snapshot;
}

function setAutomationTestBackgroundInert(active) {
  const overlay = document.getElementById('automationTestOverlay');
  if (!overlay) return;
  if (active) {
    if (automationTestInertState.length > 0) return;
    automationTestInertState = Array.from(document.body.children)
      .filter(element => element !== overlay && !(typeof element.contains === 'function' && element.contains(overlay)) && 'inert' in element)
      .map(element => ({ element, inert: element.inert }));
    automationTestInertState.forEach(({ element }) => { element.inert = true; });
    return;
  }
  automationTestInertState.forEach(({ element, inert }) => {
    if (element.isConnected) element.inert = inert;
  });
  automationTestInertState = [];
}

function ensureAutomationTestOverlay() {
  let overlay = document.getElementById('automationTestOverlay');
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.id = 'automationTestOverlay';
  overlay.className = 'modal-overlay automation-test-overlay';
  overlay.style.display = 'none';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.setAttribute('aria-busy', 'false');
  overlay.innerHTML = `
    <section class="modal-card automation-test-modal" role="dialog" aria-modal="true" aria-labelledby="automationTestTitle" aria-describedby="automationTestDescription" tabindex="-1">
      <header class="modal-header automation-test-header">
        <div>
          <h3 id="automationTestTitle">Test der Ordnerüberwachung</h3>
          <p id="automationTestDescription">Der Test verändert weder Queue noch Einstellungen.</p>
        </div>
      </header>
      <div class="modal-body automation-test-body">
        <div class="automation-test-loading" id="automationTestSpinner" hidden>
          <span class="automation-test-spinner" aria-hidden="true"></span>
          <span>Ordner wird geprüft…</span>
        </div>
        <div class="automation-test-metrics" id="automationTestMetrics">
          ${automationTestMetricDefinitions.map(([key, label]) => `
            <div class="automation-test-metric" data-automation-test-metric="${key}">
              <span class="automation-test-label">${label}</span>
              <strong class="automation-test-value">0</strong>
            </div>`).join('')}
        </div>
        <p class="automation-test-error" id="automationTestError" role="alert" hidden></p>
      </div>
      <footer class="modal-footer automation-test-footer">
        <button class="btn btn-secondary" id="automationTestCloseBtn" type="button">Schließen</button>
      </footer>
    </section>`;
  document.body.appendChild(overlay);
  document.getElementById('automationTestCloseBtn')?.addEventListener('click', closeAutomationTestOverlay);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) closeAutomationTestOverlay();
  });
  document.addEventListener('keydown', handleAutomationTestKeydown, true);
  return overlay;
}

function renderAutomationTestViewState(state = automationTestViewState) {
  const overlay = ensureAutomationTestOverlay();
  automationTestViewState = freezeAutomationValue({
    loading: state.loading === true,
    summary: state.summary || null,
    error: String(state.error || '')
  });
  overlay.setAttribute('aria-busy', automationTestViewState.loading ? 'true' : 'false');
  const spinner = document.getElementById('automationTestSpinner');
  const metrics = document.getElementById('automationTestMetrics');
  const error = document.getElementById('automationTestError');
  if (spinner) spinner.hidden = !automationTestViewState.loading;
  if (metrics) metrics.hidden = automationTestViewState.loading;
  if (error) {
    error.hidden = automationTestViewState.error.length === 0;
    error.textContent = automationTestViewState.error ? localizeUiText(automationTestViewState.error) : '';
  }
  setAutomationText('automationTestTitle', localizeUiText('Test der Ordnerüberwachung'));
  setAutomationText('automationTestDescription', localizeUiText('Der Test verändert weder Queue noch Einstellungen.'));
  setAutomationText('automationTestCloseBtn', localizeUiText('Schließen'));
  for (const [key, label] of automationTestMetricDefinitions) {
    const row = document.querySelector(`[data-automation-test-metric="${key}"]`);
    const labelElement = row?.querySelector('.automation-test-label');
    const valueElement = row?.querySelector('.automation-test-value');
    if (labelElement) labelElement.textContent = localizeUiText(label);
    if (valueElement) {
      const value = automationTestViewState.summary?.[key];
      valueElement.textContent = key === 'availableSlots' && value === null
        ? localizeUiText('Unbegrenzt')
        : formatAutomationNumber(value);
    }
  }
  const button = document.getElementById('automationTestBtn');
  if (button) button.disabled = automationTestViewState.loading;
  return automationTestViewState;
}

function refreshAutomationTestOverlay() {
  if (!document.getElementById('automationTestOverlay')) return automationTestViewState;
  return renderAutomationTestViewState(automationTestViewState);
}

function openAutomationTestOverlay() {
  const overlay = ensureAutomationTestOverlay();
  automationTestReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay.style.display = 'flex';
  overlay.setAttribute('aria-hidden', 'false');
  setAutomationTestBackgroundInert(true);
  document.getElementById('automationTestCloseBtn')?.focus();
  return overlay;
}

function closeAutomationTestOverlay() {
  const overlay = document.getElementById('automationTestOverlay');
  if (!overlay || overlay.style.display === 'none') return;
  const canceledLoading = automationTestViewState.loading === true;
  automationTestGeneration++;
  overlay.style.display = 'none';
  overlay.setAttribute('aria-hidden', 'true');
  if (canceledLoading) renderAutomationTestViewState({ loading: false, summary: null, error: '' });
  setAutomationTestBackgroundInert(false);
  const returnFocus = automationTestReturnFocus;
  automationTestReturnFocus = null;
  if (returnFocus?.isConnected) returnFocus.focus();
}

function handleAutomationTestKeydown(event) {
  const overlay = document.getElementById('automationTestOverlay');
  if (!overlay || overlay.style.display !== 'flex') return;
  const dialog = overlay.querySelector('[role="dialog"]');
  const closeButton = document.getElementById('automationTestCloseBtn');
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeAutomationTestOverlay();
    return;
  }
  if (event.key === 'Tab') {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeButton?.focus();
    return;
  }
  if (dialog && !dialog.contains(event.target)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeButton?.focus();
  }
}

async function runAutomationTestOverlay() {
  openAutomationTestOverlay();
  const generation = ++automationTestGeneration;
  renderAutomationTestViewState({ loading: true, summary: null, error: '' });
  try {
    const evaluation = await runFolderMonitorTestScan();
    if (generation !== automationTestGeneration) return;
    renderAutomationTestViewState({ loading: false, summary: evaluation.summary, error: '' });
  } catch (error) {
    const detail = automationErrorDetail(error);
    window.api.debugLog(`automation-test failed: ${detail}`);
    if (generation !== automationTestGeneration) return;
    renderAutomationTestViewState({ loading: false, summary: null, error: `${localizeUiText('Ordnerüberwachung konnte nicht getestet werden.')} ${localizeUiText(detail)}` });
  }
}

let automationJobResumePromise = null;

async function resumeAutomationPausedJobs(guard) {
  if (automationJobResumePromise) return automationJobResumePromise;
  const operation = (async () => {
    if (guard) await guard();
    const jobs = queueJobs.filter(job => job.automationPaused === true && (
      job.status === 'queued' || (job.status === 'aborted' && job.error === 'Warteschlange angehalten')
    ));
    if (!jobs.length) return { started: false };
    return startSelectedUpload(jobs, guard ? { guard } : undefined);
  })();
  automationJobResumePromise = operation;
  try { return await operation; }
  finally { if (automationJobResumePromise === operation) automationJobResumePromise = null; }
}

window.resumeAutomationPausedJobs = resumeAutomationPausedJobs;

async function toggleAutomationPauseResume() {
  if (automationPauseResumeBusy) return;
  const snapshot = createAutomationStatusSnapshot();
  const resume = snapshot.paused === true;
  const cancelGenBeforePause = _cancelUploadGen;
  const pausingJobIds = resume
    ? null
    : new Set(queueJobs
      .filter(job => ['queued', 'getting-server', 'uploading', 'retrying'].includes(job.status))
      .map(job => job.id));
  if (!resume) _cancelAutoRetry(true);
  automationPauseResumeBusy = true;
  updateQueueActionButtons(snapshot);
  try {
    const result = resume
      ? await window.api.automationResume()
      : await window.api.automationPauseAfterActive();
    if (result?.error) throw new Error(result.error);
    applyAutomationRuntimeStatus({ ...result, paused: resume ? false : true });
    if (resume) {
      await resumeAutomationPausedJobs();
    } else {
      _cancelAutoRetry(true);
      if (_cancelUploadGen === cancelGenBeforePause) {
        for (const job of queueJobs) {
          if (pausingJobIds.has(job.id) && ['queued', 'getting-server', 'uploading', 'retrying'].includes(job.status)) {
            job.automationPaused = true;
          }
        }
      }
      queuePersistThrottle.cancel();
      await persistQueueStateNow();
      if (uploading) {
        lastUploadStats.state = 'stopping';
        updateStatusBar();
      }
      showCopyToast(localizeUiText('Automatik und Warteschlange pausiert. Fortsetzen ist unter Einstellungen → Automatik jederzeit möglich.'), 6500);
    }
  } catch {
    showCopyToast(localizeUiText(resume ? 'Automatik konnte nicht fortgesetzt werden.' : 'Automatik konnte nicht pausiert werden.'), 6000, 'error');
  } finally {
    automationPauseResumeBusy = false;
    refreshAutomationControlCenter();
  }
}

window.evaluateAutomationCandidates = evaluateAutomationCandidates;
window.applyAutomationEvaluation = applyAutomationEvaluation;
window.createAutomationStatusSnapshot = createAutomationStatusSnapshot;
window.runFolderMonitorTestScan = runFolderMonitorTestScan;

function surfaceAutomationOutcome(result) {
  if (result?.ok !== false) return '';
  const message = result.warning || result.error || 'Automatische Aufnahme konnte nicht abgeschlossen werden.';
  const localized = localizeUiText(message);
  showCopyToast(localized, 6500);
  return localized;
}

async function processFolderMonitorFiles(files, evidenceSnapshot = null) {
  window.api.debugLog('folder-monitor: received ' + files.length + ' file(s)');
  const evaluation = await evaluateAutomationCandidates(files, {
    dryRun: false,
    trigger: 'watcher',
    evidenceSnapshot,
    reuseEvidenceSnapshot: !evidenceSnapshot
  });
  const result = await applyAutomationEvaluation(evaluation);
  surfaceAutomationOutcome(result);
  return result;
}

async function drainFolderMonitorFiles() {
  let result = freezeAutomationValue({ admittedFiles: [], deferredFiles: [], paused: false, dryRun: false });
  while (automationEventQueue.size > 0) {
    const entries = [...automationEventQueue.entries()].slice(0, automationEventBatchSize);
    for (const [key] of entries) {
      automationEventQueue.delete(key);
      automationEventInFlight.add(key);
    }
    try {
      result = await processFolderMonitorFiles(entries.map(([, file]) => file));
    } finally {
      for (const [key] of entries) automationEventInFlight.delete(key);
    }
  }
  return result;
}

function handleFolderMonitorFiles(files) {
  for (const file of Array.isArray(files) ? files : []) {
    const candidate = normalizeAutomationCandidate(file, automationEventQueue.size);
    const key = normalizeAutomationPath(candidate.path);
    if (!key || automationEventQueue.has(key) || automationEventInFlight.has(key)) continue;
    automationEventQueue.set(key, candidate);
  }
  if (!automationEventDrainPromise) {
    automationEventDrainPromise = Promise.resolve()
      .then(drainFolderMonitorFiles)
      .finally(() => { automationEventDrainPromise = null; });
  }
  return automationEventDrainPromise;
}

// --- Init ---
async function init() {
  window.api.reportStartupPhase?.('config-requested');
  try {
    config = await window.api.getConfig();
  } catch (error) {
    await showAppAlert(error.message || String(error), 'Zugangsdaten gesperrt');
    throw error;
  }
  window.api.reportStartupPhase?.('config-loaded');
  try {
    await refreshAutomationRuntimeStatus();
  } catch {}
  window.api.reportStartupPhase?.('automation-status-loaded');
  setUiLanguage(config.globalSettings?.language);
  hosterSettings = config.hosterSettings || {};
  autoHealthCheckEnabled = loadAutoCheckPreference();
  if (config.globalSettings?.autoHealthCheckEnabled !== autoHealthCheckEnabled) {
    config.globalSettings = { ...(config.globalSettings || {}), autoHealthCheckEnabled };
    saveGlobalSettingsTracked({ autoHealthCheckEnabled }, { kind: 'save-global-settings-patch:autoHealthCheckEnabled' }).catch(() => {});
  }
  ensureAccountStatusEntries();
  syncSelectedUploadHosters();
  restoreQueueStateFromConfig();
  window.api.reportStartupPhase?.('evidence-requested');
  await _autoDeduplicateFromLog();
  window.api.reportStartupPhase?.('evidence-loaded');
  _hydrateMissingJobSizes();
  renderHosterSummary();
  renderHosterModal();
  renderSettings();
  if (!_startupQueueEvidenceAvailable) showCopyToast('Automatische Wiederaufnahme wurde wegen nicht verfügbarer Abschlussnachweise blockiert.', 9000, 'warning');
  renderAccounts();
  window.api.reportStartupPhase?.('layout-created');
  setupListeners();
  window.api.reportStartupPhase?.('listeners-ready');
  importEntryCoordinator.ready();
  restoreQueueColumnWidths();
  loadHistory();
  await window.AccountStatus.subscribeAccountPauseSnapshots(window.api, _applySessionFailedSnapshot);
  renderRecentUploadsPanel();
  updateUploadView({ rebuildPreview: queueJobs.length === 0 });
  updateStatusBar();
  const interruptedCount = queueJobs.filter(job => job.interrupted).length;
  if (interruptedCount > 0) showCopyToast(interruptedCount === 1 ? '1 unterbrochener Upload kann fortgesetzt werden.' : `${_formatUiInteger(interruptedCount)} unterbrochene Uploads können fortgesetzt werden.`, 7000);

  // Version display
  try {
    const version = await window.api.getVersion();
    setApplicationVersion(version);
  } catch {}

  window.api.onUploadProgress((data) => {
    handleProgress(data);
  });
  if (window.api.onUploadProgressBatch) window.api.onUploadProgressBatch(handleProgressBatch);
  window.api.onUploadBatchDone(async (data) => {
    const summary = data && data.summary ? data.summary : data;
    handleBatchDone(summary);
    if (data && data.finalizationId && window.api.completeUploadFinalization) {
      if (_doneRemovalCoalescer) _doneRemovalCoalescer.drainSync();
      queuePersistThrottle.cancel();
      try {
        await window.api.completeUploadFinalization({
          finalizationId: data.finalizationId,
          pendingQueue: data.preserveQueue === true || queueJobs.some((job) => !['done', 'skipped'].includes(job.status))
            ? buildPersistedQueueState()
            : null
        });
      } catch {}
    }
  });
  if (window.api.onPersistUploadQueue) {
    window.api.onPersistUploadQueue(async (data) => {
      const requestId = data && data.requestId;
      if (!requestId) return;
      let ok = false;
      if (closePreparationState === 'open') {
        try {
          if (_doneRemovalCoalescer) _doneRemovalCoalescer.drainSync();
          queuePersistThrottle.cancel();
          await persistQueueStateNow({ force: true });
          ok = true;
        } catch {}
      }
      try { await window.api.completeQueuePersist({ requestId, ok }); } catch {}
    });
  }
  window.api.onUploadStats((data) => {
    handleStats(data);
  });
  window.api.onShutdownCountdown(handleShutdownCountdown);
  window.api.onUploadLogFallback((data) => {
    const path = data && data.fallbackPath ? data.fallbackPath : '(Fallback)';
    showCopyToast(`Log-Pfad nicht beschreibbar - schreibe nach: ${path}`, 8000, 'warning');
  });
  window.api.onLogPathAutoUpdated((data) => {
    if (!data || !data.logFilePath) return;
    if (config && config.globalSettings) config.globalSettings.logFilePath = data.logFilePath;
    const input = document.getElementById('logFilePathInput');
    if (input) {
      input.value = data.logFilePath;
      _patchSettingsBaselineControl('logFilePathInput', data.logFilePath);
    }
    showCopyToast(`Log-Pfad automatisch auf funktionierenden Ordner gesetzt`, 5000);
  });
  window.api.onAccountRotationLog((entry) => {
    // Surface only the user-visible rotation events as toasts; full detail
    // goes to account-rotation.log. Keep it quiet otherwise.
    if (!entry || !entry.event) return;
    const hosterLabel = entry.hoster ? getHosterLabel(entry.hoster) : '';
    if (entry.event === 'rotate') {
      showCopyToast(`${hosterLabel}: Account-Wechsel → Fallback`);
    } else if (entry.event === 'rotation-end') {
      showCopyToast(`${hosterLabel}: Keine weiteren Fallback-Accounts verfügbar`);
    } else if (entry.event === 'final-error') {
      showCopyToast(`${hosterLabel}: Alle Accounts ausgeschöpft`);
    }
  });

  window.api.onFolderMonitorNewFiles(files => {
    handleFolderMonitorFiles(files).catch(error => {
      const message = automationErrorDetail(error);
      window.api.debugLog(`folder-monitor renderer evaluation failed: ${message}`);
      persistAutomationTelemetry({ lastError: message }).then(refreshAutomationControlCenter).catch(() => {});
    });
  });
  window.api.signalFolderMonitorReady();
  if (typeof window.api.onAutomationStatus === 'function') {
    window.api.onAutomationStatus(status => {
      applyAutomationRuntimeStatus(status);
      refreshAutomationControlCenter();
    });
  }

  // Account switched notification
  window.api.onAccountSwitched((data) => {
    window.api.debugLog(`account-switched: ${data.hoster} ${data.fromAccountId} -> ${data.toAccountId}`);
  });
  setInterval(_updateAccountPauseCountdowns, 1000);

  window.api.onDropTargetFiles((paths) => {
    enqueueDroppedPaths(paths).catch(console.error);
  });

  window.api.debugLog('init complete, all listeners registered');

  // Restore always-on-top state
  try {
    const onTop = await window.api.getAlwaysOnTop();
    alwaysOnTopState = !!onTop;
  } catch {}

  scheduleStartupAccountCheck();
  scheduleRestoredQueueAutoStart();
}

// --- Tab switching ---
let _historyDirty = false;
let _historyEverLoaded = false;
let _historyLoadInFlight = false;
let clampRecentPanelHeight = () => {};
function _isHistoryTabActive() {
  const tab = document.querySelector('.tab.active');
  return !!(tab && tab.dataset.view === 'history');
}
// Cache the tab/view collections once and use event delegation on the parent
// so tab switches don't trigger three querySelectorAll walks per click.
(() => {
  const tabs = Array.from(document.querySelectorAll('.tab'));
  const views = Array.from(document.querySelectorAll('.view'));
  const tabsByView = {};
  const viewsById = {};
  for (const t of tabs) tabsByView[t.dataset.view] = t;
  for (const v of views) viewsById[v.id] = v;
  let activeTab = tabs.find(t => t.classList.contains('active')) || tabs[0];
  const syncViewInteractivity = (activeViewEl) => {
    for (const v of views) {
      const isActive = v === activeViewEl;
      v.inert = !isActive;
      v.setAttribute?.('aria-hidden', String(!isActive));
    }
  };
  syncViewInteractivity(activeTab ? viewsById[`${activeTab.dataset.view}-view`] : null);

  const prefetchHistoryIfNeeded = () => {
    if (typeof loadHistory !== 'function' || _historyLoadInFlight) return;
    if (_historyDirty || !_historyEverLoaded) {
      loadHistory();
    }
  };

  const handle = (target) => {
    const tab = target.closest('.tab');
    if (!tab || tab === activeTab) return;
    syncTabIndicator(tab);
    tab.tabIndex = 0;
    if (activeTab) {
      activeTab.tabIndex = -1;
      activeTab.classList.remove('active');
      activeTab.setAttribute('aria-selected', 'false');
      const prevView = viewsById[`${activeTab.dataset.view}-view`];
      if (prevView) {
        prevView.classList.remove('active');
        prevView.inert = true;
        prevView.setAttribute?.('aria-hidden', 'true');
      }
    }
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
    const nextView = viewsById[`${tab.dataset.view}-view`];
    if (nextView) {
      nextView.classList.add('active');
      nextView.inert = false;
      nextView.setAttribute?.('aria-hidden', 'false');
    }
    if (tab.dataset.view === 'upload') {
      if (typeof window.ResizeObserver !== 'function') _applyFittedColumnWidths();
      requestAnimationFrame(clampRecentPanelHeight);
    }
    if (tab.dataset.view === 'settings' && _automationSnapshotDirty) {
      renderAutomationStatusSnapshot(_lastAutomationSnapshot || createAutomationStatusSnapshot());
    }
    if (tab.dataset.view !== 'history') closeHistoryRetentionMenu();
    activeTab = tab;
    const activeSidebarButton = nextView?.querySelector('.view-sidebar-navigation > .view-sidebar-item.active, .settings-navigation .settings-nav-button.active');
    if (activeSidebarButton && _ensureSidebarNavObserver()) {
      _observeSidebarNavigation(activeSidebarButton.closest('.view-sidebar-navigation, .settings-navigation'));
    } else {
      _syncSidebarIndicator(activeSidebarButton, true);
    }
    if (tab.dataset.view === 'history') window.UploadStatisticsView?.refresh(true);
    if (tab.dataset.view === 'history') {
      prefetchHistoryIfNeeded();
    }
  };

  const tabBar = tabs[0] && tabs[0].parentElement;
  const tabIndicator = tabBar?.querySelector('.tab-indicator');
  function syncTabIndicator(tab) {
    if (!tabIndicator || !tab) return;
    const width = tab.offsetWidth + 'px';
    const transform = 'translateX(' + tab.offsetLeft + 'px)';
    if (tabIndicator.style.width !== width) tabIndicator.style.width = width;
    if (tabIndicator.style.transform !== transform) tabIndicator.style.transform = transform;
  }
  if (tabBar) {
    if (tabIndicator) {
      let tabIndicatorResizeRaf = 0;
      let tabIndicatorTransitionRaf = 0;
      const syncTabIndicatorImmediate = (tab) => {
        if (tabIndicatorTransitionRaf) {
          window.cancelAnimationFrame(tabIndicatorTransitionRaf);
          tabIndicatorTransitionRaf = 0;
        }
        tabIndicator.style.transition = 'none';
        syncTabIndicator(tab);
        tabIndicatorTransitionRaf = requestAnimationFrame(() => {
          tabIndicatorTransitionRaf = 0;
          tabIndicator.style.transition = '';
        });
      };
      const scheduleTabIndicatorSync = () => {
        if (tabIndicatorResizeRaf) window.cancelAnimationFrame(tabIndicatorResizeRaf);
        tabIndicatorResizeRaf = window.requestAnimationFrame(() => {
          tabIndicatorResizeRaf = 0;
          syncTabIndicatorImmediate(activeTab);
        });
      };
      syncTabIndicatorImmediate(activeTab);
      if (typeof window.ResizeObserver === 'function') {
        const tabBarResizeObserver = new window.ResizeObserver(scheduleTabIndicatorSync);
        tabBarResizeObserver.observe(tabBar);
        tabs.forEach(tabButton => tabBarResizeObserver.observe(tabButton));
      } else {
        window.addEventListener('resize', scheduleTabIndicatorSync);
      }
    }
    tabBar.addEventListener('click', (e) => handle(e.target));
    const maybePrefetchHistory = (e) => {
      if (e.target?.closest?.('.tab')?.dataset?.view === 'history') {
        prefetchHistoryIfNeeded();
      }
    };
    tabBar.addEventListener('pointerover', maybePrefetchHistory);
    tabBar.addEventListener('pointerdown', maybePrefetchHistory);
    tabBar.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const current = Math.max(0, tabs.indexOf(activeTab));
      const next = e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? tabs.length - 1
          : (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus();
      handle(tabs[next]);
    });
  } else {
    // Fallback: bind per-tab if somehow no common parent
    tabs.forEach(t => t.addEventListener('click', () => handle(t)));
  }
})();

// --- Top menu bar (Datei / Einstellungen / Hilfe) ---
function initMenuBar() {
  const menuBar = document.getElementById('menuBar');
  if (!menuBar) return;
  let openMenu = null;

  const dropdowns = {};
  menuBar.querySelectorAll('[data-menu-dropdown]').forEach(d => { dropdowns[d.dataset.menuDropdown] = d; });
  const triggers = {};
  menuBar.querySelectorAll('[data-menu-trigger]').forEach(t => { triggers[t.dataset.menuTrigger] = t; });
  const panelTokens = new WeakMap();

  function openPanel(panel) {
    if (!panel) return;
    panelTokens.set(panel, (panelTokens.get(panel) || 0) + 1);
    panel.classList.remove('menu-closing', 'menu-opening');
    panel.style.display = '';
    void panel.offsetHeight;
    panel.classList.add('menu-opening');
  }

  function closePanel(panel) {
    if (!panel || window.getComputedStyle(panel).display === 'none') return;
    const token = (panelTokens.get(panel) || 0) + 1;
    panelTokens.set(panel, token);
    panel.classList.remove('menu-opening', 'menu-closing');
    void panel.offsetHeight;
    panel.classList.add('menu-closing');
    const finish = (event) => {
      if (event && event.target !== panel) return;
      if (!Object.is(panelTokens.get(panel), token)) return;
      panel.style.display = 'none';
      panel.classList.remove('menu-closing');
    };
    panel.addEventListener('animationend', finish, { once: true });
    setTimeout(finish, 220);
  }

  function closeMenus() {
    openMenu = null;
    for (const k in dropdowns) closePanel(dropdowns[k]);
    for (const k in triggers) triggers[k].classList.remove('open');
    menuBar.querySelectorAll('.menu-submenu-dropdown').forEach(closePanel);
    menuBar.querySelectorAll('.menu-submenu-trigger').forEach(trigger => trigger.setAttribute('aria-expanded', 'false'));
  }

  function openMenuNamed(name) {
    if (openMenu === name) return;
    closeMenus();
    openMenu = name;
    openPanel(dropdowns[name]);
    if (triggers[name]) triggers[name].classList.add('open');
    if (name === 'einstellungen') _syncMenuSettings();
  }

  menuBar.querySelectorAll('[data-menu-trigger]').forEach(trigger => {
    const name = trigger.dataset.menuTrigger;
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openMenu === name) closeMenus(); else openMenuNamed(name);
    });
    trigger.addEventListener('mouseenter', () => { if (openMenu && openMenu !== name) openMenuNamed(name); });
  });

  menuBar.querySelectorAll('.menu-submenu').forEach(sm => {
    const sub = sm.querySelector('.menu-submenu-dropdown');
    const trigger = sm.querySelector('.menu-submenu-trigger');
    let closeTimer = null;
    const cancelClose = () => { clearTimeout(closeTimer); closeTimer = null; };
    const opensLeft = () => window.getComputedStyle(sub).right !== 'auto';
    const openSubmenu = (focusFirst = false) => {
      cancelClose();
      if (trigger?.getAttribute('aria-expanded') !== 'true') openPanel(sub);
      trigger?.setAttribute('aria-expanded', 'true');
      if (focusFirst) requestAnimationFrame(() => sub.querySelector('[data-menu-action]')?.focus());
    };
    const closeSubmenu = () => {
      cancelClose();
      closePanel(sub);
      trigger?.setAttribute('aria-expanded', 'false');
    };
    sm.addEventListener('mouseenter', () => openSubmenu());
    sm.addEventListener('mouseleave', () => {
      cancelClose();
      closeTimer = setTimeout(() => {
        if (!sub.contains(document.activeElement)) closeSubmenu();
      }, 250);
    });
    sm.addEventListener('focusin', cancelClose);
    sm.addEventListener('focusout', (event) => {
      if (!sm.contains(event.relatedTarget) && !sm.matches(':hover')) closeSubmenu();
    });
    trigger?.addEventListener('click', (event) => {
      event.stopPropagation();
      openSubmenu();
    });
    trigger?.addEventListener('keydown', (event) => {
      if (!['Enter', ' ', opensLeft() ? 'ArrowLeft' : 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      openSubmenu(true);
    });
    sub.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' && event.key !== (opensLeft() ? 'ArrowRight' : 'ArrowLeft')) return;
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu();
      trigger?.focus();
    });
  });

  menuBar.querySelectorAll('[data-menu-action]').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = item.dataset.menuAction;
      closeMenus();
      _handleMenuAction(action);
    });
  });

  document.addEventListener('mousedown', (e) => { if (openMenu && !e.target.closest('.menu-bar')) closeMenus(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openMenu) closeMenus(); });

  _initMenuSettingsControls();
}

async function _handleMenuAction(action) {
  switch (action) {
    case 'add-files': document.getElementById('addFilesBtn')?.click(); break;
    case 'add-folder': document.getElementById('addFolderBtn')?.click(); break;
    case 'add-mega-links': openMegaImportModal(); break;
    case 'backup-export': doBackupExport({ fromMenu: true }); break;
    case 'backup-import': doBackupImport(); break;
    case 'online-backup-create': openOnlineBackupCreate(); break;
    case 'online-backup-restore': openOnlineBackupRestore(); break;
    case 'restart': if (await showAppConfirm({ title: 'Anwendung neu starten?', message: 'Nicht gespeicherte laufende Aktionen werden beendet.', confirmText: 'Neustart', danger: true })) Promise.resolve(window.api.restartApp()).catch(() => {}); break;
    case 'quit': Promise.resolve(window.api.quitApp()).catch(() => {}); break;
    case 'open-settings': document.querySelector('.tab[data-view="settings"]')?.click(); break;
    case 'open-log-folder': Promise.resolve(window.api.openLogFolder()).catch(() => {}); break;
    case 'support-bundle': {
      showCopyToast('Diagnose-Paket wird erstellt…');
      try {
        const res = await window.api.createSupportBundle();
        if (res && res.ok) showCopyToast(`Diagnose-Paket gespeichert (${(res.bytes / 1024).toFixed(1)} KB)`);
        else if (res && res.canceled) showCopyToast('Abgebrochen');
        else showCopyToast(`Fehler: ${(res && res.error) || 'unbekannt'}`, 6000, 'error');
      } catch (err) { showCopyToast(`Fehler: ${err.message || err}`, 6000, 'error'); }
      break;
    }
    case 'check-updates': {
      await requestUpdateCheck();
      break;
    }
  }
}

function _setHeaderUpdateLabel(text) {
  const button = document.getElementById('headerUpdateBtn');
  if (!button) return;
  const label = button.querySelector('[data-update-label], .header-update-label');
  if (label) label.textContent = text;
  else button.textContent = text;
}

function _syncHeaderUpdateState() {
  const button = document.getElementById('headerUpdateBtn');
  const slot = document.getElementById('headerUpdateSlot');
  const available = !!(_knownUpdateInfo && _knownUpdateInfo.available);
  const version = available ? String(_knownUpdateInfo.remoteVersion || '').replace(/^v/i, '') : '';
  const hint = _updateCheckBusy
    ? 'Suche nach Aktualisierungen…'
    : available
      ? `Update v${version || 'unbekannt'} verfügbar. Klicken zum Installieren.`
      : 'Nach Aktualisierungen suchen';
  if (slot) {
    slot.classList.toggle('is-visible', available);
    slot.setAttribute('aria-hidden', available ? 'false' : 'true');
  }
  if (button) {
    button.classList.toggle('update-available', available);
    button.classList.toggle('is-checking', _updateCheckBusy);
    button.disabled = !available || _updateCheckBusy;
    button.tabIndex = available ? 0 : -1;
    button.setAttribute('aria-busy', _updateCheckBusy ? 'true' : 'false');
    button.setAttribute('aria-label', hint);
    button.dataset.tooltip = hint;
    _setHeaderUpdateLabel(_updateCheckBusy ? 'Prüfen…' : (available ? 'Update verfügbar' : 'Update'));
  }
  const manualButton = document.getElementById('manualUpdateCheckBtn');
  if (manualButton) {
    manualButton.disabled = _updateCheckBusy;
    manualButton.setAttribute('aria-busy', _updateCheckBusy ? 'true' : 'false');
    manualButton.textContent = _updateCheckBusy ? 'Prüfe…' : (available ? 'Update verfügbar' : 'Nach Updates suchen');
  }
}

async function requestUpdateCheck({ forceRefresh = true } = {}) {
  if (!forceRefresh && _knownUpdateInfo && _knownUpdateInfo.available) {
    showUpdateBanner(_knownUpdateInfo);
    return _knownUpdateInfo;
  }
  if (_updateCheckBusy) return null;
  _updateCheckBusy = true;
  _syncHeaderUpdateState();
  try {
    const result = await window.api.checkForUpdate({ forceRefresh });
    if (result && result.available) {
      showUpdateBanner(result);
    } else if (result && result.error) {
      showCopyToast('Updateprüfung fehlgeschlagen', 6000, 'error');
    } else {
      _knownUpdateInfo = null;
      showCopyToast('Kein Update verfügbar');
    }
    return result;
  } catch {
    showCopyToast('Updateprüfung fehlgeschlagen', 6000, 'error');
    return null;
  } finally {
    _updateCheckBusy = false;
    _syncHeaderUpdateState();
  }
}

function _syncMenuSettings() {
  const gs = config.globalSettings || {};
  const pInput = document.getElementById('menuParallelInput');
  if (pInput) pInput.value = String(gs.parallelUploadCount ?? 0);
  const speedKbs = gs.globalMaxSpeedKbs || 0;
  const enabled = speedKbs > 0;
  const sCheck = document.getElementById('menuSpeedLimitCheck');
  const sInput = document.getElementById('menuSpeedInput');
  const sSpinner = document.getElementById('menuSpeedSpinner');
  if (sCheck) sCheck.checked = enabled;
  if (sInput) sInput.value = enabled ? String(+(speedKbs / 1000).toFixed(2)) : '0';
  if (sSpinner) sSpinner.classList.toggle('disabled', !enabled);
}

function _parseDecimalInput(raw) {
  const normalized = String(raw ?? '').trim().replace(',', '.');
  const num = parseFloat(normalized);
  return Number.isFinite(num) ? num : 0;
}

function _formatSpeedMbsValue(speedKbs) {
  const kbs = Math.max(0, Math.min(100000000, Math.round(Number(speedKbs) || 0)));
  return kbs > 0 ? String(+(kbs / 1000).toFixed(2)) : '0';
}

function _menuSaveParallel(v) {
  const n = Math.max(0, Math.min(100, parseInt(v, 10) || 0));
  const current = config.globalSettings?.parallelUploadCount ?? 0;
  if (current === n) return n;
  config.globalSettings = { ...(config.globalSettings || {}), parallelUploadCount: n };
  saveGlobalSettingsTracked({ parallelUploadCount: n }, { kind: 'save-global-settings-patch:parallelUploadCount' }).catch(() => {});
  const mirror = document.getElementById('parallelUploadCountInput');
  if (mirror) {
    mirror.value = String(n);
    _patchSettingsBaselineControl('parallelUploadCountInput', String(n));
  }
  return n;
}

function _menuSaveSpeedMbs(mbs, enabled) {
  const parsed = Math.max(0, Math.min(100000, _parseDecimalInput(mbs)));
  const kbs = enabled ? Math.round(parsed * 1000) : 0;
  const formatted = enabled ? String(+(parsed.toFixed(2))) : '0';
  const sInput = document.getElementById('menuSpeedInput');
  if (sInput) sInput.value = formatted;
  const current = config.globalSettings?.globalMaxSpeedKbs || 0;
  if (current === kbs) return;
  config.globalSettings = { ...(config.globalSettings || {}), globalMaxSpeedKbs: kbs };
  saveGlobalSettingsTracked({ globalMaxSpeedKbs: kbs }, { kind: 'save-global-settings-patch:globalMaxSpeedKbs' }).catch(() => {});
  const mirror = document.getElementById('globalMaxSpeedMbsInput');
  const mirrorValue = _formatSpeedMbsValue(kbs);
  if (mirror) {
    mirror.value = mirrorValue;
    _patchSettingsBaselineControl('globalMaxSpeedMbsInput', mirrorValue);
  }
}

function _initMenuSettingsControls() {
  const grid = document.getElementById('menuSettingsGrid');
  if (grid) grid.addEventListener('click', (e) => e.stopPropagation());

  const pInput = document.getElementById('menuParallelInput');
  if (pInput) {
    const save = () => { pInput.value = String(_menuSaveParallel(pInput.value)); };
    pInput.addEventListener('change', save);
    pInput.addEventListener('blur', save);
  }

  const sInput = document.getElementById('menuSpeedInput');
  const sCheck = document.getElementById('menuSpeedLimitCheck');
  const sSpinner = document.getElementById('menuSpeedSpinner');
  if (sCheck) sCheck.addEventListener('change', () => {
    if (sSpinner) sSpinner.classList.toggle('disabled', !sCheck.checked);
    _menuSaveSpeedMbs(sInput ? sInput.value : 0, sCheck.checked);
  });
  if (sInput) {
    const save = () => _menuSaveSpeedMbs(sInput.value, sCheck ? sCheck.checked : true);
    sInput.addEventListener('change', save);
    sInput.addEventListener('blur', save);
  }

  document.querySelectorAll('#menuSettingsGrid [data-spin]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = btn.dataset.spin;
      if (kind === 'parallel-up' || kind === 'parallel-down') {
        const cur = parseInt(pInput.value, 10) || 0;
        pInput.value = String(_menuSaveParallel(cur + (kind === 'parallel-up' ? 1 : -1)));
      } else if (kind === 'speed-up' || kind === 'speed-down') {
        const cur = _parseDecimalInput(sInput.value);
        const next = Math.max(0, +(cur + (kind === 'speed-up' ? 1 : -1)).toFixed(2));
        sInput.value = String(next);
        _menuSaveSpeedMbs(next, sCheck ? sCheck.checked : true);
      }
    });
  });
}

// --- Hoster selection ---
function accountHasCreds(name, account) {
  if (!account) return false;
  if (account.authType === 'api') return !!account.apiKey;
  if (account.authType === 'login') return !!(account.username && account.password);
  // Fallback
  if (name === 'vidmoly.me') return !!(account.username && account.password);
  if (name === 'voe.sx' || name === 'doodstream.com') return !!(account.username && account.password) || !!account.apiKey;
  return !!account.apiKey;
}

// Returns hosters that have at least one enabled account with credentials
function getAvailableHosters() {
  const result = [];
  for (const name of HOSTERS) {
    const accounts = config.hosters[name];
    if (!Array.isArray(accounts)) continue;
    const hasEnabledAccount = accounts.some(a => a.enabled !== false && accountHasCreds(name, a));
    if (hasEnabledAccount) result.push({ name });
  }
  return result;
}

function syncSelectedUploadHosters() {
  const available = new Set(getAvailableHosters().map(item => item.name));
  selectedUploadHosters = selectedUploadHosters.filter(name => available.has(name));
  if (selectedUploadHosters.length === 0) {
    selectedUploadHosters = HOSTERS.filter(name => {
      const accounts = config.hosters[name];
      return Array.isArray(accounts) && accounts.some(a => a.enabled !== false && accountHasCreds(name, a));
    });
  }
  _syncCloudDropBridgeHostersFromAccounts();
}

function getSelectedHosters() {
  return selectedUploadHosters.slice();
}

function getHosterLabel(name) {
  const labels = {
    'doodstream.com': 'Doodstream',
    'voe.sx': 'VOE',
    'vidmoly.me': 'Vidmoly',
    'byse.sx': 'Byse',
    'clouddrop.cc': 'Clouddrop'
  };
  return labels[name] || name;
}

function getAccountAuthLabel(account) {
  if (!account) return '';
  if (account.authType === 'api') return 'API';
  if (account.authType === 'login') return 'Web Login';
  return '';
}

function getAccountDisplayName(name, account) {
  const authLabel = getAccountAuthLabel(account);
  return authLabel
    ? `${getHosterLabel(name)} (${authLabel})`
    : getHosterLabel(name);
}

function maskCredential(value, keep = 4) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length <= 6) return '••••';
  const prefixLen = Math.min(keep, Math.max(1, text.length - 4));
  return `${text.slice(0, prefixLen)}…${text.slice(-2)}`;
}

function ensureAccountStatusEntries() {
  const nextStatuses = {};
  const activeIds = new Set();
  for (const { account } of getAllAccountsFlat()) {
    if (account.id) {
      activeIds.add(account.id);
      nextStatuses[account.id] = accountStatuses[account.id] || { status: 'unchecked', message: '' };
    }
  }
  for (const accountId of accountStatusGenerations.keys()) {
    if (!activeIds.has(accountId)) accountStatusGenerations.delete(accountId);
  }
  accountStatuses = nextStatuses;
}

function _nextAccountStatusGeneration(accountId) {
  const generation = ++accountStatusGenerationSequence;
  accountStatusGenerations.set(accountId, generation);
  return generation;
}

function _isCurrentAccountStatusGeneration(accountId, generation) {
  return accountStatusGenerations.get(accountId) === generation;
}

function _finishAccountStatusGeneration(accountId, generation) {
  if (_isCurrentAccountStatusGeneration(accountId, generation)) accountStatusGenerations.delete(accountId);
}

function _invalidateAccountStatusGeneration(accountId) {
  accountStatusGenerations.delete(accountId);
}

// Returns flat array of all accounts: [{ name, account, index }]
function getAllAccountsFlat() {
  const result = [];
  for (const name of HOSTERS) {
    const accounts = config.hosters[name];
    if (!Array.isArray(accounts)) continue;
    accounts.forEach((account, index) => result.push({ name, account, index }));
  }
  return result;
}

// Returns flat array of accounts with credentials
function getAccountsWithCredsFlat() {
  return getAllAccountsFlat().filter(({ name, account }) => accountHasCreds(name, account));
}

// Find account by ID across all hosters
function findAccountById(accountId) {
  for (const name of HOSTERS) {
    const accounts = config.hosters[name];
    if (!Array.isArray(accounts)) continue;
    const account = accounts.find(a => a.id === accountId);
    if (account) return { name, account };
  }
  return null;
}

function scheduleStartupAccountCheck() {
  const accounts = getAccountsWithCredsFlat();
  if (!accounts.length) return;
  setTimeout(() => {
    runHealthCheck('startup').catch(() => {});
  }, 500);
}

function renderHosterSummary() {
  const summary = document.getElementById('hosterSummary');
  if (!summary) return;
  const hosters = getSelectedHosters();
  if (hosters.length === 0) {
    summary.textContent = 'Keine Upload-Ziele ausgewählt';
  } else {
    const count = document.createElement('span');
    count.textContent = hosters.length === 1 ? '1 aktiver Hoster' : `${hosters.length.toLocaleString(getUiLocale())} aktive Hoster`;
    const names = document.createElement('span');
    names.textContent = hosters.map((name) => getHosterLabel(name)).join(' · ');
    summary.replaceChildren(count, names);
  }
}

function renderHosterModal() {
  const list = document.getElementById('hosterModalList');
  const hint = document.getElementById('hosterModalHint');
  if (!list || !hint) return;

  const available = getAvailableHosters();
  if (available.length === 0) {
    list.innerHTML = '';
    hint.textContent = 'Keine Hoster mit Zugangsdaten vorhanden. Bitte zuerst in den Accounts einen Login oder API-Key hinterlegen.';
    renderImportPlanSummary();
    return;
  }

  list.innerHTML = available.map(item => {
    const checked = selectedUploadHosters.includes(item.name);
    // Get first enabled account's status for subtitle
    const accounts = config.hosters[item.name] || [];
    const enabledAccounts = accounts.filter(a => a.enabled !== false && accountHasCreds(item.name, a));
    const accountCount = enabledAccounts.length;
    let subtitle = `${_formatUiInteger(accountCount)} Account${accountCount !== 1 ? 's' : ''}`;
    // Check if any account has ok status
    const hasOk = enabledAccounts.some(a => accountStatuses[a.id] && accountStatuses[a.id].status === 'ok');
    const hasError = enabledAccounts.some(a => accountStatuses[a.id] && accountStatuses[a.id].status === 'error');
    if (hasOk) subtitle += ' • Bereit';
    else if (hasError) subtitle += ' • Fehler';
    return `
      <label class="hoster-option${checked ? ' selected' : ''}" data-hoster-option="${item.name}">
        <input type="checkbox" data-hoster-modal="${item.name}" ${checked ? 'checked' : ''}>
        <div class="hoster-option-main">
          <div class="hoster-option-title">${escapeHtml(getHosterLabel(item.name))}</div>
          <div class="hoster-option-subtitle">${subtitle}</div>
        </div>
      </label>
    `;
  }).join('');

  hint.textContent = 'Die Auswahl wird für neue Queue-Einträge verwendet.';

  list.querySelectorAll('input[data-hoster-modal]').forEach(input => {
    input.addEventListener('change', () => {
      input.closest('.hoster-option')?.classList.toggle('selected', input.checked);
      renderImportPlanSummary();
    });
  });
  renderImportPlanSummary();
}

function openHosterModal() {
  syncSelectedUploadHosters();
  renderHosterModal();
  const description = document.getElementById('hosterModalDescription');
  if (description) description.textContent = 'Vorabprüfung abgeschlossen. Wähle jetzt die Hoster für den Upload.';
  const modal = document.getElementById('hosterModal');
  if (modal) {
    modal.style.display = 'flex';
    modal.setAttribute('aria-hidden', 'false');
    _pushModalFocus(modal, {
      initialFocus: () => modal.querySelector('input[data-hoster-modal], #confirmHosterModalBtn, #cancelHosterModalBtn'),
      fallbackFocusId: 'addFilesBtn',
      syncFocus: true
    });
  }
}

function closeHosterModal() {
  const modal = document.getElementById('hosterModal');
  if (modal) {
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    _popModalFocus(modal);
  }
}

async function applyHosterSelection() {
  if (_applyingHosterSelection || isImportConfirmationBlocked()) return false;
  _applyingHosterSelection = true;
  try {
    selectedUploadHosters = Array.from(document.querySelectorAll('input[data-hoster-modal]:checked'))
      .map(input => input.dataset.hosterModal);
    const pendingFiles = _pendingFiles.slice();
    const automationPathKeys = new Set([..._pendingFolderMonitorAutoStart.keys()].map(normalizeAutomationPath));
    const automationFiles = pendingFiles.filter(file => automationPathKeys.has(normalizeAutomationPath(file.path)));
    const regularFiles = pendingFiles.filter(file => !automationPathKeys.has(normalizeAutomationPath(file.path)));
    const admittedFiles = regularFiles.filter(file => window.ImportPreflight
      .getEligibleImportHosters(file, selectedUploadHosters, hosterSettings).length > 0);
    const pendingPaths = new Set(admittedFiles.map(f => f.path));
    let regularInjectionFailure = null;
    if (admittedFiles.length > 0) {
      selectedFiles.push(...admittedFiles);
    }
    _pendingFiles = automationFiles.slice();
    if (_pendingImportInspection && pendingPaths.size > 0) {
      const admittedNormalized = new Set([...pendingPaths].map(normalizeAutomationPath));
      _pendingImportInspection = {
        ..._pendingImportInspection,
        accepted: (_pendingImportInspection.accepted || []).filter(file => !admittedNormalized.has(normalizeAutomationPath(file.path)))
      };
    }
    clearDedupKeysForPaths(pendingPaths);
    renderHosterSummary();
    if (pendingPaths.size > 0) buildQueuePreview(admittedFiles);
    if (uploading && pendingPaths.size > 0 && !(await isAutomationPaused())) {
      const newJobs = queueJobs.filter(j => j.status === 'preview' && pendingPaths.has(j.file));
      if (newJobs.length > 0) {
        const addRequest = createAddJobsRequest(newJobs);
        const cleanupPreparation = addRequest.cleanupPreparation;
        try {
          const result = await submitAddJobsRequest(addRequest);
          if (result?.error) {
            regularInjectionFailure = sanitizeUploadControlError(result.error, 'Jobs konnten nicht hinzugefügt werden.');
            restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
          } else {
            const outcome = applyAddJobsOutcome(newJobs, result, {
              analysis: addRequest,
              cleanupStates: cleanupPreparation.rollbackStates
            });
            if (!outcome.consistent) regularInjectionFailure = 'Jobs konnten nicht eindeutig bestätigt werden.';
            else applyAddJobsFingerprints(addRequest, result?.sourceCleanupFingerprints);
          }
        } catch {
          regularInjectionFailure = 'Jobs konnten nicht hinzugefügt werden.';
          restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
        }
        renderQueueTable();
        persistQueueStateSoon(true);
      }
    }
    updateUploadView({ rebuildPreview: false });
    persistQueueStateSoon(true);
    if (regularInjectionFailure) {
      showCopyToast(regularInjectionFailure, 6500);
      return { ok: false, error: regularInjectionFailure };
    }
    const selectedHosters = selectedUploadHosters.slice();
    let automationOutcome = null;
    if (automationFiles.length > 0) {
      try {
        const evaluation = await evaluateAutomationCandidates(automationFiles, {
          dryRun: false,
          trigger: 'manual-host',
          selectedHosters,
          ownedPendingPaths: automationFiles.map(file => file.path)
        });
        const result = await applyAutomationEvaluation(evaluation);
        automationOutcome = result;
        const admittedPaths = new Set((result?.admittedFiles || []).map(file => normalizeAutomationPath(file.path)));
        if (result?.error || admittedPaths.size === 0) throw new Error('manual-host-apply-failed');
        _pendingFiles = _pendingFiles.filter(file => !admittedPaths.has(normalizeAutomationPath(file.path)));
        for (const path of [..._pendingFolderMonitorAutoStart.keys()]) {
          if (admittedPaths.has(normalizeAutomationPath(path))) _pendingFolderMonitorAutoStart.delete(path);
        }
        if (_pendingImportInspection) {
          _pendingImportInspection = {
            ..._pendingImportInspection,
            accepted: (_pendingImportInspection.accepted || []).filter(file => !admittedPaths.has(normalizeAutomationPath(file.path)))
          };
        }
      } catch {
        const failure = { ok: false, error: 'Automatische Aufnahme konnte nicht abgeschlossen werden.' };
        showCopyToast(failure.error, 6500, 'error');
        const modal = document.getElementById('hosterModal');
        if (modal) {
          modal.style.display = 'flex';
          modal.setAttribute('aria-hidden', 'false');
        }
        renderImportPlanSummary();
        return failure;
      }
    }
    if (_pendingFiles.length === 0) {
      _pendingImportInspection = null;
      closeHosterModal();
    } else {
      const modal = document.getElementById('hosterModal');
      if (modal) {
        modal.style.display = 'flex';
        modal.setAttribute('aria-hidden', 'false');
      }
      renderImportPlanSummary();
    }
    if (automationOutcome?.warning) {
      surfaceAutomationOutcome(automationOutcome);
      return { ok: false, warning: automationOutcome.warning, error: null };
    }
    return true;
  } finally {
    _applyingHosterSelection = false;
  }
}

function cancelHosterModal() {
  _importGeneration++;
  _pendingImportInspections = 0;
  _importCoordination = Promise.resolve();
  _pendingFiles = [];
  _pendingFolderMonitorAutoStart.clear();
  _pendingImportInspection = null;
  syncImportConfirmationState();
  closeHosterModal();
}

function normalizeRestoredJobStatus(status) {
  if (status === 'done' || status === 'error' || status === 'skipped' || status === 'preview' || status === 'aborted') return status;
  return 'queued';
}

function restoreQueueStateFromConfig() {
  if (config?.globalSettings?.resumeQueueOnLaunch === false && !config?.mcpUpdatePending) return;
  const pending = config?.globalSettings?.pendingQueue;
  if (!pending || typeof pending !== 'object') return;

  _restoredSnapshotSavedAt = (typeof pending.savedAt === 'number' && isFinite(pending.savedAt))
    ? pending.savedAt
    : null;

  if (Array.isArray(pending.completedKeys)) {
    for (const k of pending.completedKeys) {
      if (typeof k === 'string' && k) _completedUploadKeys.add(k);
    }
  }

  if (Array.isArray(pending.suppressedKeys)) {
    for (const k of pending.suppressedKeys) {
      if (typeof k === 'string' && k) _suppressedPreviewKeys.add(k);
    }
  }

  selectedUploadHosters = Array.isArray(pending.selectedUploadHosters)
    ? pending.selectedUploadHosters.filter(Boolean)
    : selectedUploadHosters;

  selectedFiles = Array.isArray(pending.selectedFiles)
    ? pending.selectedFiles
      .filter(file => file && file.path && !String(file.path).startsWith('mega://'))
      .map(file => ({
        path: file.path,
        name: file.name || file.path.split(/[\\/]/).pop(),
        size: file.size || 0,
        fileIdentity: file.fileIdentity,
        mtimeMs: Number.isFinite(Number(file.mtimeMs)) ? Number(file.mtimeMs) : null
      }))
    : [];

  const interruptedJobIds = new Set(Array.isArray(config?.globalSettings?.uploadRecovery?.jobIds) ? config.globalSettings.uploadRecovery.jobIds : []);
  const rawJobs = Array.isArray(pending.queueJobs)
    ? pending.queueJobs
      .filter(job => job && job.fileName && job.hoster)
      .map(job => {
        const normalizedStatus = normalizeRestoredJobStatus(job.status);
        const keepFailure = normalizedStatus === 'error' || normalizedStatus === 'skipped' || normalizedStatus === 'aborted';
        return {
          id: job.id || `restored-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          uploadId: null,
          file: job.file || '',
          fileName: job.fileName,
          hoster: job.hoster,
          ...(job.sourceType === 'mega' ? {
            sourceType: 'mega',
            megaMeta: job.megaMeta || null,
            remoteResume: job.remoteResume || null
          } : {}),
          status: normalizedStatus,
          bytesUploaded: normalizedStatus === 'done' ? (job.bytesTotal || 0) : 0,
          bytesTotal: job.bytesTotal || 0,
          speedKbs: 0,
          elapsed: 0,
          remaining: 0,
          error: keepFailure ? (job.error || null) : null,
          failureDetails: keepFailure ? (job.failureDetails || null) : null,
          interrupted: Boolean(job.id && interruptedJobIds.has(job.id)) && !['done', 'error', 'skipped'].includes(normalizedStatus),
          result: job.result || null,
          sourceCleanupToken: job.sourceCleanupToken || null,
          sourceCleanupRequiredHosters: Array.isArray(job.sourceCleanupRequiredHosters) ? [...job.sourceCleanupRequiredHosters] : [],
          sourceCleanupCompletedHosters: Array.isArray(job.sourceCleanupCompletedHosters) ? [...job.sourceCleanupCompletedHosters] : [],
          sourceCleanupFingerprint: job.sourceCleanupFingerprint || null,
          automationAdmission: job.automationAdmission === true,
          mcpAdmission: job.mcpAdmission === true,
          sourceFileIdentity: job.sourceFileIdentity,
          automationMtimeMs: Number.isFinite(Number(job.automationMtimeMs)) ? Number(job.automationMtimeMs) : null,
          automationSize: Number.isFinite(Number(job.automationSize)) ? Number(job.automationSize) : null,
          sourceMtimeMs: Number.isFinite(Number(job.sourceMtimeMs)) ? Number(job.sourceMtimeMs) : null,
          sourceSize: Number.isFinite(Number(job.sourceSize)) ? Number(job.sourceSize) : null,
          ...(job.automationPaused === true ? { automationPaused: true } : {}),
          ...(normalizedStatus === 'error' && Number.isFinite(Number(job.autoRetryRoundsUsed)) && Number(job.autoRetryRoundsUsed) > 0
            ? { autoRetryRoundsUsed: Math.floor(Number(job.autoRetryRoundsUsed)) }
            : {}),
          ...(normalizedStatus === 'error' && job.autoRetryExhausted === true
            ? { autoRetryExhausted: true }
            : {}),
          attempt: 0,
          maxAttempts: job.maxAttempts || 0,
          link: '',
          progress: normalizedStatus === 'done' ? 1 : 0
        };
      })
    : [];

  // Deduplicate: keep the job with the best status for each file+hoster pair
  const seen = new Map();
  const statusPriority = { done: 0, uploading: 1, queued: 2, preview: 3, error: 4, aborted: 5, skipped: 6 };
  for (const job of rawJobs) {
    const key = `${job.file}|${job.hoster}`;
    const existing = seen.get(key);
    if (!existing || (statusPriority[job.status] ?? 9) < (statusPriority[existing.status] ?? 9)) {
      seen.set(key, job);
    }
  }
  queueJobs = Array.from(seen.values());
  rebuildJobIndex();
}

function buildPersistedQueueState() {
  const persistableJobs = queueJobs.filter(job => !['done', 'skipped'].includes(job.status));
  const selectedFileMap = new Map(
    selectedFiles
      .filter(file => file && file.path && !String(file.path).startsWith('mega://'))
      .map(file => [file.path, file])
  );

  for (const job of persistableJobs) {
    if (job.file && job.sourceType !== 'mega' && !String(job.file).startsWith('mega://') && job.automationAdmission !== true && job.mcpAdmission !== true && !selectedFileMap.has(job.file)) {
      selectedFileMap.set(job.file, {
        path: job.file,
        name: job.fileName,
        size: job.sourceSize ?? job.automationSize ?? job.bytesTotal ?? 0,
        fileIdentity: job.sourceFileIdentity,
        mtimeMs: job.sourceMtimeMs ?? job.automationMtimeMs ?? null
      });
    }
  }

  if (selectedFileMap.size === 0 && queueJobs.every(job => ['done', 'skipped'].includes(job.status))) {
    return null;
  }

  // After a restart no upload manager is running, so any in-flight state
  // (queued / getting-server / uploading / retrying / aborted) is
  // meaningless. Collapse them all to 'preview' so the queue shows a
  // consistent "Bereit" for everything that didn't actually terminate.
  // Only true terminal states (done / error / skipped) survive as-is.
  const TERMINAL = new Set(['done', 'error', 'skipped']);
  const completedKeys = [];
  for (const k of _completedUploadKeys) {
    const sep = k.lastIndexOf('|');
    if (sep > 0 && selectedFileMap.has(k.slice(0, sep))) completedKeys.push(k);
  }
  const suppressedKeys = [];
  for (const k of _suppressedPreviewKeys) {
    const sep = k.lastIndexOf('|');
    if (sep > 0 && selectedFileMap.has(k.slice(0, sep))) suppressedKeys.push(k);
  }
  return {
    savedAt: Date.now(),
    selectedUploadHosters: getSelectedHosters(),
    selectedFiles: Array.from(selectedFileMap.values()),
    completedKeys,
    suppressedKeys,
    queueJobs: queueJobs.map(job => {
      const isTerminal = TERMINAL.has(job.status);
      const automationPaused = job.automationPaused === true;
      return {
        id: job.id,
        file: job.file,
        fileName: job.fileName,
        hoster: job.hoster,
        ...(job.sourceType === 'mega' ? {
          sourceType: 'mega',
          megaMeta: job.megaMeta || null,
          remoteResume: isTerminal ? undefined : (job.remoteResume || undefined)
        } : {}),
        status: automationPaused ? 'queued' : (isTerminal ? job.status : 'preview'),
        bytesTotal: job.bytesTotal || 0,
        error: isTerminal && job.error || undefined,
        failureDetails: isTerminal && job.failureDetails || undefined,
        result: isTerminal && job.result || undefined,
        sourceCleanupToken: job.sourceCleanupToken || undefined,
        sourceCleanupRequiredHosters: Array.isArray(job.sourceCleanupRequiredHosters) && job.sourceCleanupRequiredHosters.length ? [...job.sourceCleanupRequiredHosters] : undefined,
        sourceCleanupCompletedHosters: Array.isArray(job.sourceCleanupCompletedHosters) && job.sourceCleanupCompletedHosters.length ? [...job.sourceCleanupCompletedHosters] : undefined,
        sourceCleanupFingerprint: job.sourceCleanupFingerprint || undefined,
        automationAdmission: job.automationAdmission === true || undefined,
        mcpAdmission: job.mcpAdmission === true || undefined,
        sourceFileIdentity: job.sourceFileIdentity,
        automationMtimeMs: Number.isFinite(Number(job.automationMtimeMs)) ? Number(job.automationMtimeMs) : null,
        automationSize: Number.isFinite(Number(job.automationSize)) ? Number(job.automationSize) : null,
        sourceMtimeMs: Number.isFinite(Number(job.sourceMtimeMs)) ? Number(job.sourceMtimeMs) : null,
        sourceSize: Number.isFinite(Number(job.sourceSize)) ? Number(job.sourceSize) : null,
        ...(automationPaused ? { automationPaused: true } : {}),
        ...(job.status === 'error' && Number.isFinite(Number(job.autoRetryRoundsUsed)) && Number(job.autoRetryRoundsUsed) > 0
          ? { autoRetryRoundsUsed: Math.floor(Number(job.autoRetryRoundsUsed)) }
          : {}),
        ...(job.status === 'error' && job.autoRetryExhausted === true
          ? { autoRetryExhausted: true }
          : {}),
        maxAttempts: isTerminal && job.maxAttempts || undefined
      };
    })
  };
}

let _lastPersistedQueueSignature = undefined;
let _pendingSnapshotCommit = null;

function _serializePersistedQueueSignature(pendingQueue) {
  if (!pendingQueue || typeof pendingQueue !== 'object') return 'null';
  const { savedAt: _ignoredSavedAt, ...comparable } = pendingQueue;
  return JSON.stringify(comparable);
}

async function commitQueueSnapshot(pendingQueue, force = false) {
  const signature = _serializePersistedQueueSignature(pendingQueue);
  if (!force && _lastPersistedQueueSignature === signature) {
    if (_pendingSnapshotCommit) await _pendingSnapshotCommit.promise;
    return pendingQueue;
  }
  _lastPersistedQueueSignature = signature;
  config.globalSettings = { ...(config.globalSettings || {}), pendingQueue };
  const commit = {};
  _pendingSnapshotCommit = commit;
  try {
    commit.promise = savePendingQueueTracked(pendingQueue, signature, force);
    await commit.promise;
    return pendingQueue;
  } catch (error) {
    if (_pendingSnapshotCommit === commit) _lastPersistedQueueSignature = undefined;
    throw error;
  } finally {
    if (_pendingSnapshotCommit === commit) _pendingSnapshotCommit = null;
  }
}

async function persistQueueStateNow(options = {}) {
  return commitQueueSnapshot(buildPersistedQueueState(), options.force === true);
}

function persistQueueStateSoon(immediate) {
  if (closePreparationState !== 'open') return;
  if (immediate) {
    queuePersistThrottle.cancel();
    persistQueueStateNow().catch(() => {});
    return;
  }
  const delay = uploading ? 3000 : 500;
  const maxWait = uploading ? 20000 : undefined;
  queuePersistThrottle.request(() => {
    persistQueueStateNow().catch(() => {});
  }, delay, maxWait);
}

function clearPersistedQueueStateSoon() {
  if (closePreparationState !== 'open') return;
  queuePersistThrottle.request(() => {
    commitQueueSnapshot(null).catch(() => {});
  }, 0);
}

// --- File selection ---
let dragDropBound = false;
function setupDragDrop() {
  if (dragDropBound) return;
  dragDropBound = true;
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
  });
  const dropZone = document.getElementById('dropZone');
  const uploadView = document.getElementById('upload-view');
  let _dragCounter = 0;
  const acceptCopy = (event) => {
    if (!uploadView?.classList.contains('active')) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  };
  dropZone.addEventListener('dragover', acceptCopy);
  dropZone.addEventListener('dragenter', (e) => {
    if (!uploadView?.classList.contains('active')) return;
    acceptCopy(e);
    _dragCounter++;
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', (e) => { e.preventDefault(); e.stopPropagation(); _dragCounter--; if (_dragCounter <= 0) { _dragCounter = 0; dropZone.classList.remove('drag-over'); } });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault(); e.stopPropagation(); _dragCounter = 0; dropZone.classList.remove('drag-over');
    if (!uploadView?.classList.contains('active')) return;
    enqueueDroppedFiles(e.dataTransfer?.files, e.dataTransfer?.items).catch(console.error);
  });
  dropZone.addEventListener('click', () => pickFiles());
  dropZone.addEventListener('keydown', (event) => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    pickFiles();
  });

  uploadView.addEventListener('dragover', acceptCopy);
  uploadView.addEventListener('dragenter', acceptCopy);
  uploadView.addEventListener('drop', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!uploadView?.classList.contains('active')) return;
    if (e.target.closest('.drop-zone')) return;
    enqueueDroppedFiles(e.dataTransfer?.files, e.dataTransfer?.items).catch(console.error);
  });
}

let _pendingFiles = [];
const _pendingFolderMonitorAutoStart = new Map();
let _pendingImportInspection = null;
let _importCoordination = Promise.resolve();
let _importGeneration = 0;
let _pendingImportInspections = 0;
const importEntryCoordinator = window.SerializedRunner.createReadySerializedRunner(async (kind, payload) => {
  if (kind === 'drop') return processDroppedFiles(payload.files, payload.dirHints);
  if (kind === 'drop-paths') return processDroppedPaths(payload);
  return addPathsToQueue(payload);
});

function enqueueDroppedFiles(fileList, itemList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return Promise.resolve(null);
  const dirHints = [];
  if (itemList && itemList.length === files.length) {
    for (let i = 0; i < itemList.length; i++) {
      let isDir = null;
      try {
        const entry = typeof itemList[i]?.webkitGetAsEntry === 'function' ? itemList[i].webkitGetAsEntry() : null;
        if (entry && typeof entry.isDirectory === 'boolean') isDir = entry.isDirectory;
      } catch {}
      dirHints.push(isDir);
    }
  }
  return importEntryCoordinator.run('drop', { files, dirHints });
}

function enqueueDroppedPaths(paths) {
  const list = Array.from(paths || []).filter(p => typeof p === 'string' && p.trim().length > 0);
  if (list.length === 0) return Promise.resolve(null);
  return importEntryCoordinator.run('drop-paths', list);
}

function enqueueImportEntries(entries) {
  const snapshot = Array.from(entries || [], entry => (
    entry && typeof entry === 'object' ? { ...entry } : entry
  ));
  if (snapshot.length === 0) return Promise.resolve(null);
  return importEntryCoordinator.run('entries', snapshot);
}

function existingImportPaths() {
  return [...selectedFiles.map(file => file.path), ..._pendingFiles.map(file => file.path), ...queueJobs.map(job => job.file)];
}

function getImportPlanHosters() {
  const inputs = Array.from(document.querySelectorAll('input[data-hoster-modal]:checked'));
  return inputs.length > 0 || document.getElementById('hosterModal')?.style.display === 'flex'
    ? inputs.map(input => input.dataset.hosterModal)
    : getSelectedHosters();
}

function getImportPlanSummary() {
  if (!_pendingImportInspection || !window.ImportPreflight) return null;
  return window.ImportPreflight.summarizeImportPlan({
    inspection: _pendingImportInspection,
    selectedHosters: getImportPlanHosters(),
    hosterSettings
  });
}

function isImportConfirmationBlocked() {
  return _pendingImportInspections > 0 || getImportPlanSummary()?.jobCount === 0;
}

function syncImportConfirmationState() {
  const confirmButton = document.getElementById('confirmHosterModalBtn');
  if (confirmButton) confirmButton.disabled = isImportConfirmationBlocked();
}

function renderImportPlanSummary() {
  const summary = getImportPlanSummary();
  syncImportConfirmationState();
  if (!summary) return;
  const values = {
    importPlanCandidates: summary.candidateCount,
    importPlanDuplicates: summary.duplicateCount,
    importPlanUnavailable: summary.unavailableCount,
    importPlanAccepted: summary.acceptedCount,
    importPlanTargets: summary.targetCount,
    importPlanJobs: summary.jobCount,
    importPlanSizeLimited: summary.sizeLimitedJobCount
  };
  for (const [id, value] of Object.entries(values)) {
    const element = document.getElementById(id);
    if (element) element.textContent = (Number(value) || 0).toLocaleString(getUiLocale());
  }
}

function formatRejectedImportBalance(inspection) {
  const duplicateCount = Number(inspection.duplicateCount) || 0;
  const unavailableCount = Number(inspection.unavailableCount) || 0;
  if (duplicateCount === 1 && unavailableCount === 0) {
    return localizeUiText('Datei nicht hinzugefügt: Dieser Dateipfad ist bereits in der Warteschlange oder Auswahl enthalten.');
  }
  const unavailable = Array.isArray(inspection.unavailable) ? inspection.unavailable : [];
  const reasonCount = reason => unavailable.filter(file => file.reason === reason).length;
  const values = [
    ['Dateipfade bereits in Warteschlange oder Auswahl', duplicateCount],
    ['Dateien nicht gefunden', reasonCount('missing')],
    ['Dateien nicht lesbar', reasonCount('unreadable')],
    ['Leere Dateien (0 Bytes)', reasonCount('empty')]
  ];
  const explained = values.slice(1).reduce((sum, [, count]) => sum + count, 0);
  if (unavailableCount > explained) values.push(['Weitere nicht verfügbare Dateien', unavailableCount - explained]);
  const details = values.filter(([, count]) => count > 0)
    .map(([label, count]) => `${localizeUiText(label)}: ${count.toLocaleString(getUiLocale())}`).join(' · ');
  return [localizeUiText('Keine Dateien hinzugefügt.'), details].filter(Boolean).join(' ');
}

function mergePendingImportInspection(result) {
  const current = _pendingImportInspection || {
    candidateCount: 0,
    duplicateCount: 0,
    unavailableCount: 0,
    accepted: []
  };
  _pendingImportInspection = {
    candidateCount: current.candidateCount + result.candidateCount,
    duplicateCount: current.duplicateCount + result.duplicateCount,
    unavailableCount: current.unavailableCount + result.unavailableCount,
    accepted: current.accepted.concat(result.accepted)
  };
}

function markPendingFolderMonitorFiles(files, autoStart) {
  for (const file of files) _pendingFolderMonitorAutoStart.set(file.path, !!autoStart);
}

function coordinateImportEntries(entries, options = {}) {
  const candidates = Array.isArray(entries) ? entries : [];
  if (candidates.length === 0) return Promise.resolve(null);
  const generation = _importGeneration;
  _pendingImportInspections++;
  syncImportConfirmationState();
  const run = async () => {
    if (generation !== _importGeneration) return null;
    let inspection;
    try {
      inspection = await window.api.inspectImportFiles(candidates, existingImportPaths());
    } catch {
      if (generation !== _importGeneration) return null;
      showCopyToast('Vorabprüfung fehlgeschlagen.', 6500, 'error');
      return null;
    }
    if (generation !== _importGeneration) return null;
    mergePendingImportInspection(inspection);
    if (inspection.accepted.length > 0) {
      if (typeof options.folderMonitorAutoStart === 'boolean') {
        markPendingFolderMonitorFiles(inspection.accepted, options.folderMonitorAutoStart);
      }
      if (document.getElementById('hosterModal')?.style.display === 'flex') {
        selectedUploadHosters = Array.from(document.querySelectorAll('input[data-hoster-modal]:checked'))
          .map(input => input.dataset.hosterModal);
      }
      const acceptedPaths = new Set(inspection.accepted.map(file => file.path));
      clearDedupKeysForPaths(acceptedPaths);
      if (typeof options.folderMonitorAutoStart !== 'boolean') undismissAutomationFiles([...acceptedPaths]);
      _pendingFiles.push(...inspection.accepted);
      if (document.getElementById('hosterModal')?.style.display === 'flex') renderHosterModal();
      else openHosterModal();
    } else if (_pendingFiles.length > 0) {
      renderImportPlanSummary();
    } else {
      showCopyToast(formatRejectedImportBalance(inspection), 6500, 'warning');
      _pendingImportInspection = null;
    }
    return inspection;
  };
  const operation = _importCoordination.then(run, run);
  const pending = operation.finally(() => {
    if (generation !== _importGeneration) return;
    _pendingImportInspections = Math.max(0, _pendingImportInspections - 1);
    renderImportPlanSummary();
  });
  _importCoordination = pending.catch(() => {});
  return pending;
}

async function processDroppedFiles(files, dirHints = []) {
  const entries = [];
  let emptyFolderCount = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    let filePath = '';
    try { filePath = window.api.getPathForFile(file); } catch { filePath = file.path || ''; }
    if (!filePath) continue;
    const hintIsDir = dirHints[i];
    const maybeDir = hintIsDir === true || (hintIsDir !== false && (file.type === '' || file.size === 0));
    if (maybeDir && typeof window.api.resolveFolderFiles === 'function') {
      try {
        const folderFiles = await window.api.resolveFolderFiles(filePath);
        if (Array.isArray(folderFiles)) {
          if (folderFiles.length > 0) entries.push(...folderFiles);
          else emptyFolderCount++;
          continue;
        }
      } catch {}
    }
    entries.push({ path: filePath, name: file.name || '', size: file.size });
  }
  if (entries.length === 0) {
    if (emptyFolderCount > 0) showCopyToast('Keine Dateien im Ordner gefunden.', 5000, 'warning');
    return null;
  }
  return addPathsToQueue(entries);
}

async function processDroppedPaths(paths) {
  const entries = [];
  let emptyFolderCount = 0;
  for (const filePath of paths) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    if (typeof window.api.resolveFolderFiles === 'function') {
      try {
        const folderFiles = await window.api.resolveFolderFiles(filePath);
        if (Array.isArray(folderFiles)) {
          if (folderFiles.length > 0) entries.push(...folderFiles);
          else emptyFolderCount++;
          continue;
        }
      } catch {}
    }
    entries.push(filePath);
  }
  if (entries.length === 0) {
    if (emptyFolderCount > 0) showCopyToast('Keine Dateien im Ordner gefunden.', 5000, 'warning');
    return null;
  }
  return addPathsToQueue(entries);
}

async function pickFiles() {
  try {
    const paths = await window.api.selectFiles();
    if (!paths) return;
    await enqueueImportEntries(paths);
  } catch {}
}

async function pickFolder() {
  try {
    if (typeof window.api.selectFolderWithSizes === 'function') {
      const richFiles = await window.api.selectFolderWithSizes();
      if (Array.isArray(richFiles)) {
        if (richFiles.length > 0) return enqueueImportEntries(richFiles);
        showCopyToast('Keine Dateien im ausgewählten Ordner gefunden.', 5000, 'warning');
      }
      return;
    }
    const paths = await window.api.selectFolder();
    if (!paths) return;
    return enqueueImportEntries(paths);
  } catch {}
}

function addPathsToQueue(paths, options) {
  return coordinateImportEntries(paths, options);
}

function updateUploadView(options = {}) {
  const dropZone = document.getElementById('dropZone');
  const queueShell = document.getElementById('queueShell');
  const queueActions = document.getElementById('queueActions');

  if (selectedFiles.length === 0 && queueJobs.length === 0) {
    dropZone.style.display = 'flex';
    queueShell.style.display = 'none';
    queueActions.style.display = 'none';
    syncMegaSpeedSparkline(false, 0);
  } else {
    dropZone.style.display = 'none';
    queueShell.style.display = 'flex';
    queueActions.style.display = 'flex';
    if (options.rebuildPreview !== false && !uploading && selectedFiles.length > 0) {
      buildQueuePreview();
    } else {
      renderQueueTable();
    }
    _applyFittedColumnWidths();
  }
  updateQueueActionButtons();
}

function updateStartButton(snapshot = createAutomationStatusSnapshot()) {
  const btn = document.getElementById('startUploadBtn');
  if (!btn) return;
  const hosters = getSelectedHosters();
  const hasQueuedJobs = queueJobs.some(isStartableQueueJob);
  const canBuildQueueFromSelection = selectedFiles.length > 0 && hosters.length > 0;
  const startBlocked = snapshot.paused === true || snapshot.statusAvailable !== true;
  btn.disabled = startBlocked || uploading || !(hasQueuedJobs || canBuildQueueFromSelection);
}

const _UPLOAD_SELECTION_STATUSES = new Set(['done', 'error', 'aborted', 'skipped']);
const _ABORT_SELECTION_STATUSES = new Set(['preview', 'queued', 'getting-server', 'uploading', 'retrying']);

function updateQueueActionButtons(snapshot = createAutomationStatusSnapshot()) {
  updateStartButton(snapshot);
  _normalizeQueueSelectionToVisible();

  const hasSelection = selectedJobIds.size > 0;
  // Single pass over the (usually small) selection set instead of three O(n)
  // scans over the entire queue. For 1000 jobs × 3 scans this drops the
  // selection-change cost from ~3000 checks to |selection|.
  let hasUploadSelection = false, hasAbortSelection = false, hasStartableSelection = false;
  for (const id of selectedJobIds) {
    const job = _jobIndexById.get(id);
    if (!job) continue;
    const s = job.status;
    if (!hasUploadSelection && _UPLOAD_SELECTION_STATUSES.has(s)) hasUploadSelection = true;
    if (!hasAbortSelection && _ABORT_SELECTION_STATUSES.has(s)) hasAbortSelection = true;
    if (!hasStartableSelection && isStartableQueueStatus(s)) hasStartableSelection = true;
    if (hasUploadSelection && hasAbortSelection && hasStartableSelection) break;
  }
  const hasMovableSelection = hasSelection && !uploading;

  const startSelectedBtn = document.getElementById('startSelectedBtn');
  const reuploadBtn = document.getElementById('reuploadSelectedBtn');
  const abortSelectedBtn = document.getElementById('abortSelectedBtn');
  ensureAutomationPauseResumeButton();
  const abortAllBtn = document.getElementById('abortAllBtn');
  const moveTopBtn = document.getElementById('moveTopBtn');
  const moveUpBtn = document.getElementById('moveUpBtn');
  const moveDownBtn = document.getElementById('moveDownBtn');
  const moveBottomBtn = document.getElementById('moveBottomBtn');

  const startBlocked = snapshot.paused === true || snapshot.statusAvailable !== true;
  if (startSelectedBtn) startSelectedBtn.disabled = startBlocked || uploading || !hasStartableSelection;
  if (reuploadBtn) reuploadBtn.disabled = startBlocked || !hasUploadSelection;
  if (abortSelectedBtn) abortSelectedBtn.disabled = !hasAbortSelection;
  syncAutomationPauseResumeButton(snapshot);
  if (abortAllBtn) abortAllBtn.disabled = !uploading;
  if (moveTopBtn) moveTopBtn.disabled = !hasMovableSelection;
  if (moveUpBtn) moveUpBtn.disabled = !hasMovableSelection;
  if (moveDownBtn) moveDownBtn.disabled = !hasMovableSelection;
  if (moveBottomBtn) moveBottomBtn.disabled = !hasMovableSelection;
  const retryFailedBtn = document.getElementById('retryFailedBtn');
  if (retryFailedBtn) retryFailedBtn.disabled = startBlocked || !queueJobs.some(job => job.status === 'error');
  syncAutomationContextStartControls(startBlocked);
  renderAutomationStatusSnapshot(snapshot);
  syncDataActionState();
}

function syncDataActionState() {
  const completedLinks = queueJobs.some(job => job.status === 'done' && (job.result?.download_url || job.result?.embed_url))
    || sessionFilesData.some(row => !row.isError && Boolean(row.link));
  const hasRecent = sessionFilesData.length > 0;
  const hasHistory = historyRowsData.length > 0;
  const copyAll = document.getElementById('copyAllLinksBtn');
  const clearRecent = document.getElementById('clearRecentFilesBtn');
  const exportRecent = document.getElementById('exportRecentFilesBtn');
  const exportHistoryButton = document.getElementById('exportHistoryBtn');
  if (copyAll) copyAll.disabled = !completedLinks;
  if (clearRecent) clearRecent.disabled = !hasRecent;
  if (exportRecent) exportRecent.disabled = !hasRecent;
  if (exportHistoryButton) exportHistoryButton.disabled = !hasHistory;
}

function clearDedupKeysForPaths(pathSet) {
  if (!pathSet || pathSet.size === 0) return;
  for (const set of [_completedUploadKeys, _suppressedPreviewKeys]) {
    for (const key of [...set]) {
      const sep = key.lastIndexOf('|');
      if (sep > 0 && pathSet.has(key.slice(0, sep))) set.delete(key);
    }
  }
}

function suppressPreviewKeysStillSelected(keys) {
  if (!keys || keys.length === 0) return;
  const stillSelected = new Set(selectedFiles.map(f => f.path));
  for (const key of keys) {
    const sep = key.lastIndexOf('|');
    if (sep > 0 && stillSelected.has(key.slice(0, sep))) _suppressedPreviewKeys.add(key);
  }
}

function buildQueuePreview(targetFiles = null) {
  const hosters = getSelectedHosters();
  const filesToProcess = Array.isArray(targetFiles) ? targetFiles : selectedFiles;

  if (hosters.length > 0) {
    const existingKeys = new Set();
    for (const j of queueJobs) {
      existingKeys.add(`${j.file}|${j.hoster}`);
    }

    for (const file of filesToProcess) {
      const eligibleHosters = hosters.filter(hoster => {
        if (!window.ImportPreflight.isImportPairEligible(file, hoster, hosterSettings)) return false;
        const key = `${file.path}|${hoster}`;
        return !existingKeys.has(key) && !_completedUploadKeys.has(key) && !_suppressedPreviewKeys.has(key);
      });
      for (const hoster of eligibleHosters) {
        const key = `${file.path}|${hoster}`;
        const job = {
          id: `preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file: file.path, fileName: file.name, hoster,
          status: 'preview', bytesUploaded: 0, bytesTotal: file.size || 0,
          sourceMtimeMs: file.mtimeMs,
          sourceFileIdentity: file.fileIdentity,
          sourceSize: file.size,
          speedKbs: 0, elapsed: 0, remaining: 0,
          error: null, result: null, attempt: 0, maxAttempts: 0, link: ''
        };
        queueJobs.push(job);
        existingKeys.add(key);
      }
    }
  }

  rebuildJobIndex();
  _queueStatsCache = null;
  renderQueueTable();
  updateStatusBar();
  updateStatsPanel();
  persistQueueStateSoon();
}

function hideStartupResumeBanner() {
  const banner = document.getElementById('startupResumeBanner');
  if (banner) banner.hidden = true;
}

function cancelStartupQueueAutoStart() {
  _startupAutoResumeCanceled = true;
  _startupAutoResumeController?.cancel();
  hideStartupResumeBanner();
}

async function startRestoredQueueAfterChecks(jobIds) {
  const message = document.getElementById('startupResumeMessage');
  async function waitForAccountCheck() {
    if (!healthCheckRunning || _startupAutoResumeCanceled) return;
    if (message) message.textContent = localizeUiText('Warte auf Account-Prüfung…');
    await new Promise(resolve => setTimeout(resolve, 250));
    return waitForAccountCheck();
  }
  await waitForAccountCheck();
  hideStartupResumeBanner();
  if (_startupAutoResumeCanceled || uploading || config?.globalSettings?.autoStartRestoredQueue !== true) return;
  const jobs = window.AutoResume.getAutoResumeJobs(queueJobs, jobIds);
  if (!jobs.length) return;
  await startSelectedUpload(jobs);
}

function scheduleRestoredQueueAutoStart() {
  if (config?.mcpUpdatePending) return;
  if (!_startupQueueEvidenceAvailable || config?.globalSettings?.autoStartRestoredQueue !== true || !window.AutoResume) return;
  const jobs = window.AutoResume.getAutoResumeJobs(queueJobs);
  if (!jobs.length) return;
  _startupAutoResumeCanceled = false;
  const banner = document.getElementById('startupResumeBanner');
  const message = document.getElementById('startupResumeMessage');
  const cancelButton = document.getElementById('cancelStartupResumeBtn');
  _startupAutoResumeController = window.AutoResume.createAutoResumeController({
    delaySeconds: 8,
    onTick: (seconds, count) => {
      if (banner) banner.hidden = false;
      if (message) message.textContent = localizeUiText(`Wiederhergestellte Warteschlange startet in ${seconds} s (${_formatUiInteger(count)} Jobs).`);
    },
    onStart: jobIds => { startRestoredQueueAfterChecks(jobIds); },
    onCancel: hideStartupResumeBanner
  });
  if (cancelButton) cancelButton.onclick = cancelStartupQueueAutoStart;
  _startupAutoResumeController.schedule(jobs.map(job => job.id));
}

// --- Job Index Management ---
function rebuildJobIndex() {
  _queueStructureRev++;
  _jobIndexById.clear();
  _jobIndexByUploadId.clear();
  for (const job of queueJobs) {
    _jobIndexById.set(job.id, job);
    if (job.uploadId) _jobIndexByUploadId.set(job.uploadId, job);
  }
}

function indexJob(job) {
  _queueStructureRev++;
  _jobIndexById.set(job.id, job);
  if (job.uploadId) _jobIndexByUploadId.set(job.uploadId, job);
}

function removeJobFromIndex(job, keepCompletedKey) {
  _queueStructureRev++;
  _jobIndexById.delete(job.id);
  if (job.uploadId) _jobIndexByUploadId.delete(job.uploadId);
  if (selectionAnchorJobId === job.id) selectionAnchorJobId = null;
  _deletedJobIds.add(job.id);
  if (job.uploadId) _deletedJobIds.add(job.uploadId);
  if (!keepCompletedKey && job.file && job.hoster) _completedUploadKeys.delete(`${job.file}|${job.hoster}`);
}

let _jobRevSeq = 1;
function _touchJobRev(job) {
  if (job) job._rev = ++_jobRevSeq;
}

let _sortedJobsCache = [];
let _queueSortSource = [];
const VIRTUAL_ROW_HEIGHT = 28;
const VIRTUAL_SCROLL_THRESHOLD = 48;
const VIRTUAL_OVERSCAN = 6;
const VIRTUAL_REWINDOW_MARGIN = 2;
const HISTORY_OVERSCAN = 24;
const HISTORY_REWINDOW_MARGIN = 6;
let _lastVisibleRange = { start: -1, end: -1, total: -1 };
let _vPoolTbody = null;
let _vPoolTop = null;
let _vPoolBot = null;
let _vPoolRows = [];
let _vPoolStart = -1;
let _vPoolEnd = -1;
let _vPoolTotal = -1;
let _hoveredQueueRow = null;
let _queueListenersBound = false;
let _lastQueueSortHeaderSig = '';
let _lastRetryFailedVisible = null;
let _lastQueueHadOverflow = false;
let _pendingColumnFitRaf = 0;

function _resetVirtualRowPool() {
  _vPoolTbody = null;
  _vPoolTop = null;
  _vPoolBot = null;
  _vPoolRows = [];
  _vPoolStart = -1;
  _vPoolEnd = -1;
  _vPoolTotal = -1;
  _lastVisibleRange = { start: -1, end: -1, total: -1 };
}

function _invalidateVirtualWindow() {
  _vPoolTotal = -1;
  _megaVPoolTotal = -1;
  _lastVisibleRange = { start: -1, end: -1, total: -1 };
}

function _bindVirtualWheel(viewport, isVirtual, refresh) {
  if (!viewport) return;
  let delta = 0;
  let frame = 0;
  viewport.addEventListener('wheel', event => {
    if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey
      || event.deltaMode !== 0 || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !isVirtual()) return;
    event.preventDefault();
    delta += event.deltaY;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const amount = Math.round(delta);
      delta -= amount;
      if (!amount || !isVirtual()) return;
      viewport.scrollTop += amount;
      refresh();
    });
  }, { passive: false });
}

function _virtualQueueWindow(total, height, first, buffer) {
  const needed = Math.min(total, Math.ceil(height / VIRTUAL_ROW_HEIGHT) + 1 + 2 * buffer);
  const startIdx = Math.max(0, Math.min(first - buffer, total - needed));
  return { startIdx, endIdx: startIdx + needed, needed };
}

function _createVirtualSpacerRow() {
  const tr = document.createElement('tr');
  tr.className = 'virtual-spacer';
  tr.style.height = '0px';
  tr.style.display = 'none';
  const td = document.createElement('td');
  td.colSpan = 8;
  tr.appendChild(td);
  return tr;
}

function _createPoolRowElement() {
  const tr = document.createElement('tr');
  tr.className = 'queue-row';
  tr.tabIndex = 0;
  tr.setAttribute('aria-selected', 'false');
  tr.style.height = `${VIRTUAL_ROW_HEIGHT}px`;

  const tdFilename = document.createElement('td');
  tdFilename.className = 'col-filename';

  const tdSize = document.createElement('td');
  tdSize.className = 'col-size';

  const tdHost = document.createElement('td');
  tdHost.className = 'col-host';

  const tdStatus = document.createElement('td');
  tdStatus.className = 'col-status';
  const badge = document.createElement('span');
  badge.className = 'status-badge';
  const label = document.createElement('span');
  label.className = 'status-badge-label';
  badge.appendChild(label);
  tdStatus.appendChild(badge);

  const tdElapsed = document.createElement('td');
  tdElapsed.className = 'col-elapsed';

  const tdRemaining = document.createElement('td');
  tdRemaining.className = 'col-remaining';

  const tdSpeed = document.createElement('td');
  tdSpeed.className = 'col-speed';

  const tdProgress = document.createElement('td');
  tdProgress.className = 'col-progress';
  const progressCell = document.createElement('div');
  progressCell.className = 'progress-cell';
  const barBg = document.createElement('div');
  barBg.className = 'progress-bar-bg';
  const fill = document.createElement('div');
  fill.className = 'progress-bar-fill';
  fill.dataset.lastPct = '0';
  fill.style.transform = 'scaleX(0)';
  barBg.appendChild(fill);
  const pct = document.createElement('span');
  pct.className = 'progress-pct';
  progressCell.append(barBg, pct);
  tdProgress.appendChild(progressCell);

  tr.append(tdFilename, tdSize, tdHost, tdStatus, tdElapsed, tdRemaining, tdSpeed, tdProgress);
  _getRowRefs(tr);
  return tr;
}

function _syncRowStatusTooltip(tr, explicitJob = null) {
  if (!tr) return;
  const refs = _getRowRefs(tr);
  if (!refs) return;
  const job = explicitJob || (tr.dataset.jobId ? _jobIndexById.get(tr.dataset.jobId) : null);
  if (!job) return;
  const tip = getStatusTooltip(job);
  if (refs.lastTitle !== tip) {
    refs.statusCell.title = tip;
    refs.lastTitle = tip;
  }
}

const UI_UPDATE_INTERVAL = 200;
const _uiDirty = { table: false, stats: false, actions: false };
let _queueProgressFrame = null;
const _pendingProgressJobs = new Set();
let _uiRafId = 0;
let _uiThrottleTimer = null;

function _flushUiUpdates() {
  _uiRafId = 0;
  const doTable = _uiDirty.table;
  const doStats = _uiDirty.stats;
  const doActions = _uiDirty.actions;
  _uiDirty.table = false;
  _uiDirty.stats = false;
  _uiDirty.actions = false;
  if (doTable || _pendingProgressJobs.size) {
    const refreshTable = doTable || !_refreshTransferRows(_queueProgressFrame, _pendingProgressJobs);
    _pendingProgressJobs.clear();
    if (refreshTable) renderQueueTable();
  }
  if (doActions) updateQueueActionButtons();
  if (doStats) {
    updateStatusBar();
    updateStatsPanel();
  }
}

function _scheduleUiFlush(flags, throttled = false) {
  if (flags.table) _uiDirty.table = true;
  if (flags.stats) _uiDirty.stats = true;
  if (flags.actions) _uiDirty.actions = true;
  if (throttled) {
    if (_uiThrottleTimer || _uiRafId) return;
    _uiThrottleTimer = setTimeout(() => {
      _uiThrottleTimer = null;
      if (!_uiRafId && (_uiDirty.table || _uiDirty.stats || _uiDirty.actions)) {
        _uiRafId = requestAnimationFrame(_flushUiUpdates);
      }
    }, UI_UPDATE_INTERVAL);
    return;
  }
  if (_uiThrottleTimer) {
    clearTimeout(_uiThrottleTimer);
    _uiThrottleTimer = null;
  }
  if (!_uiRafId) _uiRafId = requestAnimationFrame(_flushUiUpdates);
}

let _recentRenderQueued = false;
function scheduleRecentRender() {
  if (_recentRenderQueued) return;
  _recentRenderQueued = true;
  requestAnimationFrame(() => { _recentRenderQueued = false; renderRecentUploadsPanel(true); });
}

function applyQueueSelectionClasses() {
  const tbody = document.getElementById('queueBody');
  if (tbody) {
    const rows = tbody.getElementsByClassName('queue-row');
    for (let i = 0; i < rows.length; i++) {
      const tr = rows[i];
      const selected = selectedJobIds.has(tr.dataset.jobId);
      if (tr._renderedSelected !== selected) {
        tr.classList.toggle('selected', selected);
        tr.setAttribute('aria-selected', String(selected));
        tr._renderedSelected = selected;
        if (tr._refs) {
          tr._refs.lastSelected = selected;
          tr._refs.lastClass = tr.className;
        }
      }
    }
  }
  const megaBody = document.getElementById('megaTwinBody');
  if (megaBody) {
    const megaRows = megaBody.getElementsByClassName('queue-row');
    for (let i = 0; i < megaRows.length; i++) {
      const tr = megaRows[i];
      const group = tr._renderedGroup;
      const selected = Boolean(group && group.jobIds.length > 0 && group.jobIds.every(id => selectedJobIds.has(id)));
      if (tr._renderedSelected !== selected) {
        tr.classList.toggle('selected', selected);
        tr.setAttribute('aria-selected', String(selected));
        tr._renderedSelected = selected;
        if (tr._megaRefs) {
          tr._megaRefs.lastSelected = selected;
          tr._megaRefs.lastClass = tr.className;
        }
      }
    }
  }
}

function applyRecentSelectionClasses() {
  const tbody = document.getElementById('recentFilesBody');
  if (!tbody) return;
  const rows = tbody.getElementsByClassName('recent-file-row');
  for (let i = 0; i < rows.length; i++) {
    const tr = rows[i];
    const order = parseInt(tr.dataset.order, 10);
    tr.classList.toggle('selected', selectedRecentIds.has(order));
  }
}

function scheduleThrottledUIUpdate(job) {
  if (job) _pendingProgressJobs.add(job);
  _scheduleUiFlush({ table: !job, stats: true, actions: !job }, true);
}

function scheduleStatusChangeUpdate() {
  _scheduleUiFlush({ table: true, stats: true, actions: true }, false);
}

function _hydrateMissingJobSizes(jobsLike) {
  if (!window.api || !window.api.getFileSizes) return;
  const paths = [];
  const seen = new Set();
  const source = Array.isArray(jobsLike) ? jobsLike : queueJobs;
  for (const j of source) {
    if (!j || !j.file || j.sourceType === 'mega') continue;
    if (j.bytesTotal && j.bytesTotal > 0) continue;
    if (seen.has(j.file)) continue;
    seen.add(j.file);
    paths.push(j.file);
  }
  if (paths.length === 0) return;
  window.api.getFileSizes(paths).then((sizeMap) => {
    if (!sizeMap || typeof sizeMap !== 'object') return;
    let changed = false;
    for (const j of queueJobs) {
      if (sizeMap[j.file] && (!j.bytesTotal || j.bytesTotal === 0)) {
        j.bytesTotal = sizeMap[j.file];
        _touchJobRev(j);
        changed = true;
      }
    }
    for (const f of selectedFiles) {
      if (sizeMap[f.path] && (!f.size || f.size === 0)) f.size = sizeMap[f.path];
    }
    if (changed) {
      _queueStatsCache = null;
      if (typeof renderQueueTable === 'function') renderQueueTable();
      if (typeof updateStatusBar === 'function') updateStatusBar();
    }
  }).catch(() => {});
}

function _formatUploadedSize(job) {
  const bt = job.bytesTotal || 0;
  const bu = job.bytesUploaded || 0;
  const s = job.status;
  if (s === 'preview') return bt > 0 ? formatSize(bt) : '...';
  if (s === 'queued' || s === 'getting-server' || s === 'retrying') {
    return bt > 0 ? `${formatSize(bu)} / ${formatSize(bt)}` : '...';
  }
  return `${formatSize(bu)} / ${formatSize(bt)}`;
}

function _resolveJobMegaPhase(job) {
  if (!job) return null;
  if (job.status === 'done' || job.status === 'error' || job.status === 'aborted' || job.status === 'skipped' || job.status === 'preview') {
    return null;
  }
  if (job.megaPhase === 'queued' || job.megaPhase === 'starting' || job.megaPhase === 'downloading' || job.megaPhase === 'staged-ready') {
    return job.megaPhase;
  }
  if (job.megaStage === 'staged-ready') return 'staged-ready';
  if (job.megaStage === 'queued' || job.megaStage === 'waiting-budget' || job.megaStage === 'waiting-download') return 'queued';
  if (job.status === 'uploading' || job.status === 'getting-server') {
    if (job.megaStage === 'preparing') return 'starting';
    if (job.megaStage || job.megaMode || _isMegaStatusDetail(job.statusDetail)) {
      const pct = _getJobMegaPct(job);
      const bps = Number(job.megaSpeedBytesPerSec ?? job.megaSpeedBps) || 0;
      const speedKbs = Number(job.speedKbs) || 0;
      return pct <= 0 && bps <= 0 && speedKbs <= 0 ? 'starting' : 'downloading';
    }
  }
  return null;
}

function _getJobMegaPct(job) {
  if (!job) return 0;
  if (job.megaPct !== undefined && job.megaPct !== null && Number.isFinite(Number(job.megaPct))) {
    return Math.min(100, Math.max(0, Math.round(Number(job.megaPct))));
  }
  if (job.megaPhase === 'staged-ready' || job.megaStage === 'staged-ready') return 100;
  if (typeof job.statusDetail === 'string') {
    const match = job.statusDetail.match(/(\d{1,3})\s*%/);
    if (match) return Math.min(100, Math.max(0, Number(match[1]) || 0));
  }
  return 0;
}

function _getRowVisualStatus(job) {
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued') return 'mega-queued';
  if (phase === 'starting' || phase === 'downloading') return 'mega-downloading';
  if (phase === 'staged-ready') return 'queued';
  return job?.status || 'preview';
}

function _getRowDisplayProgress(job) {
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'downloading') return Math.min(1, Math.max(0, _getJobMegaPct(job) / 100));
  if (phase === 'starting' || phase === 'queued' || phase === 'staged-ready') return 0;
  return Math.min(1, Math.max(0, Number(job?.progress) || 0));
}

function _getRowDisplaySpeed(job) {
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued' || phase === 'staged-ready') return '';
  return job && job.speedKbs > 0 ? `${formatSpeed(job.speedKbs)}` : '';
}

function _isJobActiveForStats(job) {
  if (!job) return false;
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued' || phase === 'staged-ready') return false;
  if (phase === 'downloading' || phase === 'starting') return true;
  return job.status === 'uploading' || job.status === 'getting-server' || job.status === 'retrying';
}

function _isJobWaitingForStats(job) {
  if (!job) return false;
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued' || phase === 'staged-ready') return true;
  if (phase === 'downloading' || phase === 'starting') return false;
  return job.status === 'preview' || job.status === 'queued';
}

const _pendingNoTransitionFills = new Set();
let _noTransitionClearRaf = 0;
function _scheduleNoTransitionClear(fill) {
  _pendingNoTransitionFills.add(fill);
  if (_noTransitionClearRaf) return;
  _noTransitionClearRaf = requestAnimationFrame(() => {
    _noTransitionClearRaf = 0;
    for (const el of _pendingNoTransitionFills) {
      el.classList.remove('no-transition');
    }
    _pendingNoTransitionFills.clear();
  });
}

function _getRowRefs(tr) {
  if (tr._refs) return tr._refs;
  const cells = tr.children;
  if (cells.length < 8) return null;
  const statusCell = cells[3];
  const badge = statusCell.firstElementChild;
  const label = badge ? (badge.firstElementChild || badge) : null;
  const progressCell = cells[7].firstElementChild;
  const barBg = progressCell ? progressCell.firstElementChild : null;
  const fill = barBg ? barBg.firstElementChild : null;
  const pct = progressCell ? progressCell.lastElementChild : null;
  const refs = {
    filename: cells[0],
    size: cells[1],
    host: cells[2],
    statusCell,
    badge,
    label,
    elapsed: cells[4],
    remaining: cells[5],
    speed: cells[6],
    fill,
    pct,
    lastPct: fill ? Number(fill.dataset.lastPct) : 0,
    lastSelected: tr.classList.contains('selected'),
    lastClass: tr.className,
    lastLink: tr.dataset.link || '',
    lastBadgeClass: badge ? badge.className : '',
    lastFillClass: fill ? fill.className : '',
    lastTransform: fill ? fill.style.transform : '',
    lastTitle: statusCell.title || ''
  };
  tr._refs = refs;
  return refs;
}

function _updateRowInPlace(tr, job) {
  const isSelected = selectedJobIds.has(job.id);
  const isJustArrived = _recentlyArrivedJobIds.has(job.id);
  const rev = job._rev || 0;
  if (tr._renderedJob === job && tr._renderedRev === rev && tr._renderedEpoch === _queueRenderEpoch && tr._renderedSelected === isSelected && tr._renderedArrived === isJustArrived) {
    return true;
  }

  const refs = _getRowRefs(tr);
  if (!refs) return false;

  const jobChanged = tr._renderedJob !== job;
  if (jobChanged) {
    if (tr.dataset.jobId !== job.id) tr.dataset.jobId = job.id;
    const fileName = job.fileName || '';
    if (refs.filename.textContent !== fileName) refs.filename.textContent = fileName;
    if (refs.filename.title !== fileName) refs.filename.title = fileName;
    const hoster = job.hoster || '';
    if (refs.host.textContent !== hoster) refs.host.textContent = hoster;
    if (refs.lastTitle) {
      refs.statusCell.removeAttribute('title');
      refs.lastTitle = '';
    }
  }

  const visualStatus = _getRowVisualStatus(job);
  const statusClass = `status-${visualStatus}`;
  const uploadedSize = _formatUploadedSize(job);
  const statusText = getStatusText(job);
  const elapsed = formatTime(job.elapsed);
  const remaining = formatTime(job.remaining);
  const speed = _getRowDisplaySpeed(job);
  const progress = _getRowDisplayProgress(job);
  const pct = Math.round(progress * 100);
  const link = job.result ? (job.result.download_url || job.result.embed_url || '') : '';

  const newClass = `queue-row ${statusClass}${isSelected ? ' selected' : ''}${isJustArrived ? ' is-just-arrived' : ''}`;
  if (refs.lastClass !== newClass) {
    tr.className = newClass;
    refs.lastClass = newClass;
  }
  if (refs.lastLink !== link) {
    tr.dataset.link = link;
    refs.lastLink = link;
  }
  if (refs.lastSelected !== isSelected) {
    tr.setAttribute('aria-selected', String(isSelected));
    refs.lastSelected = isSelected;
  }

  if (refs.size.textContent !== uploadedSize) refs.size.textContent = uploadedSize;
  if (refs.badge) {
    const badgeClass = `status-badge ${statusClass}`;
    if (refs.lastBadgeClass !== badgeClass) {
      refs.badge.className = badgeClass;
      refs.lastBadgeClass = badgeClass;
    }
    if (refs.label && refs.label.textContent !== statusText) refs.label.textContent = statusText;
  }
  if (tr === _hoveredQueueRow) {
    _syncRowStatusTooltip(tr, job);
  }
  if (refs.elapsed.textContent !== elapsed) refs.elapsed.textContent = elapsed;
  if (refs.remaining.textContent !== remaining) refs.remaining.textContent = remaining;
  if (refs.speed.textContent !== speed) refs.speed.textContent = speed;

  const fill = refs.fill;
  if (fill) {
    const prevProgress = refs.lastPct;
    const resetToZero = !jobChanged && progress === 0 && Number.isFinite(prevProgress) && prevProgress > 0;
    const progressTransform = `scaleX(${progress})`;
    const fillClass = `progress-bar-fill ${statusClass}`;
    if (resetToZero) {
      fill.className = `${fillClass} no-transition`;
      fill.style.transform = progressTransform;
      refs.lastFillClass = fillClass;
      refs.lastTransform = progressTransform;
      _scheduleNoTransitionClear(fill);
    } else {
      if (refs.lastTransform !== progressTransform) {
        fill.style.transform = progressTransform;
        refs.lastTransform = progressTransform;
      }
      if (refs.lastFillClass !== fillClass) {
        fill.className = fillClass;
        refs.lastFillClass = fillClass;
      }
    }
    if (refs.lastPct !== progress) {
      refs.lastPct = progress;
      fill.dataset.lastPct = String(progress);
    }
  }
  if (refs.pct) {
    const pctText = job.status === 'preview' ? '' : `${pct}%`;
    if (refs.pct.textContent !== pctText) refs.pct.textContent = pctText;
  }

  tr._renderedJob = job;
  tr._renderedRev = rev;
  tr._renderedEpoch = _queueRenderEpoch;
  tr._renderedSelected = isSelected;
  tr._renderedArrived = isJustArrived;
  return true;
}

function _matchesUploadSidebarFilter(job, filter = uploadSidebarFilter) {
  if (filter === 'active') return _isJobActiveForStats(job);
  if (filter === 'waiting') return _isJobWaitingForStats(job);
  if (filter === 'done') return job.status === 'done';
  if (filter === 'error') return job.status === 'error';
  return true;
}

const _queueSearchNames = new WeakMap();
function _matchesQueueDetailFilter(job) {
  if (queueSearchQuery) {
    const locale = getUiLocale();
    let entry = _queueSearchNames.get(job);
    if (!entry || entry.name !== job.fileName || entry.locale !== locale) {
      entry = { name: job.fileName, locale, text: String(job.fileName || '').toLocaleLowerCase(locale) };
      _queueSearchNames.set(job, entry);
    }
    if (!entry.text.includes(queueSearchQuery)) return false;
  }
  if (queueHosterFilter && job.hoster !== queueHosterFilter) return false;
  if (queueStatusFilter === 'active') return _isJobActiveForStats(job);
  if (queueStatusFilter === 'waiting') return _isJobWaitingForStats(job);
  if (queueStatusFilter === 'done') return job.status === 'done';
  return !queueStatusFilter || job.status === queueStatusFilter;
}

function _getVisibleQueueJobs() {
  const filterKey = `${uploadSidebarFilter}\u0001${queueSearchQuery}\u0001${queueHosterFilter}\u0001${queueStatusFilter}`;
  if (filterKey === 'all\u0001\u0001\u0001') return queueJobs;
  const filtered = queueJobs.filter(job => _matchesUploadSidebarFilter(job) && _matchesQueueDetailFilter(job));
  if (_queueFilterCache.filter === filterKey && _queueFilterCache.source === queueJobs && _queueFilterCache.result.length === filtered.length) {
    let unchanged = true;
    for (let index = 0; index < filtered.length; index++) {
      if (_queueFilterCache.result[index] !== filtered[index]) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return _queueFilterCache.result;
  }
  _queueFilterCache = { filter: filterKey, source: queueJobs, result: filtered };
  return filtered;
}

function _normalizeQueueSelectionToVisible(visibleJobs = _getVisibleQueueJobs()) {
  if (selectedJobIds.size === 0) {
    selectionAnchorJobId = null;
    return false;
  }
  const visibleIds = new Set(visibleJobs.map(job => job.id));
  let changed = false;
  for (const id of selectedJobIds) {
    if (!visibleIds.has(id)) {
      selectedJobIds.delete(id);
      changed = true;
    }
  }
  if (selectionAnchorJobId && !visibleIds.has(selectionAnchorJobId)) {
    selectionAnchorJobId = selectedJobIds.values().next().value || null;
  }
  return changed;
}

function _getVisibleSelectedQueueJobs(predicate) {
  const visibleJobs = _getVisibleQueueJobs();
  _normalizeQueueSelectionToVisible(visibleJobs);
  return visibleJobs.filter(job => selectedJobIds.has(job.id) && (!predicate || predicate(job)));
}

const MEGA_SPLIT_PCT_KEY = 'mhu.megaSplitPct';
const MEGA_SPLIT_DEFAULT_PCT = 40;
const MEGA_SPLIT_MIN_PCT = 24;
const MEGA_SPLIT_MAX_PCT = 55;
const ARRIVAL_HIGHLIGHT_MS = 880;
let _megaTwinSplitPct = (() => {
  try {
    const stored = localStorage.getItem(MEGA_SPLIT_PCT_KEY);
    if (stored !== null && stored !== '') {
      const raw = Number(stored);
      if (Number.isFinite(raw) && raw > 0) {
        return Math.min(MEGA_SPLIT_MAX_PCT, Math.max(MEGA_SPLIT_MIN_PCT, raw));
      }
    }
  } catch {}
  return MEGA_SPLIT_DEFAULT_PCT;
})();
const MEGA_TWIN_VIRTUAL_THRESHOLD = 60;
const MEGA_TWIN_VIRTUAL_OVERSCAN = 6;
const MEGA_TWIN_VIRTUAL_REWINDOW_MARGIN = 2;
let _megaVPoolTbody = null;
let _megaVPoolTop = null;
let _megaVPoolBot = null;
let _megaVPoolRows = [];
let _megaVPoolStart = -1;
let _megaVPoolEnd = -1;
let _megaVPoolTotal = -1;

let _megaTwinCollapsed = false;
let _megaTwinSplitActive = false;
let _megaTwinHasLeftFiles = false;
let _megaTwinGroupsCache = [];
let _megaTwinSelectionAnchorKey = null;
let _activeQueuePane = 'queueMainPane';

function _setQueuePaneSelection(select) {
  const pane = _megaTwinSplitActive ? _activeQueuePane : 'queueMainPane';
  const change = id => select ? selectedJobIds.add(id, pane) : selectedJobIds.delete(id);
  if (pane === 'megaTwinPane') {
    for (const group of _megaTwinGroupsCache) group.jobIds.forEach(change);
    _megaTwinSelectionAnchorKey = select ? _megaTwinGroupsCache[0]?.key ?? null : null;
  } else {
    for (const job of _sortedJobsCache) change(job.id);
    selectionAnchorJobId = select ? _sortedJobsCache[0]?.id ?? null : null;
  }
  applyQueueSelectionClasses();
  updateQueueActionButtons();
}
let _megaTwinListenersBound = false;
let _hoveredMegaTwinRow = null;
let _prevLeftMegaJobIds = new Set();
const _recentlyArrivedJobIds = new Map();
let _arrivalCleanupTimer = null;
const _megaTwinCaptionCache = {
  megaTitle: '',
  megaMeta: '',
  megaCollapseLabel: '',
  queueTitle: '',
  queueMeta: ''
};

function _isMegaJob(job) {
  return Boolean(job && (job.sourceType === 'mega' || String(job.file || '').startsWith('mega://')));
}

function _getMegaFileGroupKey(job) {
  if (!job) return '';
  if (job.file) return String(job.file);
  return `mega-name:${job.fileName || job.id}`;
}

function _isMegaErrorMessage(errorText) {
  return typeof errorText === 'string' && /(?:mega|vorab|proxy|quota|staging|eoverquota)/i.test(errorText);
}

function _shouldPreferRightOnRetry(job) {
  if (!_isMegaJob(job)) return false;
  if (job.status === 'done') return true;
  if (job.status === 'error' || job.status === 'skipped') {
    if (job.isMegaStageError === true) return false;
    if (job.isMegaStageError === false) return true;
    return job.status === 'error' && !_isMegaErrorMessage(job.error);
  }
  return false;
}

function _getMegaGroupPhaseRank(phase) {
  if (phase === 'downloading') return 0;
  if (phase === 'starting') return 1;
  if (phase === 'queued') return 2;
  if (phase === 'preview') return 3;
  if (phase === 'error') return 4;
  return 5;
}

function _resolveMegaGroupMetrics(key, jobs, allHosters, order) {
  let phase = 'preview';
  let bestRank = 99;
  let pct = 0;
  let bytesTotal = 0;
  let explicitDownloaded = -1;
  let speedBps = 0;
  let repJob = jobs[0] || null;
  let revSum = 0;
  const jobIds = [];

  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    jobIds.push(j.id);
    revSum += (j._rev || 0);
    if ((j.bytesTotal || 0) > bytesTotal) bytesTotal = j.bytesTotal || 0;

    const p = _resolveJobMegaPhase(j);
    let itemPhase = 'preview';
    if (p === 'downloading') itemPhase = 'downloading';
    else if (p === 'starting') itemPhase = 'starting';
    else if (p === 'queued' || (j.status === 'queued' && p !== 'staged-ready')) itemPhase = 'queued';
    else if (j.status === 'error') itemPhase = 'error';
    else if (j.status === 'preview') itemPhase = 'preview';

    const rank = _getMegaGroupPhaseRank(itemPhase);
    if (rank < bestRank) {
      bestRank = rank;
      phase = itemPhase;
      repJob = j;
    } else if (rank === bestRank && j.megaStageLeader === true) {
      repJob = j;
    }

    if (itemPhase === 'downloading') {
      const jPct = _getJobMegaPct(j);
      if (jPct > pct) pct = jPct;
      const dl = Number(j.megaDownloadedBytes);
      if (Number.isFinite(dl) && dl >= 0 && dl > explicitDownloaded) explicitDownloaded = Math.round(dl);
      const bps = Number(j.megaSpeedBytesPerSec ?? j.megaSpeedBps) || ((Number(j.speedKbs) || 0) * 1000);
      if (bps > speedBps) speedBps = bps;
    }
  }

  let downloadedBytes = 0;
  if (phase === 'downloading') {
    downloadedBytes = explicitDownloaded >= 0
      ? (bytesTotal > 0 ? Math.min(bytesTotal, explicitDownloaded) : explicitDownloaded)
      : Math.round(bytesTotal * (pct / 100));
  }

  return {
    key,
    fileName: (repJob && repJob.fileName) || '',
    jobs,
    jobIds,
    hosters: allHosters,
    phase,
    pct: phase === 'downloading' ? pct : 0,
    bytesTotal,
    downloadedBytes,
    speedBps: phase === 'downloading' ? speedBps : 0,
    repJob,
    rev: revSum,
    order
  };
}

function _partitionQueueJobsForMegaSplit(allJobs, visibleJobs) {
  const megaGroupsMeta = new Map();
  for (let i = 0; i < allJobs.length; i++) {
    const j = allJobs[i];
    if (!_isMegaJob(j)) continue;
    const key = _getMegaFileGroupKey(j);
    let meta = megaGroupsMeta.get(key);
    if (!meta) {
      meta = { jobs: [], hosters: [], hosterSet: new Set(), hasHandedOff: false, order: i };
      megaGroupsMeta.set(key, meta);
    }
    meta.jobs.push(j);
    if (j.hoster && !meta.hosterSet.has(j.hoster)) {
      meta.hosterSet.add(j.hoster);
      meta.hosters.push(j.hoster);
    }
    const p = _resolveJobMegaPhase(j);
    if (
      p === 'staged-ready'
      || (!p && (j.status === 'getting-server' || j.status === 'uploading' || j.status === 'retrying' || j.status === 'done'))
    ) {
      meta.hasHandedOff = true;
    }
  }

  for (const meta of megaGroupsMeta.values()) {
    meta.allMegaStageError = meta.jobs.length > 0
      && !meta.hasHandedOff
      && meta.jobs.every(j =>
        j.status === 'error'
        && !(Number(j.bytesUploaded) > 0)
        && (j.isMegaStageError === true || (j.isMegaStageError !== false && _isMegaErrorMessage(j.error)))
      );
  }

  const allLeftJobIds = new Set();
  const allRightJobIds = new Set();
  const allLeftGroupBuckets = new Map();

  for (let i = 0; i < allJobs.length; i++) {
    const j = allJobs[i];
    if (!_isMegaJob(j)) {
      allRightJobIds.add(j.id);
      continue;
    }
    const key = _getMegaFileGroupKey(j);
    const meta = megaGroupsMeta.get(key);
    const phase = _resolveJobMegaPhase(j);
    const isLeft = phase === 'queued'
      || phase === 'starting'
      || phase === 'downloading'
      || j.status === 'preview'
      || (j.status === 'queued' && phase !== 'staged-ready' && !meta.hasHandedOff && j._megaPreferRightWhileQueued !== true)
      || meta.allMegaStageError;
    if (isLeft) {
      allLeftJobIds.add(j.id);
      let bucket = allLeftGroupBuckets.get(key);
      if (!bucket) {
        bucket = [];
        allLeftGroupBuckets.set(key, bucket);
      }
      bucket.push(j);
    } else {
      allRightJobIds.add(j.id);
    }
  }

  let totalLeftSpeedBps = 0;
  let hasMegaDownloads = false;
  const unfiltered = visibleJobs === allJobs;
  const visibleLeftGroups = [];
  const leftHostersByKey = unfiltered ? null : new Map();
  for (const [key, bucket] of allLeftGroupBuckets.entries()) {
    const meta = megaGroupsMeta.get(key);
    const hosters = [];
    const seen = new Set();
    for (let i = 0; i < bucket.length; i++) {
      const h = bucket[i].hoster;
      if (h && !seen.has(h)) {
        seen.add(h);
        hosters.push(h);
      }
    }
    const effectiveHosters = hosters.length > 0 ? hosters : meta.hosters;
    const resolved = _resolveMegaGroupMetrics(key, bucket, effectiveHosters, meta.order);
    if (unfiltered) visibleLeftGroups.push(resolved);
    else leftHostersByKey.set(key, effectiveHosters);
    totalLeftSpeedBps += resolved.speedBps;
    if (resolved.phase === 'starting' || resolved.phase === 'downloading' || resolved.phase === 'queued') hasMegaDownloads = true;
  }

  const visibleRightJobs = [];
  const visibleLeftBuckets = new Map();
  for (let i = 0; i < visibleJobs.length; i++) {
    const j = visibleJobs[i];
    if (allLeftJobIds.has(j.id)) {
      if (unfiltered) continue;
      const key = _getMegaFileGroupKey(j);
      let bucket = visibleLeftBuckets.get(key);
      if (!bucket) {
        bucket = [];
        visibleLeftBuckets.set(key, bucket);
      }
      bucket.push(j);
    } else {
      visibleRightJobs.push(j);
    }
  }

  for (const [key, bucket] of visibleLeftBuckets.entries()) {
    const meta = megaGroupsMeta.get(key);
    visibleLeftGroups.push(_resolveMegaGroupMetrics(key, bucket, leftHostersByKey.get(key) || meta.hosters, meta.order));
  }
  visibleLeftGroups.sort((a, b) => {
    const rankDiff = _getMegaGroupPhaseRank(a.phase) - _getMegaGroupPhaseRank(b.phase);
    if (rankDiff !== 0) return rankDiff;
    return a.order - b.order;
  });

  return {
    visibleLeftGroups,
    visibleRightJobs,
    allLeftJobIds,
    allRightJobIds,
    totalLeftFiles: allLeftGroupBuckets.size,
    totalLeftSpeedBps,
    hasMegaDownloads
  };
}

function _scheduleArrivalCleanup() {
  if (_arrivalCleanupTimer !== null) {
    clearTimeout(_arrivalCleanupTimer);
    _arrivalCleanupTimer = null;
  }
  if (_recentlyArrivedJobIds.size === 0) return;
  const now = Date.now();
  let earliest = Infinity;
  for (const [id, expiresAt] of _recentlyArrivedJobIds.entries()) {
    if (expiresAt <= now) {
      _recentlyArrivedJobIds.delete(id);
    } else if (expiresAt < earliest) {
      earliest = expiresAt;
    }
  }
  if (_recentlyArrivedJobIds.size === 0) return;
  const delay = Math.max(20, earliest - now + 16);
  _arrivalCleanupTimer = setTimeout(() => {
    _arrivalCleanupTimer = null;
    const t = Date.now();
    let removedAny = false;
    for (const [id, expiresAt] of _recentlyArrivedJobIds.entries()) {
      if (expiresAt <= t) {
        _recentlyArrivedJobIds.delete(id);
        removedAny = true;
      }
    }
    if (removedAny) {
      const tbody = document.getElementById('queueBody');
      if (tbody) {
        const rows = tbody.getElementsByClassName('queue-row');
        for (let i = 0; i < rows.length; i++) {
          const tr = rows[i];
          if (tr._renderedArrived && !_recentlyArrivedJobIds.has(tr.dataset.jobId)) {
            tr.classList.remove('is-just-arrived');
            tr._renderedArrived = false;
            if (tr._refs) tr._refs.lastClass = tr.className;
          }
        }
      }
    }
    if (_recentlyArrivedJobIds.size > 0) _scheduleArrivalCleanup();
  }, delay);
}

function _applyMegaSplitWidth(pct) {
  const clamped = Math.min(MEGA_SPLIT_MAX_PCT, Math.max(MEGA_SPLIT_MIN_PCT, Math.round(pct * 10) / 10));
  _megaTwinSplitPct = clamped;
  const pane = document.getElementById('megaTwinPane');
  const width = clamped + '%';
  if (pane && (pane.style.flexBasis !== width || pane.style.width !== width)) {
    pane.style.flexBasis = width;
    pane.style.width = width;
    const divider = document.getElementById('megaTwinDivider');
    if (divider) divider.setAttribute('aria-valuenow', String(Math.round(clamped)));
  }
}

function _saveMegaSplitPct(pct) {
  try { localStorage.setItem(MEGA_SPLIT_PCT_KEY, String(pct)); } catch {}
}

function _getMegaTwinVisualStatus(phase) {
  if (phase === 'downloading' || phase === 'starting') return 'mega-downloading';
  if (phase === 'queued') return 'mega-queued';
  if (phase === 'error') return 'error';
  return 'preview';
}

function _getMegaTwinStatusLabel(group, isEn) {
  if (group.phase === 'downloading') {
    return isEn ? `Loading · ${group.pct}%` : `Lädt · ${group.pct} %`;
  }
  if (group.phase === 'starting') return isEn ? 'Starting' : 'Startet';
  if (group.phase === 'queued') return isEn ? 'Waiting' : 'Wartet';
  if (group.phase === 'error') return isEn ? 'Error' : 'Fehler';
  return isEn ? 'Ready' : 'Bereit';
}

function _getMegaTwinStatusTooltip(group) {
  const isEn = uiLocalizer.getLanguage() === 'en';
  const base = _getMegaTwinStatusLabel(group, isEn);
  const job = group.repJob;
  if (!job) return base;
  if (group.phase === 'error') {
    return job.error ? `${base} - ${String(job.error)}` : base;
  }
  if (group.phase === 'queued') {
    const reason = job.megaWaitReason === 'disk-budget'
      ? (isEn ? 'Waiting for free temp cache space' : 'Wartet auf freien Zwischenspeicher')
      : (job.megaWaitReason === 'stage-slot'
        ? (isEn ? 'Waiting for a free temp stage slot' : 'Wartet auf freien Temp-Slot')
        : (isEn ? 'Waiting for a free MEGA download slot' : 'Wartet auf freien MEGA-Download-Slot'));
    return `${base} - ${reason}`;
  }
  if (group.phase === 'starting' || group.phase === 'downloading') {
    const parts = [base];
    const mode = typeof job.megaMode === 'string' && job.megaMode !== 'preparing' ? job.megaMode : '';
    const modeName = _formatMegaModeLabel(mode, isEn);
    if (modeName) parts.push(`${isEn ? 'Mode' : 'Modus'}: ${modeName}`);
    const directSlots = Math.max(0, Number(job.directSlots ?? job.megaDirectSlots) || 0);
    const proxySlots = Math.max(0, Number(job.proxySlots ?? job.megaProxySlots) || 0);
    const poolReady = Math.max(0, Number(job.proxyPoolReady ?? job.megaPoolHealthy ?? job.activeProxies) || 0);
    const slotParts = [];
    if (directSlots > 0) {
      slotParts.push(isEn
        ? `${_formatUiInteger(directSlots)} direct ${directSlots === 1 ? 'connection' : 'connections'}`
        : `${_formatUiInteger(directSlots)} ${directSlots === 1 ? 'Direkt-Verbindung' : 'Direkt-Verbindungen'}`);
    }
    if (proxySlots > 0) {
      slotParts.push(isEn
        ? `${_formatUiInteger(proxySlots)} active proxy ${proxySlots === 1 ? 'slot' : 'slots'}`
        : `${_formatUiInteger(proxySlots)} ${proxySlots === 1 ? 'aktiver Proxy-Slot' : 'aktive Proxy-Slots'}`);
    }
    if (poolReady > 0 && mode !== 'direct' && mode !== 'direct-only' && mode !== 'real-debrid') {
      const poolText = isEn
        ? `${_formatUiInteger(poolReady)} verified proxies in pool`
        : `${_formatUiInteger(poolReady)} geprüfte Proxys im Pool`;
      if (slotParts.length > 0) slotParts[slotParts.length - 1] += ` (${poolText})`;
      else slotParts.push(poolText);
    }
    if (slotParts.length > 0) parts.push(slotParts.join(', '));
    const speedLabel = _formatMegaSpeedLabel(group.speedBps);
    if (speedLabel) parts.push(speedLabel);
    if (job.proxyAuthWarning === true) {
      parts.push(isEn ? 'Check proxy auth/whitelist (HTTP 407/403)' : 'Proxy-Auth/Whitelist prüfen (HTTP 407/403)');
    }
    return parts.join(' - ');
  }
  return base;
}

function _formatMegaSizeRatio(downloadedBytes, totalBytes) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return '...';
  const doneStr = formatSize(downloadedBytes || 0);
  const totalStr = formatSize(totalBytes);
  const doneParts = doneStr.split(' ');
  const totalParts = totalStr.split(' ');
  if (doneParts.length === 2 && totalParts.length === 2 && doneParts[1] === totalParts[1]) {
    return `${doneParts[0]} / ${totalStr}`;
  }
  return `${doneStr} / ${totalStr}`;
}

function _getMegaTwinRowRefs(tr) {
  if (tr._megaRefs) return tr._megaRefs;
  const cells = tr.children;
  if (cells.length < 5) return null;
  const statusCell = cells[3];
  const badge = statusCell.firstElementChild;
  const label = badge ? (badge.firstElementChild || badge) : null;
  const progressCell = cells[4].firstElementChild;
  const barBg = progressCell ? progressCell.firstElementChild : null;
  const fill = barBg ? barBg.firstElementChild : null;
  const pct = progressCell ? progressCell.lastElementChild : null;
  const refs = {
    filename: cells[0],
    size: cells[1],
    host: cells[2],
    statusCell,
    badge,
    label,
    fill,
    pct,
    lastSelected: tr.classList.contains('selected'),
    lastClass: tr.className,
    lastBadgeClass: badge ? badge.className : '',
    lastFillClass: fill ? fill.className : '',
    lastTransform: fill ? fill.style.transform : '',
    lastTitle: statusCell.title || ''
  };
  tr._megaRefs = refs;
  return refs;
}

function _createMegaTwinRowElement() {
  const tr = document.createElement('tr');
  tr.className = 'queue-row';
  tr.tabIndex = 0;
  tr.setAttribute('aria-selected', 'false');
  tr.style.height = `${VIRTUAL_ROW_HEIGHT}px`;

  const tdFilename = document.createElement('td');
  tdFilename.className = 'col-filename';

  const tdSize = document.createElement('td');
  tdSize.className = 'col-size';

  const tdHost = document.createElement('td');
  tdHost.className = 'col-host';

  const tdStatus = document.createElement('td');
  tdStatus.className = 'col-status';
  const badge = document.createElement('span');
  badge.className = 'status-badge';
  const label = document.createElement('span');
  label.className = 'status-badge-label';
  badge.appendChild(label);
  tdStatus.appendChild(badge);

  const tdProgress = document.createElement('td');
  tdProgress.className = 'col-progress';
  const progressWrap = document.createElement('div');
  progressWrap.className = 'progress-cell progress-wrap';
  const barBg = document.createElement('div');
  barBg.className = 'progress-bar-bg';
  const fill = document.createElement('div');
  fill.className = 'progress-bar-fill';
  fill.style.transform = 'scaleX(0)';
  barBg.appendChild(fill);
  const pct = document.createElement('span');
  pct.className = 'progress-pct';
  progressWrap.append(barBg, pct);
  tdProgress.appendChild(progressWrap);

  tr.append(tdFilename, tdSize, tdHost, tdStatus, tdProgress);
  _getMegaTwinRowRefs(tr);
  return tr;
}

function _syncMegaTwinRowTooltip(tr, explicitGroup = null) {
  if (!tr) return;
  const refs = _getMegaTwinRowRefs(tr);
  if (!refs) return;
  const group = explicitGroup || tr._renderedGroup;
  if (!group) return;
  const tip = _getMegaTwinStatusTooltip(group);
  if (refs.lastTitle !== tip) {
    refs.statusCell.title = tip;
    refs.lastTitle = tip;
  }
}

function _updateMegaTwinRowInPlace(tr, group) {
  const isSelected = group.jobIds.length > 0 && group.jobIds.every(id => selectedJobIds.has(id));
  const sig = `${group.key}|${group.phase}|${group.pct}|${group.downloadedBytes}|${group.bytesTotal}|${group.hosters.length}|${group.rev}|${_queueRenderEpoch}`;
  if (tr._renderedMegaSig === sig && tr._renderedSelected === isSelected) {
    tr._renderedGroup = group;
    return true;
  }

  const refs = _getMegaTwinRowRefs(tr);
  if (!refs) return false;

  const isEn = uiLocalizer.getLanguage() === 'en';
  const keyChanged = tr.dataset.megaKey !== group.key;
  if (keyChanged) {
    tr.dataset.megaKey = group.key;
    if (refs.lastTitle) {
      refs.statusCell.removeAttribute('title');
      refs.lastTitle = '';
    }
  }

  if (refs.filename.textContent !== group.fileName) refs.filename.textContent = group.fileName;
  if (refs.filename.title !== group.fileName) refs.filename.title = group.fileName;

  const sizeText = _formatMegaSizeRatio(group.downloadedBytes, group.bytesTotal);
  const sizeTitle = group.bytesTotal > 0 ? `${formatSize(group.downloadedBytes || 0)} / ${formatSize(group.bytesTotal)}` : '...';
  if (refs.size.textContent !== sizeText) refs.size.textContent = sizeText;
  if (refs.size.title !== sizeTitle) refs.size.title = sizeTitle;

  const hosterCount = group.hosters.length;
  const hostText = isEn
    ? `${_formatUiInteger(hosterCount)} ${hosterCount === 1 ? 'hoster' : 'hosters'}`
    : `${_formatUiInteger(hosterCount)} Hoster`;
  const hostTitle = group.hosters.map(getHosterLabel).join(', ');
  if (refs.host.textContent !== hostText) refs.host.textContent = hostText;
  if (refs.host.title !== hostTitle) refs.host.title = hostTitle;

  const visualStatus = _getMegaTwinVisualStatus(group.phase);
  const statusClass = `status-${visualStatus}`;
  const newClass = `queue-row ${statusClass}${isSelected ? ' selected' : ''}`;
  if (refs.lastClass !== newClass) {
    tr.className = newClass;
    refs.lastClass = newClass;
  }
  if (refs.lastSelected !== isSelected) {
    tr.setAttribute('aria-selected', String(isSelected));
    refs.lastSelected = isSelected;
  }

  const statusText = _getMegaTwinStatusLabel(group, isEn);
  if (refs.badge) {
    const badgeClass = `status-badge ${statusClass}`;
    if (refs.lastBadgeClass !== badgeClass) {
      refs.badge.className = badgeClass;
      refs.lastBadgeClass = badgeClass;
    }
    if (refs.label && refs.label.textContent !== statusText) refs.label.textContent = statusText;
  }

  const progress = group.phase === 'downloading' ? Math.min(1, Math.max(0, group.pct / 100)) : 0;
  const progressTransform = `scaleX(${progress})`;
  const fillClass = `progress-bar-fill ${statusClass}`;
  if (refs.fill) {
    if (refs.lastTransform !== progressTransform) {
      refs.fill.style.transform = progressTransform;
      refs.lastTransform = progressTransform;
    }
    if (refs.lastFillClass !== fillClass) {
      refs.fill.className = fillClass;
      refs.lastFillClass = fillClass;
    }
  }
  if (refs.pct) {
    const pctText = group.phase === 'preview' ? '' : (isEn ? `${group.pct}%` : `${group.pct} %`);
    if (refs.pct.textContent !== pctText) refs.pct.textContent = pctText;
  }

  tr._renderedGroup = group;
  tr._renderedMegaSig = sig;
  tr._renderedSelected = isSelected;
  if (tr === _hoveredMegaTwinRow) {
    _syncMegaTwinRowTooltip(tr, group);
  }
  return true;
}

function _resetMegaTwinVirtualPool() {
  if (_hoveredMegaTwinRow && _megaVPoolRows.includes(_hoveredMegaTwinRow)) {
    _hoveredMegaTwinRow = null;
  }
  if (_megaVPoolTbody) {
    delete _megaVPoolTbody.dataset.virtual;
    _megaVPoolTbody.style.height = '';
  }
  _megaVPoolTbody = null;
  _megaVPoolTop = null;
  _megaVPoolBot = null;
  _megaVPoolRows = [];
  _megaVPoolStart = -1;
  _megaVPoolEnd = -1;
  _megaVPoolTotal = -1;
}

function _createMegaTwinVirtualSpacerRow() {
  const tr = document.createElement('tr');
  tr.className = 'virtual-spacer';
  tr.style.height = '0px';
  tr.style.display = 'none';
  const td = document.createElement('td');
  td.colSpan = 5;
  tr.appendChild(td);
  return tr;
}

function _renderMegaTwinVirtualRows(megaBody, groups, fromScroll = false) {
  const scrollContainer = document.getElementById('megaTwinContainer');
  if (!scrollContainer || !megaBody) return;

  const totalGroups = groups.length;
  const viewportHeight = Math.max(scrollContainer.clientHeight, 200);
  const maxScrollTop = Math.max(0, totalGroups * VIRTUAL_ROW_HEIGHT - viewportHeight);
  let scrollTop = Math.min(Math.max(0, scrollContainer.scrollTop || 0), maxScrollTop);
  if (!fromScroll && _megaVPoolTotal > totalGroups && _megaVPoolTbody === megaBody && scrollTop > 0) {
    const index = Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT);
    const anchor = _megaVPoolRows[index - _megaVPoolStart]?.dataset.megaKey;
    if (anchor && anchor !== groups[index]?.key) {
      const first = Math.max(0, index - (_megaVPoolTotal - totalGroups));
      for (let i = first; i < index; i++) {
        if (groups[i].key !== anchor) continue;
        scrollTop = Math.max(0, scrollTop + (i - index) * VIRTUAL_ROW_HEIGHT);
        scrollContainer.scrollTop = scrollTop;
        break;
      }
    }
  }
  const visStart = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT));
  const visEnd = Math.min(totalGroups, Math.ceil((scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT));

  const poolMounted = _megaVPoolTbody === megaBody
    && _megaVPoolTop
    && _megaVPoolBot
    && _megaVPoolTop.parentNode === megaBody
    && _megaVPoolBot.parentNode === megaBody;

  if (poolMounted && _megaVPoolTotal === totalGroups && _megaVPoolRows.length <= visEnd - visStart + 3 * MEGA_TWIN_VIRTUAL_OVERSCAN + 1) {
    const coversStart = _megaVPoolStart === 0 || _megaVPoolStart <= visStart - MEGA_TWIN_VIRTUAL_REWINDOW_MARGIN;
    const coversEnd = _megaVPoolEnd === totalGroups || _megaVPoolEnd >= visEnd + MEGA_TWIN_VIRTUAL_REWINDOW_MARGIN;
    if (coversStart && coversEnd) {
      if (fromScroll) return;
      let sameOrder = _megaVPoolRows.length === (_megaVPoolEnd - _megaVPoolStart);
      if (sameOrder) {
        for (let i = 0; i < _megaVPoolRows.length; i++) {
          const g = groups[_megaVPoolStart + i];
          if (!g || _megaVPoolRows[i].dataset.megaKey !== g.key) {
            sameOrder = false;
            break;
          }
        }
      }
      if (sameOrder) {
        for (let i = 0; i < _megaVPoolRows.length; i++) {
          _updateMegaTwinRowInPlace(_megaVPoolRows[i], groups[_megaVPoolStart + i]);
        }
        return;
      }
    }
  }

  const { startIdx, endIdx, needed } = _virtualQueueWindow(totalGroups, viewportHeight, visStart, MEGA_TWIN_VIRTUAL_OVERSCAN);
  const topPadPx = startIdx * VIRTUAL_ROW_HEIGHT;
  const botPadPx = Math.max(0, (totalGroups - endIdx) * VIRTUAL_ROW_HEIGHT);
  const topPad = `${topPadPx}px`;
  const botPad = `${botPadPx}px`;
  const topDisplay = topPadPx > 0 ? '' : 'none';
  const botDisplay = botPadPx > 0 ? '' : 'none';

  if (_megaVPoolTotal !== totalGroups || !poolMounted) megaBody.style.height = totalGroups * VIRTUAL_ROW_HEIGHT + 'px';
  if (!poolMounted) {
    megaBody.dataset.virtual = 'true';
    const topSpacer = _createMegaTwinVirtualSpacerRow();
    const botSpacer = _createMegaTwinVirtualSpacerRow();
    topSpacer.style.height = topPad;
    topSpacer.style.display = topDisplay;
    botSpacer.style.height = botPad;
    botSpacer.style.display = botDisplay;
    const frag = document.createDocumentFragment();
    frag.appendChild(topSpacer);
    const rows = new Array(needed);
    for (let i = 0; i < needed; i++) {
      const tr = _createMegaTwinRowElement();
      tr.style.transform = 'translateY(' + (startIdx + i) * VIRTUAL_ROW_HEIGHT + 'px)';
      _updateMegaTwinRowInPlace(tr, groups[startIdx + i]);
      rows[i] = tr;
      frag.appendChild(tr);
    }
    frag.appendChild(botSpacer);
    megaBody.replaceChildren(frag);
    _megaVPoolTbody = megaBody;
    _megaVPoolTop = topSpacer;
    _megaVPoolBot = botSpacer;
    _megaVPoolRows = rows;
    _megaVPoolStart = startIdx;
    _megaVPoolEnd = endIdx;
    _megaVPoolTotal = totalGroups;
    return;
  }

  const targetKeys = new Set();
  for (let i = 0; i < needed; i++) targetKeys.add(groups[startIdx + i].key);

  const existingByKey = new Map();
  const recycled = [];
  for (let i = 0; i < _megaVPoolRows.length; i++) {
    const tr = _megaVPoolRows[i];
    const key = tr.dataset.megaKey;
    if (key && targetKeys.has(key) && !existingByKey.has(key)) {
      existingByKey.set(key, tr);
    } else {
      if (tr === _hoveredMegaTwinRow) _hoveredMegaTwinRow = null;
      recycled.push(tr);
    }
  }

  const nextRows = new Array(needed);
  for (let i = 0; i < needed; i++) {
    const group = groups[startIdx + i];
    let tr = existingByKey.get(group.key);
    if (tr) {
      existingByKey.delete(group.key);
    } else {
      tr = recycled.length > 0 ? recycled.pop() : _createMegaTwinRowElement();
    }
    const offset = 'translateY(' + (startIdx + i) * VIRTUAL_ROW_HEIGHT + 'px)';
    if (tr.style.transform !== offset) tr.style.transform = offset;
    _updateMegaTwinRowInPlace(tr, group);
    nextRows[i] = tr;
  }

  for (let i = 0; i < recycled.length; i++) {
    recycled[i].remove();
  }

  let cursor = _megaVPoolTop.nextSibling;
  for (let i = 0; i < needed; i++) {
    const tr = nextRows[i];
    if (tr === cursor) {
      cursor = cursor.nextSibling;
    } else {
      megaBody.insertBefore(tr, cursor || _megaVPoolBot);
    }
  }

  if (_megaVPoolTop.style.height !== topPad) _megaVPoolTop.style.height = topPad;
  if (_megaVPoolTop.style.display !== topDisplay) _megaVPoolTop.style.display = topDisplay;
  if (_megaVPoolBot.style.height !== botPad) _megaVPoolBot.style.height = botPad;
  if (_megaVPoolBot.style.display !== botDisplay) _megaVPoolBot.style.display = botDisplay;
  _megaVPoolRows = nextRows;
  _megaVPoolStart = startIdx;
  _megaVPoolEnd = endIdx;
  _megaVPoolTotal = totalGroups;
}

function _onMegaTwinScroll() {
  if (!_megaTwinSplitActive || _megaTwinGroupsCache.length < MEGA_TWIN_VIRTUAL_THRESHOLD) return;
  const megaBody = document.getElementById('megaTwinBody');
  if (megaBody) _renderMegaTwinVirtualRows(megaBody, _megaTwinGroupsCache, true);
}

function handleMegaTwinRowClick(e, row) {
  const group = row._renderedGroup;
  if (!group || !group.jobIds.length) return;
  if (selectedRecentIds.size > 0) { selectedRecentIds.clear(); applyRecentSelectionClasses(); }

  if (e.ctrlKey || e.metaKey) {
    const allSelected = group.jobIds.every(id => selectedJobIds.has(id));
    if (allSelected) group.jobIds.forEach(id => selectedJobIds.delete(id));
    else group.jobIds.forEach(id => selectedJobIds.add(id));
    _megaTwinSelectionAnchorKey = group.key;
    selectionAnchorJobId = group.jobIds[0] || null;
  } else if (e.shiftKey && _megaTwinSelectionAnchorKey) {
    const keys = _megaTwinGroupsCache.map(g => g.key);
    const anchorIdx = keys.indexOf(_megaTwinSelectionAnchorKey);
    const curIdx = keys.indexOf(group.key);
    if (anchorIdx >= 0 && curIdx >= 0) {
      const from = Math.min(anchorIdx, curIdx);
      const to = Math.max(anchorIdx, curIdx);
      for (let i = from; i <= to; i++) {
        _megaTwinGroupsCache[i].jobIds.forEach(id => selectedJobIds.add(id));
      }
    } else {
      group.jobIds.forEach(id => selectedJobIds.add(id));
    }
  } else {
    selectedJobIds.clear();
    group.jobIds.forEach(id => selectedJobIds.add(id));
    _megaTwinSelectionAnchorKey = group.key;
    selectionAnchorJobId = group.jobIds[0] || null;
  }
  applyQueueSelectionClasses();
  updateQueueActionButtons();
}

function handleMegaTwinRowContextMenu(e, row) {
  e.preventDefault();
  const group = row._renderedGroup;
  if (!group || !group.jobIds.length) return;
  contextMenuTargetJobId = group.jobIds[0];
  const allSelected = group.jobIds.every(id => selectedJobIds.has(id));
  if (!allSelected) {
    selectedJobIds.clear();
    group.jobIds.forEach(id => selectedJobIds.add(id));
    _megaTwinSelectionAnchorKey = group.key;
    selectionAnchorJobId = group.jobIds[0];
    applyQueueSelectionClasses();
    updateQueueActionButtons();
  }
  showContextMenu(e.clientX, e.clientY);
}

function _bindMegaTwinListeners() {
  if (_megaTwinListenersBound) return;
  for (const id of ['megaTwinPane', 'queueMainPane']) {
    const pane = document.getElementById(id);
    const activate = () => {
      _activeQueuePane = id;
      if (selectedRecentIds.size) {
        selectedRecentIds.clear();
        applyRecentSelectionClasses();
      }
    };
    pane.addEventListener('pointerdown', activate, true);
    pane.addEventListener('focusin', activate);
    pane.addEventListener('click', activate, true);
  }
  const megaBody = document.getElementById('megaTwinBody');
  if (megaBody) {
    megaBody.addEventListener('click', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) handleMegaTwinRowClick(e, row);
    });
    megaBody.addEventListener('pointerover', (e) => {
      const row = e.target.closest('.queue-row');
      if (!row || row === _hoveredMegaTwinRow) return;
      _hoveredMegaTwinRow = row;
      _syncMegaTwinRowTooltip(row);
    });
    megaBody.addEventListener('pointerout', (e) => {
      if (!_hoveredMegaTwinRow) return;
      const next = e.relatedTarget && typeof e.relatedTarget.closest === 'function'
        ? e.relatedTarget.closest('.queue-row')
        : null;
      if (next !== _hoveredMegaTwinRow) _hoveredMegaTwinRow = null;
    });
    megaBody.addEventListener('focusin', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) _syncMegaTwinRowTooltip(row);
    });
    megaBody.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) handleMegaTwinRowContextMenu(e, row);
    });
    megaBody.addEventListener('keydown', (e) => {
      const row = e.target.closest('.queue-row');
      if (!row) return;
      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
        e.preventDefault();
        const rect = row.getBoundingClientRect();
        handleMegaTwinRowContextMenu({ preventDefault() {}, clientX: rect.left + 24, clientY: rect.top + 20 }, row);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleMegaTwinRowClick(e, row);
      }
    });
  }

  const megaContainer = document.getElementById('megaTwinContainer');
  if (megaContainer) {
    megaContainer.addEventListener('scroll', _onMegaTwinScroll, { passive: true });
    if (typeof window.ResizeObserver !== 'undefined') {
      new window.ResizeObserver(entries => {
        if (entries[0].contentRect.height > 0) _onMegaTwinScroll();
      }).observe(megaContainer);
    }
  }

  const collapseBtn = document.getElementById('megaTwinCollapseBtn');
  if (collapseBtn) {
    collapseBtn.addEventListener('click', () => {
      _megaTwinCollapsed = true;
      renderQueueTable();
      _applyFittedColumnWidths();
    });
  }

  const expandBtn = document.getElementById('megaStageExpandBtn');
  if (expandBtn) {
    expandBtn.addEventListener('click', () => {
      _megaTwinCollapsed = false;
      renderQueueTable();
      _applyFittedColumnWidths();
    });
  }

  const divider = document.getElementById('megaTwinDivider');
  const splitEl = document.getElementById('megaTwinSplit');
  if (divider && splitEl) {
    divider.addEventListener('pointerdown', (ev) => {
      if (window.innerWidth <= 999) return;
      ev.preventDefault();
      const rect = splitEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      divider.classList.add('is-dragging');
      document.body.classList.add('is-resizing-h');
      if (typeof divider.setPointerCapture === 'function') {
        try { divider.setPointerCapture(ev.pointerId); } catch {}
      }

      let pendingWidth = _megaTwinSplitPct;
      let dragFrame = 0;
      const applyWidth = () => {
        dragFrame = 0;
        _applyMegaSplitWidth(pendingWidth);
      };
      const onMove = moveEv => {
        pendingWidth = ((moveEv.clientX - rect.left) / rect.width) * 100;
        if (!dragFrame) dragFrame = requestAnimationFrame(applyWidth);
      };

      const onUp = () => {
        if (dragFrame) {
          window.cancelAnimationFrame(dragFrame);
          applyWidth();
        }
        divider.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing-h');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        _saveMegaSplitPct(_megaTwinSplitPct);
        _applyFittedColumnWidths();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    divider.addEventListener('dblclick', () => {
      _applyMegaSplitWidth(MEGA_SPLIT_DEFAULT_PCT);
      _saveMegaSplitPct(_megaTwinSplitPct);
      _applyFittedColumnWidths();
    });

    divider.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        _applyMegaSplitWidth(_megaTwinSplitPct - 2);
        _saveMegaSplitPct(_megaTwinSplitPct);
        _applyFittedColumnWidths();
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        _applyMegaSplitWidth(_megaTwinSplitPct + 2);
        _saveMegaSplitPct(_megaTwinSplitPct);
        _applyFittedColumnWidths();
      } else if (ev.key === 'Enter' || ev.key === 'Home') {
        ev.preventDefault();
        _applyMegaSplitWidth(MEGA_SPLIT_DEFAULT_PCT);
        _saveMegaSplitPct(_megaTwinSplitPct);
        _applyFittedColumnWidths();
      }
    });
  }

  _megaTwinListenersBound = true;
}

function _renderMegaTwinPane(partition) {
  const splitEl = document.getElementById('megaTwinSplit');
  const leftPane = document.getElementById('megaTwinPane');
  const divider = document.getElementById('megaTwinDivider');
  const rightCaption = document.getElementById('queueMainCaptionBar');
  const megaContainer = document.getElementById('megaTwinContainer');
  const megaBody = document.getElementById('megaTwinBody');

  if (partition.totalLeftFiles === 0) _megaTwinCollapsed = false;
  _megaTwinHasLeftFiles = partition.totalLeftFiles > 0;
  const showSplit = partition.totalLeftFiles > 0 && !_megaTwinCollapsed;
  const splitChanged = showSplit !== _megaTwinSplitActive;
  _megaTwinSplitActive = showSplit;
  if (!showSplit) _activeQueuePane = 'queueMainPane';

  if (leftPane && leftPane.hidden === showSplit) leftPane.hidden = !showSplit;
  if (divider && divider.hidden === showSplit) divider.hidden = !showSplit;
  if (rightCaption && rightCaption.hidden === showSplit) rightCaption.hidden = !showSplit;
  if (splitEl) splitEl.classList.toggle('is-split-active', showSplit);

  if (showSplit) {
    _applyMegaSplitWidth(_megaTwinSplitPct);
    const isEn = uiLocalizer.getLanguage() === 'en';
    const megaTitle = `${isEn ? 'MEGA Downloads' : 'MEGA-Downloads'} (${_formatUiInteger(partition.visibleLeftGroups.length)})`;
    const speedLabel = '· ' + (_formatMegaSpeedLabel(partition.totalLeftSpeedBps) || '0 B/s');
    const collapseLabel = isEn ? 'Collapse MEGA downloads' : 'MEGA-Downloads einklappen';
    const activeRightCount = partition.visibleRightJobs.reduce((acc, j) => acc + (_isJobActiveForStats(j) ? 1 : 0), 0);
    const queueTitle = `${isEn ? 'Upload Queue' : 'Upload-Queue'} (${_formatUiInteger(partition.visibleRightJobs.length)})`;
    const queueMeta = activeRightCount > 0 ? `· ${_formatUiInteger(activeRightCount)} ${isEn ? 'active' : 'aktiv'}` : '';

    const megaTitleEl = document.getElementById('megaTwinCaptionTitle');
    if (megaTitleEl && _megaTwinCaptionCache.megaTitle !== megaTitle) {
      megaTitleEl.textContent = megaTitle;
      _megaTwinCaptionCache.megaTitle = megaTitle;
    }
    const megaMetaEl = document.getElementById('megaTwinCaptionMeta');
    if (megaMetaEl && _megaTwinCaptionCache.megaMeta !== speedLabel) {
      megaMetaEl.textContent = speedLabel;
      _megaTwinCaptionCache.megaMeta = speedLabel;
    }
    const collapseBtn = document.getElementById('megaTwinCollapseBtn');
    if (collapseBtn && _megaTwinCaptionCache.megaCollapseLabel !== collapseLabel) {
      collapseBtn.title = collapseLabel;
      collapseBtn.setAttribute('aria-label', collapseLabel);
      _megaTwinCaptionCache.megaCollapseLabel = collapseLabel;
    }
    const queueTitleEl = document.getElementById('queueMainCaptionTitle');
    if (queueTitleEl && _megaTwinCaptionCache.queueTitle !== queueTitle) {
      queueTitleEl.textContent = queueTitle;
      _megaTwinCaptionCache.queueTitle = queueTitle;
    }
    const queueMetaEl = document.getElementById('queueMainCaptionMeta');
    if (queueMetaEl && _megaTwinCaptionCache.queueMeta !== queueMeta) {
      queueMetaEl.textContent = queueMeta;
      _megaTwinCaptionCache.queueMeta = queueMeta;
    }
  }

  _megaTwinGroupsCache = partition.visibleLeftGroups;

  if (megaContainer) {
    const leftFilteredEmpty = showSplit && partition.totalLeftFiles > 0 && partition.visibleLeftGroups.length === 0;
    megaContainer.classList.toggle('filter-empty', leftFilteredEmpty);
    const nextLabel = leftFilteredEmpty ? localizeUiText('Keine passenden MEGA-Downloads.') : '';
    if ((megaContainer.dataset.emptyLabel || '') !== nextLabel) megaContainer.dataset.emptyLabel = nextLabel;
  }

  if (megaBody) {
    if (!showSplit || partition.visibleLeftGroups.length === 0) {
      if (_megaVPoolTbody !== null) _resetMegaTwinVirtualPool();
      if (megaBody.childElementCount > 0) megaBody.replaceChildren();
    } else if (partition.visibleLeftGroups.length >= MEGA_TWIN_VIRTUAL_THRESHOLD) {
      _renderMegaTwinVirtualRows(megaBody, partition.visibleLeftGroups, false);
    } else {
      const groups = partition.visibleLeftGroups;
      const hasVirtualSpacers = _megaVPoolTbody !== null || megaBody.getElementsByClassName('virtual-spacer').length > 0;
      if (hasVirtualSpacers) {
        _resetMegaTwinVirtualPool();
        const frag = document.createDocumentFragment();
        for (let i = 0; i < groups.length; i++) {
          const tr = _createMegaTwinRowElement();
          _updateMegaTwinRowInPlace(tr, groups[i]);
          frag.appendChild(tr);
        }
        megaBody.replaceChildren(frag);
      } else {
        const existingRows = megaBody.getElementsByClassName('queue-row');
        const reused = Math.min(existingRows.length, groups.length);
        for (let i = 0; i < reused; i++) {
          _updateMegaTwinRowInPlace(existingRows[i], groups[i]);
        }
        if (existingRows.length < groups.length) {
          const frag = document.createDocumentFragment();
          for (let i = reused; i < groups.length; i++) {
            const tr = _createMegaTwinRowElement();
            _updateMegaTwinRowInPlace(tr, groups[i]);
            frag.appendChild(tr);
          }
          megaBody.appendChild(frag);
        } else if (existingRows.length > groups.length) {
          while (megaBody.children.length > groups.length) {
            megaBody.lastElementChild.remove();
          }
        }
      }
    }
  }

  if (splitChanged && _hasCustomColumnWidths && !_pendingColumnFitRaf) {
    _pendingColumnFitRaf = requestAnimationFrame(() => {
      _pendingColumnFitRaf = 0;
      _applyFittedColumnWidths();
    });
  }
}

function _refreshTransferRows(frame, changes) {
  if (!frame || frame.source !== queueJobs || frame.revision !== _queueStructureRev || frame.epoch !== _queueRenderEpoch
    || _hasActiveQueueFilters() || (queueSortState.key && !_STATIC_SORT_KEYS.has(queueSortState.key))
    || frame.groups !== _megaTwinGroupsCache) return false;

  let speed = 0;
  let megaChanged = false;
  for (const group of frame.groups) {
    if (group.jobs.some(job => changes.has(job))) {
      const current = _resolveMegaGroupMetrics(group.key, group.jobs, group.hosters, group.order);
      if (current.phase !== group.phase) return false;
      Object.assign(group, current);
      megaChanged = true;
    }
    speed += group.speedBps;
  }

  if (megaChanged) {
    syncMegaSpeedSparkline(true, speed);
    if (_megaTwinSplitActive && frame.megaBody) {
      const caption = document.getElementById('megaTwinCaptionMeta');
      const text = caption ? '· ' + (_formatMegaSpeedLabel(speed) || '0 B/s') : '';
      if (caption && _megaTwinCaptionCache.megaMeta !== text) {
        caption.textContent = text;
        _megaTwinCaptionCache.megaMeta = text;
      }
      const rows = _megaVPoolTbody === frame.megaBody ? _megaVPoolRows : frame.megaBody.children;
      for (const row of rows) {
        const group = row._renderedGroup;
        if (group && group.jobs.some(job => changes.has(job))) _updateMegaTwinRowInPlace(row, group);
      }
    }
  }

  const rows = _vPoolTbody === frame.body ? _vPoolRows : frame.body.children;
  for (const row of rows) {
    const job = row._renderedJob;
    if (job && changes.has(job)) _updateRowInPlace(row, job);
  }
  return true;
}

function renderQueueTable() {
  const tbody = document.getElementById('queueBody');
  if (!tbody) return;

  _bindMegaTwinListeners();
  syncQueueHosterFilterOptions();
  const visibleJobs = _getVisibleQueueJobs();
  let selectionChanged = _normalizeQueueSelectionToVisible(visibleJobs);
  const partition = _partitionQueueJobsForMegaSplit(queueJobs, visibleJobs);
  if (selectedJobIds.dropMoved(partition.allLeftJobIds)) {
    selectionChanged = true;
    if (!selectedJobIds.has(selectionAnchorJobId)) selectionAnchorJobId = null;
    if (_megaTwinSelectionAnchorKey && !partition.visibleLeftGroups.some(group => group.key === _megaTwinSelectionAnchorKey)) {
      _megaTwinSelectionAnchorKey = partition.visibleLeftGroups.find(group => group.jobIds.some(id => selectedJobIds.has(id)))?.key ?? null;
    }
  }

  if (_prevLeftMegaJobIds.size > 0) {
    const now = Date.now();
    let arrivedAny = false;
    for (const id of _prevLeftMegaJobIds) {
      if (!partition.allLeftJobIds.has(id) && partition.allRightJobIds.has(id)) {
        _recentlyArrivedJobIds.set(id, now + ARRIVAL_HIGHLIGHT_MS);
        arrivedAny = true;
      }
    }
    if (arrivedAny) _scheduleArrivalCleanup();
  }
  _prevLeftMegaJobIds = partition.allLeftJobIds;

  _renderMegaTwinPane(partition);
  syncMegaSpeedSparkline(partition.hasMegaDownloads, partition.totalLeftSpeedBps);
  _queueProgressFrame = visibleJobs === queueJobs ? {
    source: queueJobs,
    revision: _queueStructureRev,
    epoch: _queueRenderEpoch,
    groups: partition.visibleLeftGroups,
    body: tbody,
    megaBody: document.getElementById('megaTwinBody')
  } : null;

  const right = partition.visibleRightJobs;
  if (!queueSortState.key) {
    _sortedJobsCache = right;
  } else {
    const previous = _queueSortSource;
    if (right.length !== previous.length || right.some((job, i) => previous[i] !== job)) _queueSortSource = right;
    _sortedJobsCache = sortQueueJobs(_queueSortSource);
  }
  if (selectionChanged) updateQueueActionButtons();
  const totalRows = _sortedJobsCache.length;
  const queueContainer = document.getElementById('queueContainer');
  const filteredEmpty = totalRows === 0 && partition.allRightJobIds.size > 0 && (uploadSidebarFilter !== 'all' || queueSearchQuery || queueHosterFilter || queueStatusFilter);
  if (queueContainer) {
    queueContainer.classList.toggle('filter-empty', filteredEmpty);
    const nextEmptyLabel = filteredEmpty ? localizeUiText('Keine Uploads entsprechen diesem Filter.') : '';
    if ((queueContainer.dataset.emptyLabel || '') !== nextEmptyLabel) queueContainer.dataset.emptyLabel = nextEmptyLabel;
  }

  if (totalRows < VIRTUAL_SCROLL_THRESHOLD) {
    const existingRows = tbody.getElementsByClassName('queue-row');
    const hasVirtualSpacers = _vPoolTbody !== null || tbody.getElementsByClassName('virtual-spacer').length > 0;
    if (hasVirtualSpacers) _resetVirtualRowPool();
    if (!hasVirtualSpacers && existingRows.length === totalRows && totalRows > 0) {
      let rebuilt = false;
      for (let i = 0; i < totalRows; i++) {
        if (!_updateRowInPlace(existingRows[i], _sortedJobsCache[i])) {
          rebuilt = true;
          break;
        }
      }
      if (rebuilt) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < totalRows; i++) {
          const tr = _createPoolRowElement();
          _updateRowInPlace(tr, _sortedJobsCache[i]);
          frag.appendChild(tr);
        }
        tbody.replaceChildren(frag);
        _lastVisibleRange = { start: -1, end: -1, total: totalRows };
      }
    } else if (totalRows === 0) {
      tbody.replaceChildren();
      _lastVisibleRange = { start: -1, end: -1, total: 0 };
    } else if (!hasVirtualSpacers && existingRows.length > 0) {
      const reused = Math.min(existingRows.length, totalRows);
      for (let i = 0; i < reused; i++) {
        _updateRowInPlace(existingRows[i], _sortedJobsCache[i]);
      }
      if (existingRows.length < totalRows) {
        const frag = document.createDocumentFragment();
        for (let i = reused; i < totalRows; i++) {
          const tr = _createPoolRowElement();
          _updateRowInPlace(tr, _sortedJobsCache[i]);
          frag.appendChild(tr);
        }
        tbody.appendChild(frag);
      } else {
        while (tbody.children.length > totalRows) {
          tbody.lastElementChild.remove();
        }
      }
      _lastVisibleRange = { start: -1, end: -1, total: totalRows };
    } else {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < totalRows; i++) {
        const tr = _createPoolRowElement();
        _updateRowInPlace(tr, _sortedJobsCache[i]);
        frag.appendChild(tr);
      }
      tbody.replaceChildren(frag);
      _lastVisibleRange = { start: -1, end: -1, total: totalRows };
    }
  } else {
    _renderVirtualRows(tbody, false);
  }

  const hasOverflow = totalRows >= VIRTUAL_SCROLL_THRESHOLD;
  if (_hasCustomColumnWidths && hasOverflow !== _lastQueueHadOverflow) {
    _lastQueueHadOverflow = hasOverflow;
    if (!_pendingColumnFitRaf) {
      _pendingColumnFitRaf = requestAnimationFrame(() => {
        _pendingColumnFitRaf = 0;
        _applyFittedColumnWidths();
      });
    }
  } else {
    _lastQueueHadOverflow = hasOverflow;
  }

  if (!_queueListenersBound) {
    _queueListenersBound = true;
    tbody.addEventListener('click', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) handleRowClick(e, row);
    });
    tbody.addEventListener('pointerover', (e) => {
      const row = e.target.closest('.queue-row');
      if (!row || row === _hoveredQueueRow) return;
      _hoveredQueueRow = row;
      _syncRowStatusTooltip(row);
    });
    tbody.addEventListener('pointerout', (e) => {
      if (!_hoveredQueueRow) return;
      const next = e.relatedTarget && typeof e.relatedTarget.closest === 'function'
        ? e.relatedTarget.closest('.queue-row')
        : null;
      if (next !== _hoveredQueueRow) _hoveredQueueRow = null;
    });
    tbody.addEventListener('focusin', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) _syncRowStatusTooltip(row);
    });
    tbody.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.queue-row');
      if (row) handleRowContextMenu(e, row);
    });
    tbody.addEventListener('keydown', (e) => {
      const row = e.target.closest('.queue-row');
      if (!row) return;
      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
        e.preventDefault();
        const rect = row.getBoundingClientRect();
        handleRowContextMenu({ preventDefault() {}, clientX: rect.left + 24, clientY: rect.top + 20 }, row);
        return;
      }
      if (['Enter', ' '].includes(e.key)) {
        e.preventDefault();
        handleRowClick(e, row);
      }
    });
  }

  const hasFailedJobs = queueJobs.some(j => j.status === 'error');
  if (_lastRetryFailedVisible !== hasFailedJobs) {
    _lastRetryFailedVisible = hasFailedJobs;
    const retryFailedBtn = document.getElementById('retryFailedBtn');
    if (retryFailedBtn) retryFailedBtn.style.display = hasFailedJobs ? 'inline-block' : 'none';
  }
  syncQueueSortHeaders();
  updateMegaStageStrip();
}

function syncQueueSortHeaders() {
  const sig = `${queueSortState.key}|${queueSortState.direction}`;
  if (sig === _lastQueueSortHeaderSig) return;
  _lastQueueSortHeaderSig = sig;
  document.querySelectorAll('#queueTable th.sortable').forEach(header => {
    const active = header.dataset.sort === queueSortState.key;
    header.setAttribute('aria-sort', active ? (queueSortState.direction === 'asc' ? 'ascending' : 'descending') : 'none');
  });
}

function _renderVirtualRows(tbody, fromScroll = false) {
  const scrollContainer = document.getElementById('queueContainer');
  if (!scrollContainer) return;

  const totalRows = _sortedJobsCache.length;
  const viewportHeight = Math.max(scrollContainer.clientHeight, 200);
  const maxScrollTop = Math.max(0, totalRows * VIRTUAL_ROW_HEIGHT - viewportHeight);
  const scrollTop = Math.min(Math.max(0, scrollContainer.scrollTop || 0), maxScrollTop);
  const visStart = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT));
  const visEnd = Math.min(totalRows, Math.ceil((scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT));

  const poolMounted = _vPoolTbody === tbody && _vPoolTop && _vPoolBot && _vPoolTop.parentNode === tbody && _vPoolBot.parentNode === tbody;
  if (poolMounted && _vPoolTotal === totalRows && _vPoolRows.length <= visEnd - visStart + 3 * VIRTUAL_OVERSCAN + 1) {
    const coversStart = _vPoolStart === 0 || _vPoolStart <= visStart - VIRTUAL_REWINDOW_MARGIN;
    const coversEnd = _vPoolEnd === totalRows || _vPoolEnd >= visEnd + VIRTUAL_REWINDOW_MARGIN;
    if (coversStart && coversEnd) {
      if (fromScroll) return;
      for (let i = 0; i < _vPoolRows.length; i++) {
        const job = _sortedJobsCache[_vPoolStart + i];
        if (job) _updateRowInPlace(_vPoolRows[i], job);
      }
      return;
    }
  }

  const { startIdx, endIdx, needed } = _virtualQueueWindow(totalRows, viewportHeight, visStart, VIRTUAL_OVERSCAN);
  const topPadPx = startIdx * VIRTUAL_ROW_HEIGHT;
  const botPadPx = Math.max(0, (totalRows - endIdx) * VIRTUAL_ROW_HEIGHT);
  const topPad = `${topPadPx}px`;
  const botPad = `${botPadPx}px`;
  const topDisplay = topPadPx > 0 ? '' : 'none';
  const botDisplay = botPadPx > 0 ? '' : 'none';

  if (!poolMounted) {
    const topSpacer = _createVirtualSpacerRow();
    const botSpacer = _createVirtualSpacerRow();
    topSpacer.style.height = topPad;
    topSpacer.style.display = topDisplay;
    botSpacer.style.height = botPad;
    botSpacer.style.display = botDisplay;
    const frag = document.createDocumentFragment();
    frag.appendChild(topSpacer);
    const rows = new Array(needed);
    for (let i = 0; i < needed; i++) {
      const tr = _createPoolRowElement();
      _updateRowInPlace(tr, _sortedJobsCache[startIdx + i]);
      rows[i] = tr;
      frag.appendChild(tr);
    }
    frag.appendChild(botSpacer);
    tbody.replaceChildren(frag);
    _vPoolTbody = tbody;
    _vPoolTop = topSpacer;
    _vPoolBot = botSpacer;
    _vPoolRows = rows;
    _vPoolStart = startIdx;
    _vPoolEnd = endIdx;
    _vPoolTotal = totalRows;
    _lastVisibleRange = { start: startIdx, end: endIdx, total: totalRows };
    return;
  }

  const overlapStart = Math.max(_vPoolStart, startIdx);
  const overlapEnd = Math.min(_vPoolEnd, endIdx);
  const focusedRow = document.activeElement;
  if (focusedRow?.parentNode === tbody) {
    const index = _vPoolStart + _vPoolRows.indexOf(focusedRow);
    if (index < overlapStart || index >= overlapEnd || focusedRow.dataset.jobId !== _sortedJobsCache[index]?.id) {
      focusedRow.blur();
    }
  }
  if (overlapEnd > overlapStart && _vPoolStart >= 0) {
    const dropTop = overlapStart - _vPoolStart;
    const dropBot = _vPoolEnd - overlapEnd;
    const kept = _vPoolRows.slice(dropTop, _vPoolRows.length - dropBot);
    const recycled = [];
    for (let i = 0; i < dropTop; i++) recycled.push(_vPoolRows[i]);
    for (let i = _vPoolRows.length - dropBot; i < _vPoolRows.length; i++) recycled.push(_vPoolRows[i]);

    const addHead = overlapStart - startIdx;
    const addTail = endIdx - overlapEnd;
    const headRows = [];
    const tailRows = [];

    if (addHead > 0) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < addHead; i++) {
        const tr = recycled.length > 0 ? recycled.pop() : _createPoolRowElement();
        _updateRowInPlace(tr, _sortedJobsCache[startIdx + i]);
        headRows.push(tr);
        frag.appendChild(tr);
      }
      tbody.insertBefore(frag, _vPoolTop.nextSibling);
    }
    if (addTail > 0) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < addTail; i++) {
        const tr = recycled.length > 0 ? recycled.pop() : _createPoolRowElement();
        _updateRowInPlace(tr, _sortedJobsCache[overlapEnd + i]);
        tailRows.push(tr);
        frag.appendChild(tr);
      }
      tbody.insertBefore(frag, _vPoolBot);
    }
    for (let i = 0; i < recycled.length; i++) {
      recycled[i].remove();
    }
    if (!fromScroll || _vPoolTotal !== totalRows) {
      for (let i = 0; i < kept.length; i++) {
        _updateRowInPlace(kept[i], _sortedJobsCache[overlapStart + i]);
      }
    }
    _vPoolRows = headRows.concat(kept, tailRows);
  } else {
    const frag = document.createDocumentFragment();
    frag.appendChild(_vPoolTop);
    for (let i = 0; i < needed; i++) {
      const row = _vPoolRows[i] || (_vPoolRows[i] = _createPoolRowElement());
      _updateRowInPlace(row, _sortedJobsCache[startIdx + i]);
      frag.appendChild(row);
    }
    _vPoolRows.length = needed;
    frag.appendChild(_vPoolBot);
    tbody.replaceChildren(frag);
  }

  if (_vPoolTop.style.height !== topPad) _vPoolTop.style.height = topPad;
  if (_vPoolTop.style.display !== topDisplay) _vPoolTop.style.display = topDisplay;
  if (_vPoolBot.style.height !== botPad) _vPoolBot.style.height = botPad;
  if (_vPoolBot.style.display !== botDisplay) _vPoolBot.style.display = botDisplay;
  _vPoolStart = startIdx;
  _vPoolEnd = endIdx;
  _vPoolTotal = totalRows;
  _lastVisibleRange = { start: startIdx, end: endIdx, total: totalRows };
}

function _onQueueScroll() {
  if (_sortedJobsCache.length < VIRTUAL_SCROLL_THRESHOLD || !document.getElementById('upload-view').classList.contains('active')) return;
  const tbody = document.getElementById('queueBody');
  if (tbody) _renderVirtualRows(tbody, true);
}

const _collatorDE = new Intl.Collator('de', { sensitivity: 'base', numeric: true });
const _collatorSimple = new Intl.Collator('de');

// Queue sort memoization. Keys that don't change after a job enters the queue
// (filename, host) reuse the cached result across progress-driven re-renders.
// Dynamic keys (status/speed/progress) AND size (which goes 0 → actual when
// queue sorted by size during previews would be stuck in all-zeros order.
//
// CRITICAL: the cache also tracks jobsRef (identity of the queueJobs array) so
// that a full replacement (e.g. backup import, queue restore) invalidates the
// cache. Length alone can match across a replace and would otherwise pin the
// though queueJobs itself has fresh objects. Observed as "upload runs in
// status bar but all rows stay 'Bereit'" after importing a backup.
let _queueSortCache = { sig: '', result: [], jobsRef: null };
const _STATIC_SORT_KEYS = new Set(['filename', 'host']);

// Dynamic-key sort throttle: status/speed/progress/size change on every
// progress tick, so a strict per-call sort is O(N log N) per render. Within
// one UI_UPDATE_INTERVAL window (200ms), reuse the previous sort even if it's
// at 5000 queued jobs this is the difference between smooth and stuttering.
// Uses lib/throttled-cache.js (see tests/throttled-cache.test.js).
const DYNAMIC_SORT_REFRESH_MS = 200;
const _dynamicSortCache = window.ThrottledCache
  ? window.ThrottledCache.makeThrottledCache(DYNAMIC_SORT_REFRESH_MS)
  : { get: () => undefined, set: (s, i, v) => v, clear: () => {} };

function sortQueueJobs(jobs) {
  const { key, direction } = queueSortState;
  if (!key) return jobs.slice();
  const factor = direction === 'asc' ? 1 : -1;
  const canCache = _STATIC_SORT_KEYS.has(key);
  const sig = canCache ? `${key}|${direction}|${jobs.length}|${_queueStructureRev}` : '';
  if (sig && _queueSortCache.sig === sig && _queueSortCache.jobsRef === jobs) {
    return _queueSortCache.result;
  }
  const dynSig = !canCache ? `${key}|${direction}|${jobs.length}|${_queueStructureRev}` : '';
  if (dynSig) {
    const cached = _dynamicSortCache.get(dynSig, jobs);
    if (cached) return cached;
  }

  const sorted = jobs.slice().sort((a, b) => {
    let cmp = 0;
    if (key === 'filename') cmp = _collatorDE.compare(a.fileName, b.fileName);
    else if (key === 'size') cmp = (a.bytesTotal || 0) - (b.bytesTotal || 0);
    else if (key === 'host') cmp = _collatorSimple.compare(a.hoster, b.hoster);
    else if (key === 'status') cmp = getStatusOrder(a) - getStatusOrder(b);
    else if (key === 'speed') cmp = (a.speedKbs || 0) - (b.speedKbs || 0);
    else if (key === 'progress') cmp = _getRowDisplayProgress(a) - _getRowDisplayProgress(b);
    return cmp * factor;
  });
  if (sig) _queueSortCache = { sig, result: sorted, jobsRef: jobs };
  else _dynamicSortCache.set(dynSig, jobs, sorted);
  return sorted;
}

function getStatusOrder(jobOrStatus) {
  const status = typeof jobOrStatus === 'string' ? jobOrStatus : jobOrStatus?.status;
  const phase = typeof jobOrStatus === 'object' && jobOrStatus ? _resolveJobMegaPhase(jobOrStatus) : null;
  if (phase === 'downloading' || phase === 'starting') return 2;
  if (phase === 'staged-ready') return 3;
  if (phase === 'queued') return 5;
  const order = {
    uploading: 0,
    'getting-server': 1,
    retrying: 4,
    queued: 6,
    preview: 7,
    done: 8,
    aborted: 9,
    error: 10,
    skipped: 11
  };
  return order[status] ?? 7;
}

function _getStatusLabelCache() {
  const lang = uiLocalizer.getLanguage();
  if (_statusLabelCache && _statusLabelCacheLang === lang) return _statusLabelCache;
  _statusLabelCacheLang = lang;
  _statusLabelCache = {
    lang,
    ready: localizeUiText('Bereit'),
    interrupted: localizeUiText('Unterbrochen · bereit zum Fortsetzen'),
    queued: localizeUiText('Wartet'),
    server: localizeUiText('Server…'),
    upload: localizeUiText('Upload'),
    uploading: localizeUiText('Lädt hoch'),
    done: localizeUiText('Fertig'),
    aborted: localizeUiText('Abgebrochen'),
    error: localizeUiText('Fehlgeschlagen'),
    skipped: localizeUiText('Übersprungen'),
    primary: localizeUiText('Primär'),
    megaQueued: localizeUiText('Vorab-Queue'),
    megaStarting: localizeUiText('MEGA startet'),
    megaLoading: localizeUiText('MEGA lädt'),
    megaReady: localizeUiText('MEGA bereit · Wartet')
  };
  return _statusLabelCache;
}

function _clearJobMegaRuntimeFields(job) {
  if (!job) return;
  delete job.activeProxies;
  delete job.megaStage;
  delete job.megaMode;
  delete job.megaPhase;
  delete job.megaPct;
  delete job.megaDownloadedBytes;
  delete job.isMegaStageError;
  delete job.megaWaitReason;
  delete job.megaSpeedBytesPerSec;
  delete job.megaSpeedBps;
  delete job.megaDirectSlots;
  delete job.megaProxySlots;
  delete job.megaPoolHealthy;
  delete job.megaStageLeader;
  delete job.directSlots;
  delete job.proxySlots;
  delete job.proxyPoolReady;
  delete job.distinctProxiesUsed;
  delete job.proxyAuthWarning;
  delete job._megaPreferRightWhileQueued;
}
window._clearJobMegaRuntimeFields = _clearJobMegaRuntimeFields;

function _isMegaStatusDetail(detail) {
  return typeof detail === 'string' && /^(?:Mega|Vorab-Queue)(?:[\s-]|$)/i.test(detail.trim());
}

function _formatMegaSpeedLabel(bytesPerSec) {
  const bps = Number(bytesPerSec);
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 10_000_000) return `${_formatUiInteger(Math.round(bps / 1_000_000))} MB/s`;
  if (bps >= 1_000_000) return `${_formatUiDecimal(bps / 1_000_000, 1)} MB/s`;
  if (bps >= 1_000) return `${_formatUiInteger(Math.round(bps / 1_000))} KB/s`;
  return '';
}

function _formatMegaGbValue(bytes) {
  const gb = (Number(bytes) || 0) / (1024 * 1024 * 1024);
  if (!Number.isFinite(gb) || gb <= 0) return '0';
  if (gb >= 100 || Math.abs(gb - Math.round(gb)) < 0.05) return _formatUiInteger(Math.round(gb));
  return _formatUiDecimal(gb, 1);
}

function _formatMegaModeLabel(mode, isEn) {
  if (mode === 'hybrid') return 'Hybrid';
  if (mode === 'proxy-swarm' || mode === 'smart-proxy') return isEn ? 'Proxy Swarm' : 'Proxy-Schwarm';
  if (mode === 'direct' || mode === 'direct-only') return isEn ? 'Direct' : 'Direkt';
  if (mode === 'real-debrid') return 'Real-Debrid';
  return '';
}

function getAccountLabel(job) {
  if (!job || !job.accountId || !job.hoster) return '';
  const accounts = config && config.hosters && config.hosters[job.hoster];
  if (!Array.isArray(accounts)) return '';
  const idx = accounts.findIndex(a => a && a.id === job.accountId);
  if (idx < 0) return '';
  return idx === 0 ? _getStatusLabelCache().primary : `Fallback #${idx}`;
}

function getStatusText(job) {
  const labels = _getStatusLabelCache();
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued') return labels.megaQueued;
  if (phase === 'starting') return `${labels.megaStarting} · 0%`;
  if (phase === 'downloading') {
    const pct = _getJobMegaPct(job);
    const bps = Number(job.megaSpeedBytesPerSec ?? job.megaSpeedBps) || 0;
    const speedKbs = Number(job.speedKbs) || 0;
    if (pct === 0 && bps <= 0 && speedKbs <= 0) return `${labels.megaStarting} · 0%`;
    return `${labels.megaLoading} · ${pct}%`;
  }
  if (phase === 'staged-ready') return labels.queued;

  const shortErr = job.error ? String(job.error).replace(/\s+/g, ' ').slice(0, 100) : '';
  const acc = getAccountLabel(job);
  const fallbackSuffix = acc && acc !== labels.primary ? ` · ${acc}` : '';
  switch (job.status) {
    case 'preview': return job.interrupted ? labels.interrupted : labels.ready;
    case 'queued': return labels.queued;
    case 'getting-server':
      return job.statusDetail && !_isMegaStatusDetail(job.statusDetail)
        ? `${localizeUiText(job.statusDetail)}${fallbackSuffix}`
        : `${labels.server}${fallbackSuffix}`;
    case 'uploading': {
      if (job.statusDetail && !_isMegaStatusDetail(job.statusDetail)) {
        return `${localizeUiText(job.statusDetail)}${fallbackSuffix}`;
      }
      const pct = Math.round(Math.min(1, Math.max(0, Number(job.progress) || 0)) * 100);
      return `${labels.uploading} · ${pct}%${fallbackSuffix}`;
    }
    case 'retrying': {
      const base = `Retry ${job.attempt}/${job.maxAttempts}${fallbackSuffix}`;
      return shortErr ? `${base}: ${localizeUiText(shortErr)}` : base;
    }
    case 'done': return labels.done;
    case 'aborted': return shortErr ? localizeUiText(shortErr) : labels.aborted;
    case 'error': {
      if (!shortErr) return labels.error;
      const localizedErr = localizeUiText(shortErr);
      return /^(?:Fehlgeschlagen|Failed|Status unklar|Status unclear)(?::|$)/.test(localizedErr)
        ? localizedErr
        : `${labels.error}: ${localizedErr}`;
    }
    case 'skipped': return shortErr ? `${labels.skipped}: ${localizeUiText(shortErr)}` : labels.skipped;
    default: return localizeUiText(job.status);
  }
}

function getStatusTooltip(job) {
  if (!job) return '';
  const labels = _getStatusLabelCache();
  const isEn = labels.lang === 'en';
  const base = getStatusText(job);
  const phase = _resolveJobMegaPhase(job);
  if (phase === 'queued') {
    const reason = job.megaWaitReason === 'disk-budget'
      ? (isEn ? 'Waiting for free temp cache space' : 'Wartet auf freien Zwischenspeicher')
      : (job.megaWaitReason === 'stage-slot'
        ? (isEn ? 'Waiting for a free temp stage slot' : 'Wartet auf freien Temp-Slot')
        : (isEn ? 'Waiting for a free MEGA download slot' : 'Wartet auf freien MEGA-Download-Slot'));
    return `${base} - ${reason}`;
  }
  if (phase === 'starting' || phase === 'downloading') {
    const parts = [base];
    const mode = typeof job.megaMode === 'string' && job.megaMode !== 'preparing' ? job.megaMode : '';
    const modeName = _formatMegaModeLabel(mode, isEn);
    if (modeName) parts.push(`${isEn ? 'Mode' : 'Modus'}: ${modeName}`);
    const directSlots = Math.max(0, Number(job.directSlots ?? job.megaDirectSlots) || 0);
    const proxySlots = Math.max(0, Number(job.proxySlots ?? job.megaProxySlots) || 0);
    const poolReady = Math.max(0, Number(job.proxyPoolReady ?? job.megaPoolHealthy ?? job.activeProxies) || 0);
    const slotParts = [];
    if (directSlots > 0) {
      slotParts.push(isEn
        ? `${_formatUiInteger(directSlots)} direct ${directSlots === 1 ? 'connection' : 'connections'}`
        : `${_formatUiInteger(directSlots)} ${directSlots === 1 ? 'Direkt-Verbindung' : 'Direkt-Verbindungen'}`);
    }
    if (proxySlots > 0) {
      slotParts.push(isEn
        ? `${_formatUiInteger(proxySlots)} active proxy ${proxySlots === 1 ? 'slot' : 'slots'}`
        : `${_formatUiInteger(proxySlots)} ${proxySlots === 1 ? 'aktiver Proxy-Slot' : 'aktive Proxy-Slots'}`);
    }
    if (poolReady > 0 && mode !== 'direct' && mode !== 'direct-only' && mode !== 'real-debrid') {
      const poolText = isEn
        ? `${_formatUiInteger(poolReady)} verified proxies in pool`
        : `${_formatUiInteger(poolReady)} geprüfte Proxys im Pool`;
      if (slotParts.length > 0) slotParts[slotParts.length - 1] += ` (${poolText})`;
      else slotParts.push(poolText);
    }
    if (slotParts.length > 0) parts.push(slotParts.join(', '));
    const speedLabel = _formatMegaSpeedLabel(job.megaSpeedBytesPerSec ?? job.megaSpeedBps ?? ((Number(job.speedKbs) || 0) * 1000));
    if (speedLabel) parts.push(speedLabel);
    if (job.megaStageLeader === false) {
      parts.push(isEn ? 'Shared MEGA pre-stage download' : 'Gemeinsamer MEGA-Vorab-Download');
    }
    if (job.proxyAuthWarning === true) {
      parts.push(isEn ? 'Check proxy auth/whitelist (HTTP 407/403)' : 'Proxy-Auth/Whitelist prüfen (HTTP 407/403)');
    }
    return parts.join(' - ');
  }
  if (phase === 'staged-ready') {
    const hosterLabel = getHosterLabel(job.hoster);
    const parts = [
      isEn
        ? `File pre-staged locally - waiting for free upload slot (${hosterLabel})`
        : `Datei lokal vorgeladen - wartet auf freien Upload-Slot (${hosterLabel})`
    ];
    if (job.bytesTotal > 0) parts.push(formatSize(job.bytesTotal));
    return parts.join(' - ');
  }
  const acc = getAccountLabel(job);
  if (job.status === 'error' && job.error) {
    return acc ? `${job.error} - Account: ${acc}` : String(job.error);
  }
  return acc ? `${base} - Account: ${acc}` : base;
}

const _megaStageStripCache = {
  hidden: true,
  state: '',
  title: '',
  counts: '',
  mode: '',
  warnHidden: true,
  warn: '',
  disk: '',
  speed: '',
  tooltip: ''
};

function _deriveFallbackMegaStageStats() {
  const files = new Map();
  for (let i = 0; i < queueJobs.length; i++) {
    const j = queueJobs[i];
    if (!j || (j.sourceType !== 'mega' && !String(j.file || '').startsWith('mega://'))) continue;
    if (j.status === 'done' || j.status === 'error' || j.status === 'aborted' || j.status === 'skipped') continue;
    const key = j.file || j.id;
    let entry = files.get(key);
    if (!entry) {
      entry = { phase: 'preview', speedBps: 0, mode: '', directSlots: 0, proxySlots: 0, poolReady: 0, authWarn: false };
      files.set(key, entry);
    }
    const phase = _resolveJobMegaPhase(j);
    if (phase === 'downloading' || phase === 'starting') {
      entry.phase = 'downloading';
      const bps = Number(j.megaSpeedBytesPerSec ?? j.megaSpeedBps) || ((Number(j.speedKbs) || 0) * 1000);
      if (bps > entry.speedBps) entry.speedBps = bps;
      if (j.megaMode && j.megaMode !== 'preparing') entry.mode = j.megaMode;
      entry.directSlots = Math.max(entry.directSlots, Number(j.directSlots ?? j.megaDirectSlots) || 0);
      entry.proxySlots = Math.max(entry.proxySlots, Number(j.proxySlots ?? j.megaProxySlots) || 0);
      entry.poolReady = Math.max(entry.poolReady, Number(j.proxyPoolReady ?? j.megaPoolHealthy ?? j.activeProxies) || 0);
      if (j.proxyAuthWarning === true) entry.authWarn = true;
    } else if (phase === 'staged-ready' && entry.phase !== 'downloading') {
      entry.phase = 'staged-ready';
    } else if (phase === 'queued' && entry.phase === 'preview') {
      entry.phase = 'queued';
    } else if (!phase && (j.status === 'uploading' || j.status === 'getting-server')) {
      entry.phase = 'hoster-active';
    }
  }
  if (files.size === 0) return null;
  let activeDownloads = 0;
  let readyFiles = 0;
  let waitingFiles = 0;
  let previewFiles = 0;
  let speedBytesPerSec = 0;
  let activeDirectSlots = 0;
  let activeProxySlots = 0;
  let proxyPoolReady = 0;
  let mode = '';
  let proxyAuthWarning = false;
  for (const entry of files.values()) {
    if (entry.phase === 'downloading') {
      activeDownloads++;
      speedBytesPerSec += entry.speedBps;
      activeDirectSlots += entry.directSlots;
      activeProxySlots += entry.proxySlots;
      proxyPoolReady = Math.max(proxyPoolReady, entry.poolReady);
      if (!mode && entry.mode) mode = entry.mode;
      if (entry.authWarn) proxyAuthWarning = true;
    } else if (entry.phase === 'staged-ready') {
      readyFiles++;
    } else if (entry.phase === 'queued') {
      waitingFiles++;
    } else if (entry.phase === 'preview') {
      previewFiles++;
    }
  }
  if (activeDownloads === 0 && readyFiles === 0 && waitingFiles === 0 && previewFiles === 0) return null;
  return {
    activeDownloads,
    readyFiles,
    waitingFiles,
    previewFiles,
    totalFiles: activeDownloads + readyFiles + waitingFiles + previewFiles,
    speedBytesPerSec,
    reservedDiskBytes: 0,
    maxDiskBytes: 0,
    mode,
    activeDirectSlots,
    activeProxySlots,
    proxyPoolReady,
    proxyAuthWarning
  };
}

let _megaTempLimitShown = false;
let _megaTempLimitSince = 0;
let _megaTempLimitClearSince = 0;

function updateMegaDownloadCapacity(stage) {
  const capacity = document.getElementById('megaTwinCapacity');
  if (!capacity) return;
  const show = Boolean(stage && stage.maxActiveDownloads > 0 && (stage.waitingFiles > 0 || stage.activeDownloads > 0));
  if (capacity.hidden === show) capacity.hidden = !show;
  if (!show) {
    _megaTempLimitShown = false;
    _megaTempLimitSince = 0;
    _megaTempLimitClearSince = 0;
    return;
  }
  const isEn = uiLocalizer.getLanguage() === 'en';
  const active = `${stage.activeDownloads}/${stage.maxActiveDownloads} ${isEn ? 'active' : 'aktiv'}`;
  const filesFull = stage.maxConcurrentFiles > 0 && stage.activeFiles >= stage.maxConcurrentFiles;
  const diskFull = stage.maxDiskBytes > 0 && stage.reservedDiskBytes >= stage.maxDiskBytes;
  const rawFull = (filesFull || diskFull) && stage.waitingFiles > 0 && stage.activeDownloads < stage.maxActiveDownloads;
  const now = Date.now();
  if (stage.waitingFiles === 0) {
    _megaTempLimitShown = false;
    _megaTempLimitSince = 0;
    _megaTempLimitClearSince = 0;
  } else if (rawFull) {
    _megaTempLimitClearSince = 0;
    if (!_megaTempLimitShown) {
      if (!_megaTempLimitSince) _megaTempLimitSince = now;
      if (now - _megaTempLimitSince >= 1500) _megaTempLimitShown = true;
    }
  } else {
    _megaTempLimitSince = 0;
    if (_megaTempLimitShown) {
      if (!_megaTempLimitClearSince) _megaTempLimitClearSince = now;
      if (now - _megaTempLimitClearSince >= 800) _megaTempLimitShown = false;
    }
  }
  const text = `· ${active}${_megaTempLimitShown ? (isEn ? ' · Temp files full' : ' · Temp-Limit') : ''}`;
  if (capacity.textContent !== text) capacity.textContent = text;
  const files = `${stage.activeFiles}/${stage.maxConcurrentFiles} ${isEn ? 'temporary files' : 'Temp-Dateien'}`;
  const disk = `${_formatMegaGbValue(stage.reservedDiskBytes)}/${_formatMegaGbValue(stage.maxDiskBytes)} GB`;
  const title = `${active} - ${files} - ${disk}`;
  if (capacity.title !== title) capacity.title = title;
}

function updateMegaStageStrip() {
  if (_megaTwinSplitActive) updateMegaDownloadCapacity(lastUploadStats.megaStage);
  const strip = document.getElementById('megaStageStrip');
  if (!strip) return;
  const expandBtn = document.getElementById('megaStageExpandBtn');
  if (_megaTwinSplitActive || !_megaTwinHasLeftFiles) {
    if (!_megaStageStripCache.hidden || !strip.hidden) {
      strip.hidden = true;
      _megaStageStripCache.hidden = true;
    }
    if (expandBtn && !expandBtn.hidden) expandBtn.hidden = true;
    return;
  }
  const raw = lastUploadStats && lastUploadStats.megaStage && typeof lastUploadStats.megaStage === 'object'
    ? lastUploadStats.megaStage
    : null;
  const rawActive = raw ? Math.max(0, Number(raw.activeDownloads ?? raw.downloadingFiles) || 0) : 0;
  const rawReady = raw ? Math.max(0, Number(raw.readyFiles ?? raw.stagedReady) || 0) : 0;
  const rawWaiting = raw ? Math.max(0, Number(raw.waitingFiles ?? raw.queuedFiles) || 0) : 0;
  const useBackend = Boolean(raw && (rawActive > 0 || rawReady > 0 || rawWaiting > 0));
  const fallback = useBackend ? null : _deriveFallbackMegaStageStats();
  if (!useBackend && !fallback) {
    if (!_megaStageStripCache.hidden) {
      strip.hidden = true;
      _megaStageStripCache.hidden = true;
    }
    if (expandBtn && !expandBtn.hidden) expandBtn.hidden = true;
    return;
  }

  const isEn = uiLocalizer.getLanguage() === 'en';
  const activeDownloads = useBackend ? rawActive : fallback.activeDownloads;
  const readyFiles = useBackend ? rawReady : fallback.readyFiles;
  const waitingFiles = useBackend ? rawWaiting : fallback.waitingFiles;
  const previewFiles = useBackend ? 0 : fallback.previewFiles;
  const speedBps = useBackend
    ? Math.max(0, Number(raw.speedBytesPerSec ?? raw.combinedDownloadSpeedBps) || 0)
    : fallback.speedBytesPerSec;
  const reservedDiskBytes = useBackend ? Math.max(0, Number(raw.reservedDiskBytes ?? raw.usedDiskBytes) || 0) : 0;
  const maxDiskBytes = useBackend ? Math.max(0, Number(raw.maxDiskBytes) || 0) : 0;
  const mode = useBackend ? String(raw.mode || raw.dominantMode || '') : fallback.mode;
  const activeDirectSlots = useBackend ? Math.max(0, Number(raw.activeDirectSlots ?? raw.directSlots) || 0) : fallback.activeDirectSlots;
  const activeProxySlots = useBackend ? Math.max(0, Number(raw.activeProxySlots ?? raw.proxySlots) || 0) : fallback.activeProxySlots;
  const proxyPoolReady = useBackend ? Math.max(0, Number(raw.proxyPoolReady ?? raw.poolHealthy ?? raw.activeProxies) || 0) : fallback.proxyPoolReady;
  const proxyAuthWarning = useBackend ? raw.proxyAuthWarning === true : fallback.proxyAuthWarning;

  const titleText = isEn ? 'MEGA pre-stage' : 'MEGA-Vorab';
  let countsText = '';
  if (activeDownloads > 0 || readyFiles > 0 || waitingFiles > 0) {
    countsText = isEn
      ? `${_formatUiInteger(activeDownloads)} active · ${_formatUiInteger(readyFiles)} ready · ${_formatUiInteger(waitingFiles)} waiting`
      : `${_formatUiInteger(activeDownloads)} aktiv · ${_formatUiInteger(readyFiles)} bereit · ${_formatUiInteger(waitingFiles)} wartend`;
  } else {
    countsText = isEn
      ? `${_formatUiInteger(previewFiles)} ${previewFiles === 1 ? 'file' : 'files'} · ready for pre-stage`
      : `${_formatUiInteger(previewFiles)} ${previewFiles === 1 ? 'Datei' : 'Dateien'} · bereit zum Vorab-Download`;
  }

  let modeText = '';
  if (activeDownloads > 0 && mode) {
    if (mode === 'hybrid') {
      modeText = activeProxySlots > 0
        ? `Hybrid (${_formatUiInteger(activeProxySlots)} ${isEn ? 'slots' : 'Slots'})`
        : (activeDirectSlots > 0
          ? `Hybrid (${isEn ? 'Direct' : 'Direkt'} · ${_formatUiInteger(activeDirectSlots)})`
          : 'Hybrid');
    } else if (mode === 'proxy-swarm' || mode === 'smart-proxy') {
      modeText = isEn
        ? `Proxy Swarm (${_formatUiInteger(activeProxySlots)} slots)`
        : `Proxy-Schwarm (${_formatUiInteger(activeProxySlots)} Slots)`;
    } else if (mode === 'direct' || mode === 'direct-only') {
      modeText = isEn
        ? `Direct (${_formatUiInteger(activeDirectSlots)} conn.)`
        : `Direkt (${_formatUiInteger(activeDirectSlots)} Verb.)`;
    } else if (mode === 'real-debrid') {
      modeText = 'Real-Debrid';
    }
  }

  const diskText = maxDiskBytes > 0
    ? `${_formatMegaGbValue(reservedDiskBytes)} / ${_formatMegaGbValue(maxDiskBytes)} GB`
    : '';
  const speedText = speedBps > 0 ? _formatMegaSpeedLabel(speedBps) : '';
  const warnText = proxyAuthWarning ? (isEn ? 'Check proxy auth' : 'Proxy-Auth prüfen') : '';
  const state = activeDownloads > 0 ? 'downloading' : (readyFiles > 0 ? 'ready' : 'queued');

  const tooltipParts = [];
  const modeName = _formatMegaModeLabel(mode, isEn);
  if (modeName) tooltipParts.push(`${isEn ? 'Mode' : 'Modus'}: ${modeName}`);
  const detailSlots = [];
  if (activeDirectSlots > 0) {
    detailSlots.push(isEn
      ? `${_formatUiInteger(activeDirectSlots)} direct connections`
      : `${_formatUiInteger(activeDirectSlots)} Direkt-Verbindungen`);
  }
  if (activeProxySlots > 0) {
    detailSlots.push(isEn
      ? `${_formatUiInteger(activeProxySlots)} active proxy slots`
      : `${_formatUiInteger(activeProxySlots)} aktive Proxy-Slots`);
  }
  if (proxyPoolReady > 0 && mode !== 'direct' && mode !== 'direct-only' && mode !== 'real-debrid') {
    const poolStr = isEn
      ? `${_formatUiInteger(proxyPoolReady)} verified proxies in pool`
      : `${_formatUiInteger(proxyPoolReady)} geprüfte Proxys im Pool`;
    if (detailSlots.length > 0) detailSlots[detailSlots.length - 1] += ` (${poolStr})`;
    else detailSlots.push(poolStr);
  }
  if (detailSlots.length > 0) tooltipParts.push(detailSlots.join(', '));
  if (maxDiskBytes > 0) {
    tooltipParts.push(`${isEn ? 'Temp cache' : 'Zwischenspeicher'}: ${_formatMegaGbValue(reservedDiskBytes)} GB / ${_formatMegaGbValue(maxDiskBytes)} GB`);
  }
  const tooltipText = tooltipParts.length > 0 ? tooltipParts.join(' - ') : `${titleText} - ${countsText}`;

  if (_megaStageStripCache.hidden) {
    strip.hidden = false;
    _megaStageStripCache.hidden = false;
  }
  if (_megaStageStripCache.state !== state) {
    strip.dataset.state = state;
    _megaStageStripCache.state = state;
  }
  if (_megaStageStripCache.tooltip !== tooltipText) {
    strip.title = tooltipText;
    _megaStageStripCache.tooltip = tooltipText;
  }
  const titleEl = document.getElementById('megaStageTitleText');
  if (titleEl && _megaStageStripCache.title !== titleText) {
    titleEl.textContent = titleText;
    _megaStageStripCache.title = titleText;
  }
  const countsEl = document.getElementById('megaStageCounts');
  if (countsEl && _megaStageStripCache.counts !== countsText) {
    countsEl.textContent = countsText;
    _megaStageStripCache.counts = countsText;
  }
  const modeEl = document.getElementById('megaStageMode');
  if (modeEl && _megaStageStripCache.mode !== modeText) {
    modeEl.textContent = modeText;
    modeEl.hidden = !modeText;
    _megaStageStripCache.mode = modeText;
  }
  const warnEl = document.getElementById('megaStageWarn');
  if (warnEl) {
    const warnHidden = !warnText;
    if (_megaStageStripCache.warnHidden !== warnHidden) {
      warnEl.hidden = warnHidden;
      _megaStageStripCache.warnHidden = warnHidden;
    }
    if (_megaStageStripCache.warn !== warnText) {
      warnEl.textContent = warnText;
      _megaStageStripCache.warn = warnText;
    }
  }
  const diskEl = document.getElementById('megaStageDisk');
  if (diskEl && _megaStageStripCache.disk !== diskText) {
    diskEl.textContent = diskText;
    diskEl.hidden = !diskText;
    _megaStageStripCache.disk = diskText;
  }
  const speedEl = document.getElementById('megaStageSpeed');
  if (speedEl && _megaStageStripCache.speed !== speedText) {
    speedEl.textContent = speedText;
    _megaStageStripCache.speed = speedText;
  }
  if (expandBtn) {
    if (expandBtn.hidden) expandBtn.hidden = false;
    const expandTitle = isEn ? 'Show MEGA downloads' : 'MEGA-Downloads anzeigen';
    const expandLabel = isEn ? 'Show' : 'Anzeigen';
    if (expandBtn.title !== expandTitle) {
      expandBtn.title = expandTitle;
      expandBtn.setAttribute('aria-label', expandTitle);
    }
    const expandTextEl = document.getElementById('megaStageExpandBtnText');
    if (expandTextEl && expandTextEl.textContent !== expandLabel) expandTextEl.textContent = expandLabel;
  }
}

// --- Queue interactions ---
function handleRowClick(e, row) {
  const jobId = row.dataset.jobId;
  if (selectedRecentIds.size > 0) { selectedRecentIds.clear(); applyRecentSelectionClasses(); }

  if (e.ctrlKey || e.metaKey) {
    if (selectedJobIds.has(jobId)) selectedJobIds.delete(jobId);
    else selectedJobIds.add(jobId);
    selectionAnchorJobId = jobId;
  } else if (e.shiftKey && (selectionAnchorJobId || selectedJobIds.size > 0)) {
    // Use sorted jobs cache for correct shift-click with virtual scrolling
    const sortedIds = _sortedJobsCache.map(j => j.id);
    const fallbackAnchor = selectedJobIds.values().next().value || null;
    const anchorId = sortedIds.includes(selectionAnchorJobId) ? selectionAnchorJobId : fallbackAnchor;
    const lastIdx = sortedIds.indexOf(anchorId);
    const curIdx = sortedIds.indexOf(jobId);
    if (lastIdx >= 0 && curIdx >= 0) {
      const from = Math.min(lastIdx, curIdx);
      const to = Math.max(lastIdx, curIdx);
      for (let i = from; i <= to; i++) selectedJobIds.add(sortedIds[i]);
    }
  } else {
    selectedJobIds.clear();
    selectedJobIds.add(jobId);
    selectionAnchorJobId = jobId;
    // Single click on done job -> copy link
    const job = _jobIndexById.get(jobId);
    if (job && job.status === 'done' && job.result) {
      const link = job.result.download_url || job.result.embed_url || '';
      if (link) {
        void _copyTextWithToast(link, 'Link kopiert');
      }
    }
  }
  applyQueueSelectionClasses();
  updateQueueActionButtons();
}

// --- Context menu ---
let alwaysOnTopState = false;

let _hosterCountsCache = { sig: '', jobsRef: null, result: new Map() };
let contextMenuReturnFocus = null;
let contextMenuTargetJobId = null;
function _getHosterCounts() {
  const sig = `${queueJobs.length}|${_queueStructureRev}`;
  if (_hosterCountsCache.sig === sig && _hosterCountsCache.jobsRef === queueJobs) return _hosterCountsCache.result;
  const m = new Map();
  for (let i = 0; i < queueJobs.length; i++) {
    const h = queueJobs[i].hoster;
    m.set(h, (m.get(h) || 0) + 1);
  }
  _hosterCountsCache = { sig, jobsRef: queueJobs, result: m };
  return m;
}

function handleRowContextMenu(e, row) {
  e.preventDefault();
  const jobId = row.dataset.jobId;
  contextMenuTargetJobId = jobId;
  if (!selectedJobIds.has(jobId)) {
    selectedJobIds.clear();
    selectedJobIds.add(jobId);
    selectionAnchorJobId = jobId;
    applyQueueSelectionClasses();
    updateQueueActionButtons();
  }
  showContextMenu(e.clientX, e.clientY);
}

function showContextMenu(x, y) {
  const menu = document.getElementById('contextMenu');
  const targetJob = _jobIndexById.get(contextMenuTargetJobId);
  const copyFailureItem = menu.querySelector('[data-action="copy-failure-details"]');
  if (copyFailureItem) copyFailureItem.style.display = targetJob?.status === 'error' && (targetJob.error || targetJob.failureDetails) ? '' : 'none';
  // Update "Always on top" text
  const aotItem = menu.querySelector('[data-action="always-on-top"]');
  if (aotItem) aotItem.textContent = alwaysOnTopState ? 'Immer im Vordergrund ✓' : 'Immer im Vordergrund';
  // Update labels with selection count
  const n = selectedJobIds.size;
  const nFormatted = _formatUiInteger(n);
  const delItem = menu.querySelector('[data-action="delete-selected"]');
  if (delItem) delItem.textContent = n > 1 ? `Entfernen (${nFormatted})` : 'Entfernen';
  const copyItem = menu.querySelector('[data-action="copy-links"]');
  if (copyItem) copyItem.textContent = n > 1 ? `Links kopieren (${nFormatted})` : 'Link kopieren';
  menu.querySelectorAll('[data-action="retry-selected"]').forEach(el => {
    el.textContent = n > 1 ? `Erneut versuchen (${nFormatted})` : 'Erneut versuchen';
  });
  const startItem = menu.querySelector('[data-action="start-selected"]');
  if (startItem) startItem.textContent = n > 1 ? `Ausgewählte starten (${nFormatted})` : 'Ausgewählte starten';

  const deleteHosterSubmenu = menu.querySelector('.ctx-hoster-delete-submenu');
  const deleteHosterContainer = menu.querySelector('.ctx-hoster-delete-items');
  const hosterCounts = _getHosterCounts();
  const locale = getUiLocale();
  if (deleteHosterContainer._counts !== hosterCounts || deleteHosterContainer._locale !== locale) {
    const fragment = document.createDocumentFragment();
    hosterCounts.forEach((count, hoster) => {
      const item = document.createElement('div');
      item.className = 'ctx-item ctx-item-danger';
      item.dataset.action = `delete-hoster:${hoster}`;
      item.setAttribute('role', 'menuitem');
      item.tabIndex = -1;
      item.textContent = `${getHosterLabel(hoster)} (${_formatUiInteger(count)})`;
      fragment.appendChild(item);
    });
    deleteHosterContainer.replaceChildren(fragment);
    deleteHosterContainer._counts = hosterCounts;
    deleteHosterContainer._locale = locale;
    deleteHosterSubmenu.style.display = hosterCounts.size ? '' : 'none';
  }

  const maxHeight = Math.max(120, window.innerHeight - 16);
  menu.style.display = 'block';
  menu.style.maxHeight = `${maxHeight}px`;
  menu.style.overflowY = 'visible';
  if (menu.scrollHeight > maxHeight) {
    menu.style.overflowY = 'auto';
  }
  const menuX = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8));
  const menuY = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8));
  menu.style.left = menuX + 'px';
  menu.style.top = menuY + 'px';
  contextMenuReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  getVisibleContextMenuItems(menu)[0]?.focus();


}

function positionContextSubmenu(sub) {
  if (!sub || !sub.parentElement) return;
  const parentRect = sub.parentElement.getBoundingClientRect();
  if (parentRect.width === 0 && parentRect.height === 0) return;
  const margin = 8;
  const maxSubHeight = Math.max(80, window.innerHeight - margin * 2);
  const prevDisplay = sub.style.display;
  const prevVisibility = sub.style.visibility;
  sub.style.maxHeight = `${maxSubHeight}px`;
  sub.style.visibility = 'hidden';
  sub.style.display = 'block';
  sub.style.left = '0px';
  sub.style.top = '0px';
  sub.style.right = 'auto';
  sub.style.bottom = 'auto';
  const subWidth = sub.offsetWidth;
  const subHeight = Math.min(sub.offsetHeight, maxSubHeight);
  const preferRight = parentRect.right - 2;
  const fitsRight = preferRight + subWidth <= window.innerWidth - margin;
  const preferLeft = parentRect.left - subWidth + 2;
  const fitsLeft = preferLeft >= margin;
  const flipLeft = !fitsRight && (fitsLeft || parentRect.left > window.innerWidth - parentRect.right);
  const rawLeft = flipLeft ? preferLeft : preferRight;
  const clampedLeft = Math.max(margin, Math.min(rawLeft, window.innerWidth - subWidth - margin));
  const preferTop = parentRect.top - 4;
  const flipsUp = preferTop + subHeight > window.innerHeight - margin;
  const rawTop = flipsUp ? (parentRect.bottom + 4 - subHeight) : preferTop;
  const clampedTop = Math.max(margin, Math.min(rawTop, window.innerHeight - subHeight - margin));
  sub.classList.toggle('flip-left', flipLeft);
  sub.style.left = `${Math.round(clampedLeft)}px`;
  sub.style.top = `${Math.round(clampedTop)}px`;
  sub.style.display = prevDisplay;
  sub.style.visibility = prevVisibility;
}

function getVisibleContextMenuItems(menu) {
  return [...menu.querySelectorAll('.ctx-item[data-action]')].filter(item => window.getComputedStyle(item).display !== 'none');
}

function showRecentContextMenu(row, x, y) {
  const id = parseInt(row.dataset.order, 10);
  if (!selectedRecentIds.has(id)) {
    selectedRecentIds.clear();
    selectedRecentIds.add(id);
    applyRecentSelectionClasses();
  }
  const menu = document.getElementById('recentContextMenu');
  const copyItem = menu.querySelector('[data-action="recent-copy-links"]');
  if (copyItem) copyItem.textContent = selectedRecentIds.size > 1 ? `Links kopieren (${_formatUiInteger(selectedRecentIds.size)})` : 'Link kopieren';
  const maxHeight = Math.max(100, window.innerHeight - 16);
  menu.style.display = 'block';
  menu.style.maxHeight = `${maxHeight}px`;
  menu.style.overflowY = 'visible';
  if (menu.scrollHeight > maxHeight) {
    menu.style.overflowY = 'auto';
  }
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px';
  contextMenuReturnFocus = row;
  getVisibleContextMenuItems(menu)[0]?.focus();
}

function hideContextMenu() {
  contextMenuTargetJobId = null;
  document.getElementById('contextMenu').style.display = 'none';
  document.getElementById('recentContextMenu').style.display = 'none';
  const returnFocus = contextMenuReturnFocus;
  contextMenuReturnFocus = null;
  if (returnFocus?.isConnected) returnFocus.focus();
}

async function deleteSelectedRecentFiles() {
  const idsToDelete = new Set(selectedRecentIds);
  if (idsToDelete.size === 0) return;
  const count = idsToDelete.size;
  if (!await showAppConfirm({ title: 'Ausgewählte Einträge entfernen?', message: count === 1 ? 'Ein ausgewählter Eintrag wird aus diesem Panel entfernt.' : `${_formatUiInteger(count)} ausgewählte Einträge werden aus diesem Panel entfernt.`, confirmText: 'Entfernen', danger: true, defaultAction: 'confirm' })) return;
  let removedDone = 0, removedErr = 0;
  sessionFilesData = sessionFilesData.filter(r => {
    if (!idsToDelete.has(r.order)) return true;
    if (r.isError) removedErr++; else removedDone++;
    _sessionFileKeys.delete(`${r.link}\u0001${r.filename}\u0001${r.host}`);
    return false;
  });
  _sessionDoneCount = Math.max(0, _sessionDoneCount - removedDone);
  _sessionErrorCount = Math.max(0, _sessionErrorCount - removedErr);
  _recentDataVersion++;
  idsToDelete.forEach(id => selectedRecentIds.delete(id));
  renderRecentUploadsPanel();
}

async function clearAllRecentFiles() {
  if (sessionFilesData.length === 0) return;
  if (!await showAppConfirm({ title: 'Alle Links entfernen?', message: `Wirklich alle ${_formatUiInteger(sessionFilesData.length)} Links aus diesem Panel entfernen?`, confirmText: 'Alle entfernen', danger: true, defaultAction: 'confirm' })) return;
  sessionFilesData = [];
  _sessionFileKeys.clear();
  _sessionDoneCount = 0;
  _sessionErrorCount = 0;
  _recentDataVersion++;
  selectedRecentIds.clear();
  renderRecentUploadsPanel();
}

function _formatCanonicalLogTimestamp(dateTs) {
  const num = Number(dateTs);
  const d = Number.isFinite(num) && num > 0 ? new Date(num) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function exportAllRecentFiles() {
  if (sessionFilesData.length === 0) {
    await showAppAlert('Keine Einträge zum Exportieren.');
    return;
  }
  const rows = sortRecentFiles(sessionFilesData);
  const header = '# timestamp|hoster|link||filename|';
  const sanitize = (v) => String(v === undefined || v === null ? '' : v).replace(/[\r\n|]+/g, ' ').trim();
  const lines = rows.map(r => {
    const ts = _formatCanonicalLogTimestamp(r.dateTs);
    const host = sanitize(r.host || r.hoster || '');
    const link = r.isError ? '' : sanitize(r.link || '');
    const name = sanitize(r.filename || '');
    return `${ts}|${host}|${link}||${name}|`;
  });
  const content = [header, ...lines].join('\n') + '\n';
  const defaultName = `uploads-${new Date().toISOString().slice(0, 10)}.log`;
  try {
    const result = await window.api.saveTextFile(defaultName, content, [
      { name: 'Log-Datei', extensions: ['log', 'txt', 'csv'] }
    ]);
    if (result && result.ok) showCopyToast(`${_formatUiInteger(rows.length)} Einträge exportiert`);
  } catch (err) {
    await showAppAlert('Export fehlgeschlagen: ' + (err.message || err), 'Export fehlgeschlagen');
  }
}

function copySelectedRecentLinks() {
  const rows = sessionFilesData
    .filter(r => selectedRecentIds.has(r.order) && !r.isError && r.link)
    .map(r => ({ fileName: r.filename || '', hoster: r.host || '', url: r.link }));
  if (rows.length) {
    const formatEl = document.getElementById('linkExportFormat');
    const fmt = (formatEl && formatEl.value) || 'plain';
    const text = fmt !== 'plain' && window.Stats ? window.Stats.formatLinks(rows, fmt) : rows.map(r => r.url).join('\n');
    const label = fmt !== 'plain'
      ? `${_formatUiInteger(rows.length)} Link${rows.length === 1 ? '' : 's'} als ${fmt.toUpperCase()} kopiert`
      : (rows.length === 1 ? '1 Link kopiert' : `${_formatUiInteger(rows.length)} Links kopiert`);
    void _copyTextWithToast(text, label);
  }
}

async function doBackupExport(options = {}) {
  try {
    const fromMenu = options && options.fromMenu === true;
    const protectInput = document.getElementById('protectLocalBackupInput');
    let password;
    if (protectInput?.checked) {
      const passwordInput = document.getElementById('localBackupPasswordInput');
      const confirmInput = document.getElementById('localBackupPasswordConfirmInput');
      password = passwordInput?.value || '';
      if (password.trim().length < 8) {
        if (fromMenu) openOnlineBackupView(false);
        await showAppAlert('Das Backup-Passwort muss mindestens 8 Zeichen lang sein.', 'Passwort prüfen');
        passwordInput?.focus();
        return;
      }
      if (!secretsMatch(password, confirmInput?.value || '')) {
        if (fromMenu) openOnlineBackupView(false);
        await showAppAlert('Die beiden Backup-Passwörter stimmen nicht überein.', 'Passwort prüfen');
        confirmInput?.focus();
        return;
      }
    }
    await flushPendingSettingsSaves();
    const result = await window.api.exportBackup(password === undefined ? {} : { password });
    if (result && result.ok) {
      const passwordInput = document.getElementById('localBackupPasswordInput');
      const confirmInput = document.getElementById('localBackupPasswordConfirmInput');
      if (passwordInput) passwordInput.value = '';
      if (confirmInput) confirmInput.value = '';
      if (protectInput?.checked) {
        protectInput.checked = false;
        const fields = document.getElementById('localBackupPasswordFields');
        if (fields) {
          fields.classList.remove('is-open');
          fields.setAttribute('aria-hidden', 'true');
          fields.inert = true;
        }
      }
      showCopyToast('Backup exportiert');
    }
  } catch (err) {
    await showAppAlert('Export fehlgeschlagen: ' + (err.message || err), 'Export fehlgeschlagen');
  }
}

function secretsMatch(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index++) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function applyImportedConfig(importedConfig, message) {
  _lastPersistedQueueSignature = undefined;
  const pendingQueue = buildPersistedQueueState();
  config = {
    ...importedConfig,
    globalSettings: {
      ...(importedConfig.globalSettings || {}),
      pendingQueue
    }
  };
  hosterSettings = config.hosterSettings || {};
  accountStatusGenerations.clear();
  accountStatuses = {};
  ensureAccountStatusEntries();
  syncSelectedUploadHosters();
  autoHealthCheckEnabled = config.globalSettings?.autoHealthCheckEnabled !== false;
  try { localStorage.setItem(AUTO_CHECK_PREF_KEY, autoHealthCheckEnabled ? '1' : '0'); } catch {}
  alwaysOnTopState = !!(config.globalSettings && config.globalSettings.alwaysOnTop);
  const importedLanguage = setUiLanguage(config.globalSettings?.language);
  const importedUrl = new URL(window.location.href);
  importedUrl.searchParams.set('language', importedLanguage);
  window.history.replaceState(null, '', importedUrl.href);
  renderSettings();
  renderAccounts();
  renderHosterSummary();
  renderHosterModal();
  loadHistory();
  showCopyToast(message);
}

async function persistImportedQueueState() {
  let persistenceError = null;
  try {
    await persistQueueStateNow({ force: true });
  } catch (error) {
    persistenceError = error;
  }
  try {
    await flushConfigWrites();
  } catch (error) {
    if (!persistenceError) persistenceError = error;
  }
  return persistenceError;
}

function showImportQueuePersistenceError(error) {
  showCopyToast(`Import übernommen. Warteschlange konnte nicht vollständig gespeichert werden: ${error.message || error}`, 8000, 'warning');
}

function beginOnlineBackupStatusContext() {
  return ++onlineBackupStatusContextGeneration;
}

function beginManagedOnlineBackupMutation() {
  managedOnlineBackupActiveMutations++;
  managedOnlineBackupMutationGeneration++;
  managedOnlineBackupNavigationLoadGeneration++;
  return Object.freeze({
    mutationGeneration: managedOnlineBackupMutationGeneration,
    statusContext: beginOnlineBackupStatusContext()
  });
}

function endManagedOnlineBackupMutation() {
  managedOnlineBackupActiveMutations = Math.max(0, managedOnlineBackupActiveMutations - 1);
}

function setOnlineBackupStatus(message, state = '', statusContext = null) {
  const context = statusContext === null ? beginOnlineBackupStatusContext() : statusContext;
  if (context !== onlineBackupStatusContextGeneration) return false;
  const status = document.getElementById('onlineBackupStatus');
  const text = String(message || '').replace(/MHU2-[A-Za-z0-9_-]{70}/gu, localizeUiText('Geschützter Schlüssel'));
  if (state === 'success' || state === 'error' || state === 'warning') {
    if (status) {
      status.textContent = '';
      status.dataset.state = '';
    }
    showCopyToast(text, 5000, state);
    return true;
  }
  if (!status) return false;
  status.textContent = text;
  status.dataset.state = state;
  return true;
}

function syncOnlineBackupRestoreButton(busy = false) {
  const restoreButton = document.getElementById('restoreOnlineBackupBtn');
  if (!restoreButton) return;
  restoreButton.dataset.busy = busy ? 'true' : 'false';
  restoreButton.disabled = busy || !/^MHU2-[A-Za-z0-9_-]{70}$/.test(document.getElementById('onlineBackupKeyInput')?.value.trim() || '');
}

function isCanonicalManagedOnlineBackupId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value)) return false;
  try {
    const decoded = window.atob(`${value.replace(/-/g, '+').replace(/_/g, '/')}==`);
    if (decoded.length !== 16) return false;
    const encoded = window.btoa(decoded).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    return encoded === value;
  } catch {
    return false;
  }
}

function normalizeManagedOnlineBackups(entries) {
  const candidates = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const shape = Object.keys(entry).sort().join(',');
    if (shape !== 'createdAt,displayKey,id' && shape !== 'createdAt,displayKey,expiresAt,id' && shape !== 'createdAt,displayKey,expiresAt,id,sourceIp') continue;
    if (shape.includes('sourceIp') && (typeof entry.sourceIp !== 'string' || !/^[0-9a-fA-F:.]{2,45}$/.test(entry.sourceIp))) continue;
    if (!isCanonicalManagedOnlineBackupId(entry.id)) continue;
    if (typeof entry.displayKey !== 'string' || !/^MHU2-[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/.test(entry.displayKey)) continue;
    const createdAt = new Date(entry.createdAt);
    if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== entry.createdAt) continue;
    let expiresAt = null;
    if (shape.includes('expiresAt') && entry.expiresAt !== null) {
      const expiration = new Date(entry.expiresAt);
      if (typeof entry.expiresAt !== 'string' || Number.isNaN(expiration.getTime()) || expiration.toISOString() !== entry.expiresAt || entry.expiresAt <= entry.createdAt) continue;
      expiresAt = entry.expiresAt;
    }
    if (expiresAt !== null && new Date(expiresAt).getTime() <= Date.now()) continue;
    candidates.push({ id: entry.id, displayKey: entry.displayKey, createdAt: entry.createdAt, expiresAt, ...(entry.sourceIp ? { sourceIp: entry.sourceIp } : {}) });
  }
  const counts = new Map();
  for (const entry of candidates) counts.set(entry.id, (counts.get(entry.id) || 0) + 1);
  return candidates
    .filter(entry => counts.get(entry.id) === 1)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function managedOnlineBackupFocusTarget() {
  const active = document.activeElement;
  const id = active?.dataset?.managedOnlineBackupId;
  const action = active?.dataset?.managedOnlineBackupAction;
  if (!id || !action) return null;
  return { id, action, fallbackIndex: managedOnlineBackups.findIndex(entry => entry.id === id) };
}

function restoreManagedOnlineBackupFocus(target) {
  if (!target) return;
  let button = [...document.querySelectorAll('[data-managed-online-backup-action]')]
    .find(candidate => candidate.dataset.managedOnlineBackupId === target.id && candidate.dataset.managedOnlineBackupAction === target.action);
  if (!button && Number.isInteger(target.fallbackIndex)) {
    const rows = [...document.querySelectorAll('.online-backup-managed-row')];
    const row = rows[Math.min(Math.max(0, target.fallbackIndex), Math.max(0, rows.length - 1))];
    button = row?.querySelector(`[data-managed-online-backup-action="${target.action}"]`);
  }
  button ||= document.getElementById('createOnlineBackupBtn');
  if (button && !button.disabled) button.focus();
}

function replaceManagedOnlineBackups(entries, focusTarget = undefined) {
  const target = focusTarget === undefined ? managedOnlineBackupFocusTarget() : focusTarget;
  managedOnlineBackups = normalizeManagedOnlineBackups(entries);
  managedOnlineBackupsAuthoritative = true;
  renderManagedOnlineBackups(target);
}

function upsertManagedOnlineBackup(entry) {
  const normalized = normalizeManagedOnlineBackups([entry]);
  if (normalized.length !== 1) return false;
  replaceManagedOnlineBackups([
    ...managedOnlineBackups.filter(current => current.id !== normalized[0].id),
    normalized[0]
  ]);
  return true;
}

function removeManagedOnlineBackup(id, focusTarget = null) {
  if (!hasManagedOnlineBackup(id)) return false;
  replaceManagedOnlineBackups(managedOnlineBackups.filter(entry => entry.id !== id), focusTarget);
  return true;
}

function renderManagedOnlineBackups(focusTarget = undefined) {
  const list = document.getElementById('managedOnlineBackupList');
  if (!list) return;
  clearTimeout(managedOnlineBackupExpiryTimer);
  managedOnlineBackupExpiryTimer = null;
  const target = focusTarget === undefined ? managedOnlineBackupFocusTarget() : focusTarget;
  const content = document.createDocumentFragment();
  if (!managedOnlineBackupsAuthoritative) {
    list.replaceChildren(content);
    return;
  }
  if (managedOnlineBackups.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'online-backup-managed-empty';
    empty.textContent = localizeUiText('Noch keine Schlüssel auf diesem Gerät erstellt.');
    content.append(empty);
  } else {
    for (const entry of managedOnlineBackups) {
      const row = document.createElement('article');
      row.className = 'online-backup-managed-row';
      row.dataset.managedOnlineBackupId = entry.id;
      const key = document.createElement('span');
      key.className = 'online-backup-managed-key';
      key.id = `managedOnlineBackupKey-${entry.id}`;
      key.textContent = entry.displayKey;
      const created = document.createElement('span');
      created.className = 'online-backup-managed-created';
      const createdLabel = document.createElement('span');
      createdLabel.textContent = `${localizeUiText('Erstellt')}: ${formatDateTime(entry.createdAt).text}`;
      const sourceLabel = document.createElement('span');
      sourceLabel.textContent = entry.sourceIp ? `IP: ${entry.sourceIp}` : localizeUiText('IP unbekannt');
      const expirationLabel = document.createElement('span');
      expirationLabel.textContent = entry.expiresAt
        ? `${localizeUiText('Gültig bis')}: ${formatDateTime(entry.expiresAt).text}`
        : localizeUiText('Unbegrenzt gültig');
      created.append(createdLabel, sourceLabel, expirationLabel);
      const actions = document.createElement('div');
      actions.className = 'online-backup-managed-actions';
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'btn btn-secondary online-backup-copy-btn';
      copyButton.textContent = localizeUiText('Schlüssel kopieren');
      copyButton.dataset.managedOnlineBackupId = entry.id;
      copyButton.dataset.managedOnlineBackupAction = 'copy';
      copyButton.setAttribute('aria-describedby', key.id);
      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'btn btn-danger online-backup-delete-btn';
      deleteButton.textContent = localizeUiText('Online-Backup löschen');
      deleteButton.dataset.managedOnlineBackupId = entry.id;
      deleteButton.dataset.managedOnlineBackupAction = 'delete';
      deleteButton.setAttribute('aria-describedby', key.id);
      const pending = managedOnlineBackupOperationQueues.has(entry.id);
      copyButton.disabled = pending;
      deleteButton.disabled = pending;
      copyButton.addEventListener('click', () => copyManagedOnlineBackup(entry));
      deleteButton.addEventListener('click', () => deleteManagedOnlineBackup(entry));
      actions.append(copyButton, deleteButton);
      row.append(key, created, actions);
      content.append(row);
    }
  }
  list.replaceChildren(content);
  restoreManagedOnlineBackupFocus(target);
  const nextExpiry = managedOnlineBackups
    .map(entry => entry.expiresAt ? new Date(entry.expiresAt).getTime() : 0)
    .filter(timestamp => timestamp > Date.now())
    .sort((left, right) => left - right)[0];
  if (nextExpiry) {
    const delay = Math.min(2_147_000_000, Math.max(0, nextExpiry - Date.now() + 50));
    managedOnlineBackupExpiryTimer = setTimeout(() => {
      managedOnlineBackupExpiryTimer = null;
      loadManagedOnlineBackups();
    }, delay);
  }
}

function renderManagedOnlineBackupRefreshIssue() {
  const container = document.getElementById('managedOnlineBackupRefreshStatus');
  const message = document.getElementById('managedOnlineBackupRefreshMessage');
  const retry = document.getElementById('reloadManagedOnlineBackupsBtn');
  if (!container || !message || !retry) return;
  const issue = managedOnlineBackupRefreshIssue;
  container.hidden = !issue;
  container.dataset.state = issue?.state || '';
  message.textContent = issue ? localizeUiText(issue.message) : '';
  retry.textContent = localizeUiText('Erneut laden');
  retry.onclick = issue ? async () => {
    retry.disabled = true;
    await loadManagedOnlineBackups();
    if (!retry.isConnected) return;
    retry.disabled = false;
    if (!container.hidden) retry.focus();
    else restoreManagedOnlineBackupFocus({ id: managedOnlineBackups[0]?.id, action: 'copy', fallbackIndex: 0 });
  } : null;
}

function setManagedOnlineBackupRefreshIssue(message = '', state = 'warning') {
  const sanitized = String(message || '').replace(/MHU2-[A-Za-z0-9_-]{70}/gu, localizeUiText('Geschützter Schlüssel'));
  managedOnlineBackupRefreshIssue = sanitized ? { message: sanitized, state } : null;
  renderManagedOnlineBackupRefreshIssue();
}

async function loadManagedOnlineBackups({ mutationGeneration = null } = {}) {
  const authoritative = mutationGeneration !== null;
  const capturedMutationGeneration = managedOnlineBackupMutationGeneration;
  const startedDuringMutation = managedOnlineBackupActiveMutations > 0;
  const generation = authoritative
    ? ++managedOnlineBackupAuthoritativeLoadGeneration
    : ++managedOnlineBackupNavigationLoadGeneration;
  try {
    const result = await window.api.listManagedOnlineBackups();
    const stale = authoritative
      ? generation !== managedOnlineBackupAuthoritativeLoadGeneration || mutationGeneration !== managedOnlineBackupMutationGeneration
      : generation !== managedOnlineBackupNavigationLoadGeneration || capturedMutationGeneration !== managedOnlineBackupMutationGeneration || startedDuringMutation;
    if (stale) return false;
    if (!result?.ok || !Array.isArray(result.entries)) {
      setManagedOnlineBackupRefreshIssue(result?.error || 'Online-Sicherungen konnten nicht geladen werden', 'error');
      return false;
    }
    replaceManagedOnlineBackups(result.entries);
    if (result.warning) setManagedOnlineBackupRefreshIssue(result.warning, 'warning');
    else setManagedOnlineBackupRefreshIssue();
    return true;
  } catch {
    const current = authoritative
      ? generation === managedOnlineBackupAuthoritativeLoadGeneration && mutationGeneration === managedOnlineBackupMutationGeneration
      : generation === managedOnlineBackupNavigationLoadGeneration && capturedMutationGeneration === managedOnlineBackupMutationGeneration && !startedDuringMutation;
    if (current) setManagedOnlineBackupRefreshIssue('Online-Sicherungen konnten nicht geladen werden', 'error');
    return false;
  }
}

function hasManagedOnlineBackup(id) {
  return managedOnlineBackups.some(entry => entry.id === id);
}

function enqueueManagedOnlineBackupOperation(id, action, operation, mutation = false) {
  const previous = managedOnlineBackupOperationQueues.get(id)?.promise || Promise.resolve();
  const state = { action, promise: null };
  const promise = previous.catch(() => {}).then(async () => {
    const authority = mutation ? beginManagedOnlineBackupMutation() : null;
    try {
      return await operation(authority);
    } finally {
      if (authority) endManagedOnlineBackupMutation();
    }
  });
  state.promise = promise;
  managedOnlineBackupOperationQueues.set(id, state);
  renderManagedOnlineBackups();
  return promise.finally(() => {
    if (managedOnlineBackupOperationQueues.get(id) !== state) return;
    managedOnlineBackupOperationQueues.delete(id);
    renderManagedOnlineBackups();
  });
}

async function copyManagedOnlineBackup(entry) {
  const id = entry.id;
  if (!hasManagedOnlineBackup(id) || managedOnlineBackupOperationQueues.has(id)) return;
  const focusTarget = { id, action: 'copy', fallbackIndex: managedOnlineBackups.findIndex(current => current.id === id) };
  await enqueueManagedOnlineBackupOperation(id, 'copy', async () => {
    try {
      const result = await window.api.copyManagedOnlineBackup(id);
      if (!result?.ok) {
        showCopyToast(result?.error || 'Online-Sicherung konnte nicht kopiert werden', 6000, 'error');
        return;
      }
      showCopyToast('Online-Schlüssel kopiert');
    } catch {
      showCopyToast('Online-Sicherung konnte nicht kopiert werden', 6000, 'error');
    }
  });
  renderManagedOnlineBackups(focusTarget);
}

async function deleteManagedOnlineBackup(entry) {
  const id = entry.id;
  const confirmed = await showAppConfirm({
    title: 'Online-Backup löschen',
    message: 'Dieses verschlüsselte Online-Backup wird dauerhaft vom Server gelöscht.',
    confirmText: 'Löschen',
    danger: true
  });
  if (!confirmed) return;
  if (!hasManagedOnlineBackup(id)) {
    const statusContext = beginOnlineBackupStatusContext();
    setOnlineBackupStatus('Online-Sicherung konnte nicht gelöscht werden', 'error', statusContext);
    return;
  }
  if (managedOnlineBackupOperationQueues.get(id)?.action === 'delete') {
    setOnlineBackupStatus('Online-Sicherung konnte nicht gelöscht werden', 'error');
    return;
  }
  const fallbackIndex = managedOnlineBackups.findIndex(current => current.id === id);
  let removed = false;
  await enqueueManagedOnlineBackupOperation(id, 'delete', async (authority) => {
    if (!hasManagedOnlineBackup(id)) {
      setOnlineBackupStatus('Online-Sicherung konnte nicht gelöscht werden', 'error', authority.statusContext);
      return;
    }
    try {
      const result = await window.api.deleteManagedOnlineBackup(id);
      if (!result?.ok || result.removedId !== id) {
        setOnlineBackupStatus(result?.error || 'Online-Sicherung konnte nicht gelöscht werden', 'error', authority.statusContext);
        return;
      }
      removed = removeManagedOnlineBackup(id, { id, action: 'delete', fallbackIndex });
      await loadManagedOnlineBackups({ mutationGeneration: authority.mutationGeneration });
      setOnlineBackupStatus('Schlüssel gelöscht', 'success', authority.statusContext);
    } catch {
      setOnlineBackupStatus('Online-Sicherung konnte nicht gelöscht werden', 'error', authority.statusContext);
    }
  }, true);
  renderManagedOnlineBackups({ id, action: 'delete', fallbackIndex: removed ? fallbackIndex : managedOnlineBackups.findIndex(current => current.id === id) });
}

async function doOnlineBackupCreate() {
  if (doOnlineBackupCreate.busy) return;
  doOnlineBackupCreate.busy = true;
  try {
    await flushPendingSettingsSaves();
    openOnlineBackupView();
  } catch {
    openOnlineBackupView();
    const statusContext = beginOnlineBackupStatusContext();
    setOnlineBackupStatus('Nicht alle Einstellungen konnten gespeichert werden', 'error', statusContext);
    doOnlineBackupCreate.busy = false;
    return;
  }
  const authority = beginManagedOnlineBackupMutation();
  const createButton = document.getElementById('createOnlineBackupBtn');
  const retentionSelect = document.getElementById('onlineBackupRetentionSelect');
  const retention = retentionSelect?.value || 'forever';
  if (createButton) {
    createButton.disabled = true;
    createButton.textContent = localizeUiText('Wird erstellt…');
  }
  if (retentionSelect) retentionSelect.disabled = true;
  setOnlineBackupStatus('Verschlüssele und speichere Einstellungen…', 'busy', authority.statusContext);
  try {
    const result = await window.api.createManagedOnlineBackup(retention);
    if (!result?.ok) {
      setOnlineBackupStatus(result?.error || 'Online-Sicherung konnte nicht erstellt werden', 'error', authority.statusContext);
      return;
    }
    if (!upsertManagedOnlineBackup(result.entry)) setManagedOnlineBackupRefreshIssue('Online-Sicherungen konnten nicht geladen werden', 'error');
    await loadManagedOnlineBackups({ mutationGeneration: authority.mutationGeneration });
    setOnlineBackupStatus('Neuer Schlüssel erstellt.', 'success', authority.statusContext);
  } catch {
    setOnlineBackupStatus('Online-Sicherung konnte nicht erstellt werden', 'error', authority.statusContext);
  } finally {
    endManagedOnlineBackupMutation();
    if (createButton?.isConnected) {
      createButton.disabled = false;
      createButton.textContent = localizeUiText('Neuen Schlüssel erzeugen');
    }
    if (retentionSelect?.isConnected) retentionSelect.disabled = false;
    doOnlineBackupCreate.busy = false;
  }
}

function openOnlineBackupCreate() {
  openOnlineBackupView();
  const createModule = document.getElementById('onlineBackupCreateHeading')?.closest('.online-backup-module');
  createModule?.scrollIntoView({ block: 'nearest' });
  document.getElementById('createOnlineBackupBtn')?.focus();
}

function openOnlineBackupView(focusRestore = false) {
  document.querySelector('.tab[data-view="settings"]')?.click();
  const searchInput = document.getElementById('settingsSearchInput');
  if (searchInput && searchInput.value) {
    searchInput.value = '';
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  document.querySelector('[data-settings-page="backup"]')?.click();
  if (focusRestore) document.getElementById('onlineBackupKeyInput')?.focus();
}

function openOnlineBackupRestore() {
  openOnlineBackupView(true);
}

function onlineBackupRestoreError(message) {
  if (message === 'Online-Sicherung wurde nicht gefunden') return 'Online-Sicherung nicht verfügbar: Sie ist abgelaufen, gelöscht oder nicht vorhanden.';
  const known = new Set([
    'Online-Sicherungsschlüssel ist ungültig',
    'Online-Sicherungsschlüssel ist beschädigt',
    'Online-Sicherungsdienst antwortet nicht',
    'Online-Sicherungsdienst ist nicht erreichbar',
    'Online-Sicherung konnte nicht geladen werden',
    'Online-Sicherungsdienst hat ungültige Daten geliefert',
    'Online-Sicherung ist beschädigt',
    'Online-Sicherung konnte nicht entschlüsselt werden oder ist beschädigt',
    'Online-Sicherung enthält keine gültigen Einstellungen'
  ]);
  return known.has(message) ? message : 'Online-Sicherung konnte nicht importiert werden';
}

async function doOnlineBackupRestore() {
  const input = document.getElementById('onlineBackupKeyInput');
  const key = input?.value.trim() || '';
  if (!/^MHU2-[A-Za-z0-9_-]{70}$/.test(key)) {
    setOnlineBackupStatus('Der Schlüssel muss mit MHU2- beginnen und exakt 75 Zeichen lang sein.', 'error');
    input?.focus();
    return;
  }
  syncOnlineBackupRestoreButton(true);
  setOnlineBackupStatus('Speichere aktuelle Einstellungen…', 'busy');
  try {
    await flushPendingSettingsSaves({ skipDirtySettings: true });
    setOnlineBackupStatus('Lade und entschlüssele Einstellungen…', 'busy');
    beginConfigImport();
    let result;
    let queuePersistenceError = null;
    try {
      result = await window.api.restoreOnlineBackup(key);
      if (result && result.ok) applyImportedConfig(result.config, 'Online-Backup importiert');
    } finally {
      queuePersistenceError = await persistImportedQueueState();
      endConfigImport();
    }
    if (!result || !result.ok) throw new Error(result?.error || 'Online-Sicherung konnte nicht importiert werden');
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    if (warnings.length) setOnlineBackupStatus(`Einstellungen übernommen. Bitte prüfen: ${warnings.join(', ')}.`, 'warning');
    else setOnlineBackupStatus('Alle Accounts und Einstellungen wurden übernommen.', 'success');
    if (queuePersistenceError) showImportQueuePersistenceError(queuePersistenceError);
  } catch (error) {
    setOnlineBackupStatus(onlineBackupRestoreError(error?.message), 'error');
  } finally {
    syncOnlineBackupRestoreButton(false);
  }
}

function askBackupPassword(hint, passwordProtected = false) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.style.display = 'flex';

    const card = document.createElement('div');
    card.className = 'modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.style.width = 'min(380px,100%)';

    const header = document.createElement('div');
    header.className = 'modal-header';
    const h3 = document.createElement('h3');
    h3.textContent = localizeUiText(passwordProtected ? 'Backup-Passwort eingeben' : 'Backup nicht entschlüsselbar');
    header.appendChild(h3);

    const body = document.createElement('div');
    body.className = 'modal-body';
    const p = document.createElement('p');
    p.style.margin = '0 0 10px';
    p.style.fontSize = '13px';
    if (passwordProtected) {
      p.textContent = localizeUiText(hint || 'Dieses Backup ist passwortgeschützt. Bitte Backup-Passwort eingeben.');
      body.appendChild(p);
    } else {
      p.textContent = localizeUiText('Wenn das Backup mit der alten Passwort-Option (vor v3.0) erstellt wurde, hier eingeben.');
      if (hint) {
        const p2 = document.createElement('p');
        p2.style.margin = '0 0 10px';
        p2.style.fontSize = '12px';
        p2.style.color = 'var(--text-dim)';
        p2.textContent = localizeUiText(hint);
        body.appendChild(p2);
      }
      body.appendChild(p);
    }
    const input = document.createElement('input');
    input.type = 'password';
    input.className = 'key-input';
    input.placeholder = localizeUiText('Passwort');
    input.autocomplete = 'off';
    input.style.width = '100%';
    const errorEl = document.createElement('p');
    errorEl.style.margin = '8px 0 0';
    errorEl.style.fontSize = '12px';
    errorEl.style.color = 'var(--danger, #e5534b)';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    body.appendChild(input);
    body.appendChild(errorEl);

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-secondary';
    cancelBtn.textContent = localizeUiText('Abbrechen');
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn btn-primary';
    okBtn.textContent = localizeUiText('Importieren');
    footer.appendChild(cancelBtn);
    footer.appendChild(okBtn);

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    _pushModalFocus(overlay, { initialFocus: input, syncFocus: true });

    let finished = false;
    const done = (val) => {
      if (finished) return;
      finished = true;
      overlay.style.display = 'none';
      _popModalFocus(overlay);
      overlay.remove();
      resolve(val);
    };
    const submit = () => {
      if (!input.value.trim()) {
        errorEl.textContent = localizeUiText('Bitte Backup-Passwort eingeben.');
        errorEl.hidden = false;
        input.focus();
        return;
      }
      done(input.value);
    };
    input.addEventListener('input', () => {
      if (!errorEl.hidden && input.value.trim()) errorEl.hidden = true;
    });
    okBtn.onclick = submit;
    cancelBtn.onclick = () => done(null);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        submit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(null);
      }
    });
  });
}

async function doBackupImport(legacyPassword) {
  const pw = typeof legacyPassword === 'string' ? legacyPassword : undefined;
  try {
    await flushPendingSettingsSaves({ skipDirtySettings: true });
    beginConfigImport();
    let result;
    let queuePersistenceError = null;
    try {
      result = await window.api.importBackup(pw);
      if (result && result.ok) applyImportedConfig(result.config, 'Backup importiert');
    } finally {
      queuePersistenceError = await persistImportedQueueState();
      endConfigImport();
    }
    if (!result || result.canceled) return;
    if (result.needsPassword) {
      const entered = await askBackupPassword(result.hint, result.passwordProtected === true);
      if (entered) doBackupImport(entered);
      return;
    }
    if (result.ok) {
      if (Array.isArray(result.warnings) && result.warnings.length) {
        await showAppAlert(`Backup importiert. Bitte prüfen: ${result.warnings.join(', ')}.`, 'Backup importiert');
      }
      if (queuePersistenceError) showImportQueuePersistenceError(queuePersistenceError);
    } else if (result.error) {
      await showAppAlert('Import fehlgeschlagen: ' + result.error, 'Import fehlgeschlagen');
    }
  } catch (err) {
    await showAppAlert('Import fehlgeschlagen: ' + (err.message || err), 'Import fehlgeschlagen');
  }
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.context-menu')) hideContextMenu();
});
document.addEventListener('keydown', (e) => {
  if (_isUpdateDialogVisible()) return;
  const appAlertModal = document.getElementById('appAlertModal');
  if (appAlertModal?.style.display === 'flex') return;
  const topModal = _getTopActiveModal();
  if (e.key === 'Tab' && topModal) {
    const focusables = _getVisibleModalFocusables(topModal);
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const inside = topModal.contains(document.activeElement);
    if (!inside) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    }
    return;
  }
  if (e.key === 'Escape') {
    const menuOpen = document.getElementById('contextMenu').style.display === 'block'
      || document.getElementById('recentContextMenu').style.display === 'block';
    hideContextMenu();
    if (menuOpen) return;
    if (_historyRetentionMenuOpen) {
      e.preventDefault();
      closeHistoryRetentionMenu(true);
      return;
    }
    const shutdownOverlay = document.getElementById('shutdownOverlay');
    if (shutdownOverlay && _isElementVisible(shutdownOverlay)) {
      const cancelBtn = document.getElementById('cancelShutdownBtn');
      if (cancelBtn && _isElementVisible(cancelBtn)) {
        e.preventDefault();
        cancelBtn.click();
      }
      return;
    }
    const megaImportModal = document.getElementById('megaImportModal');
    if (topModal === megaImportModal || (!topModal && megaImportModal && megaImportModal.style.display !== 'none')) {
      e.preventDefault();
      closeMegaImportModal();
      return;
    }
    const hosterModal = document.getElementById('hosterModal');
    if (topModal === hosterModal || (!topModal && hosterModal && hosterModal.style.display !== 'none')) {
      e.preventDefault();
      cancelHosterModal();
      return;
    }
    const accountModal = document.getElementById('accountModal');
    if (topModal === accountModal || (!topModal && accountModal && accountModal.style.display !== 'none')) {
      e.preventDefault();
      closeAccountModal();
      return;
    }
    const deleteModal = document.getElementById('deleteAccountModal');
    if (topModal === deleteModal || (!topModal && deleteModal && deleteModal.style.display !== 'none')) {
      e.preventDefault();
      closeDeleteModal();
      return;
    }
    const jobLogModal = document.getElementById('jobLogModal');
    if (topModal === jobLogModal || (!topModal && jobLogModal && jobLogModal.style.display !== 'none')) {
      e.preventDefault();
      hideJobLogModal();
      return;
    }
    const historyClearModal = document.getElementById('historyClearModal');
    if (topModal === historyClearModal || (!topModal && historyClearModal && historyClearModal.style.display !== 'none')) {
      e.preventDefault();
      closeHistoryClearModal();
      return;
    }
  }
  if (e.target instanceof window.Element && e.target.closest('input, textarea, select')) return;
  const hasVisibleModal = Boolean(topModal) || Array.from(document.querySelectorAll('.modal-overlay')).some(modal => modal.style.display !== 'none');
  if (hasVisibleModal) return;
  const activeView = document.querySelector('.view.active');
  if (e.defaultPrevented || e.target.isContentEditable) return;
  if (e.key === 'Escape' && activeView?.id === 'upload-view' && selectedJobIds.size) {
    e.preventDefault();
    _setQueuePaneSelection(false);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    if (activeView && activeView.id === 'upload-view') {
      e.preventDefault();
      if (selectedRecentIds.size > 0 && selectedJobIds.size === 0) {
        sessionFilesData.forEach(r => selectedRecentIds.add(r.order));
        renderRecentUploadsPanel();
      } else {
        _setQueuePaneSelection(true);
      }
    }
  }
  if (e.key === 'Delete') {
    if (activeView && activeView.id === 'upload-view') {
      e.preventDefault();
      _normalizeQueueSelectionToVisible();
      if (selectedRecentIds.size > 0) {
        deleteSelectedRecentFiles();
      } else if (selectedJobIds.size > 0) {
        handleContextAction('delete-selected');
      }
    }
  }
});

const _queueContextMenuEl = document.getElementById('contextMenu');
_queueContextMenuEl.addEventListener('mouseover', (e) => {
  const submenu = e.target.closest('.ctx-submenu');
  if (!submenu || e.target.closest('.ctx-submenu-items')) return;
  positionContextSubmenu(submenu.querySelector('.ctx-submenu-items'));
});
_queueContextMenuEl.addEventListener('focusin', (e) => {
  const submenu = e.target.closest('.ctx-submenu');
  if (!submenu) return;
  positionContextSubmenu(submenu.querySelector('.ctx-submenu-items'));
});
_queueContextMenuEl.addEventListener('scroll', () => {
  _queueContextMenuEl.querySelectorAll('.ctx-submenu-items').forEach(positionContextSubmenu);
});
_queueContextMenuEl.addEventListener('click', (e) => {
  const item = e.target.closest('.ctx-item');
  if (!item) return;
  const action = item.dataset.action;
  if (!action) return;
  const targetJobId = contextMenuTargetJobId;
  hideContextMenu();
  handleContextAction(action, targetJobId).catch(() => {});
});

async function handleContextAction(action, targetJobId = null) {
  _normalizeQueueSelectionToVisible();
  if (['start-selected', 'retry-selected'].includes(action)) {
    const snapshot = createAutomationStatusSnapshot();
    if (snapshot.paused === true || snapshot.statusAvailable !== true) return;
  }
  if (action === 'start-selected') {
    await startSelectedUpload();
  } else if (action === 'copy-links') {
    const rows = getSelectedJobLinkRows();
    if (rows.length) {
      const formatEl = document.getElementById('linkExportFormat');
      const fmt = (formatEl && formatEl.value) || 'plain';
      const text = fmt !== 'plain' && window.Stats ? window.Stats.formatLinks(rows, fmt) : rows.map(r => r.url).join('\n');
      const label = fmt !== 'plain'
        ? `${_formatUiInteger(rows.length)} Link${rows.length === 1 ? '' : 's'} als ${fmt.toUpperCase()} kopiert`
        : (rows.length === 1 ? '1 Link kopiert' : `${_formatUiInteger(rows.length)} Links kopiert`);
      await _copyTextWithToast(text, label);
    }
  } else if (action === 'retry-selected') {
    await retrySelectedJobs();
  } else if (action === 'show-log') {
    await showJobLogModal();
  } else if (action === 'copy-failure-details') {
    await copyFailureDetails(targetJobId);
  } else if (action === 'delete-selected') {
    const idsToDelete = new Set(selectedJobIds);
    const count = idsToDelete.size;
    if (!count || !await showAppConfirm({ title: 'Uploads entfernen?', message: count === 1 ? 'Ein ausgewählter Upload wird aus der Liste entfernt.' : `${_formatUiInteger(count)} ausgewählte Uploads werden aus der Liste entfernt.`, confirmText: 'Entfernen', danger: true, defaultAction: 'confirm' })) return;
    const activeIds = [...idsToDelete].filter(id => {
      const j = _jobIndexById.get(id);
      return j && (j.status === 'uploading' || j.status === 'queued' || j.status === 'retrying' || j.status === 'getting-server');
    });
    if (activeIds.length > 0) {
      try { await window.api.cancelSelectedJobs(activeIds); } catch {}
    }
    try { await dismissRemovedAutomationJobs(queueJobs.filter(j => idsToDelete.has(j.id))); } catch {}
    const _deletedKeys = [];
    queueJobs = queueJobs.filter(j => {
      if (idsToDelete.has(j.id)) {
        if (j.file && j.hoster) _deletedKeys.push(`${j.file}|${j.hoster}`);
        removeJobFromIndex(j, j.status === 'done');
        return false;
      }
      return true;
    });
    idsToDelete.forEach(id => selectedJobIds.delete(id));
    if (selectionAnchorJobId && idsToDelete.has(selectionAnchorJobId)) selectionAnchorJobId = null;
    syncSelectedFilesFromQueue();
    suppressPreviewKeysStillSelected(_deletedKeys);
    renderQueueTable();
    if (queueJobs.length === 0) { selectedFiles = []; updateUploadView(); }
    else updateQueueActionButtons();
    updateStatusBar();
    persistQueueStateSoon(true);
  } else if (action === 'copy-all-links') {
    copyAllLinks();
  } else if (action === 'delete-all') {
    if (!queueJobs.length || !await showAppConfirm({ title: 'Alle Uploads entfernen?', message: `${_formatUiInteger(queueJobs.length)} ${queueJobs.length === 1 ? 'Upload wird' : 'Uploads werden'} aus der Liste entfernt.`, confirmText: 'Alle entfernen', danger: true, defaultAction: 'confirm' })) return;
    _cancelAutoRetry(true);
    const hasActiveJobs = uploading || queueJobs.some(j => j.status === 'uploading' || j.status === 'queued' || j.status === 'retrying' || j.status === 'getting-server');
    if (hasActiveJobs) {
      _cancelUploadGen++;
      _batchManuallyAborted = true;
      try { await window.api.cancelUpload(); } catch {}
      uploading = false;
      _syncRendererPerfLoop();
      if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
    }
    try { await dismissRemovedAutomationJobs(queueJobs); } catch {}
    queueJobs.forEach(j => removeJobFromIndex(j));
    queueJobs = [];
    selectedJobIds.clear();
    selectionAnchorJobId = null;
    selectedFiles = [];
    syncSelectedFilesFromQueue();
    renderQueueTable();
    updateUploadView();
    updateStatusBar();
    persistQueueStateSoon(true);
  } else if (action === 'always-on-top') {
    alwaysOnTopState = !alwaysOnTopState;
    try { await setAlwaysOnTopTracked(alwaysOnTopState); } catch {}
    config.globalSettings = { ...(config.globalSettings || {}), alwaysOnTop: alwaysOnTopState };
  } else if (action.startsWith('delete-hoster:')) {
    const hoster = action.replace('delete-hoster:', '');
    const hosterCount = queueJobs.filter(job => job.hoster === hoster).length;
    if (!hosterCount || !await showAppConfirm({ title: 'Hoster entfernen?', message: `${_formatUiInteger(hosterCount)} ${hosterCount === 1 ? 'Upload wird' : 'Uploads werden'} für ${getHosterLabel(hoster)} entfernt.`, confirmText: 'Hoster entfernen', danger: true })) return;
    const activeIds = queueJobs
      .filter(j => j.hoster === hoster && (j.status === 'uploading' || j.status === 'queued' || j.status === 'retrying' || j.status === 'getting-server' || j.status === 'preview'))
      .map(j => j.id);
    if (activeIds.length > 0) {
      try { await window.api.cancelSelectedJobs(activeIds); } catch {}
    }
    try { await dismissRemovedAutomationJobs(queueJobs.filter(j => j.hoster === hoster)); } catch {}
    const _deletedKeys = [];
    queueJobs = queueJobs.filter(j => {
      if (j.hoster === hoster) {
        if (j.file && j.hoster) _deletedKeys.push(`${j.file}|${j.hoster}`);
        removeJobFromIndex(j, j.status === 'done');
        return false;
      }
      return true;
    });
    selectedJobIds.clear();
    selectionAnchorJobId = null;
    syncSelectedFilesFromQueue();
    suppressPreviewKeysStillSelected(_deletedKeys);
    renderQueueTable();
    if (queueJobs.length === 0) { selectedFiles = []; updateUploadView(); }
    updateStatusBar();
    updateQueueActionButtons();
    persistQueueStateSoon(true);
  } else if (action.startsWith('shutdown-')) {
    const mode = action.replace('shutdown-', '');
    try { await window.api.setShutdownAfterFinish(mode); } catch {}
  }
}

function getSelectedJobLinkRows() {
  return _getVisibleSelectedQueueJobs(j => j.status === 'done' && j.result)
    .map(j => ({
      fileName: j.fileName || '',
      hoster: j.hoster || '',
      url: j.result.download_url || j.result.embed_url || ''
    }))
    .filter(r => r.url);
}

// --- Upload ---
const sourceCleanupFields = [
  'sourceCleanupToken',
  'sourceCleanupRequiredHosters',
  'sourceCleanupCompletedHosters',
  'sourceCleanupFingerprint'
];

function cloneSourceCleanupValue(value) {
  if (!value || typeof value !== 'object') return value;
  return structuredClone(value);
}

function captureSourceCleanupStates() {
  return queueJobs.map(job => [job, Object.fromEntries(sourceCleanupFields.map(field => [field, {
      present: Object.prototype.hasOwnProperty.call(job, field),
      value: cloneSourceCleanupValue(job[field])
    }]))]);
}

function restoreSourceCleanupStates(states, jobs = null) {
  const selected = Array.isArray(jobs) ? new Set(jobs) : null;
  for (const [job, fields] of states || []) {
    if (selected && !selected.has(job)) continue;
    for (const field of sourceCleanupFields) {
      if (!fields[field].present) delete job[field];
      else job[field] = cloneSourceCleanupValue(fields[field].value);
    }
  }
}

function prepareSourceCleanup(jobs) {
  const rollbackStates = captureSourceCleanupStates();
  if (!config.globalSettings?.deleteSourceAfterSuccessfulUpload || !window.SourceCleanupPolicy) return { groups: [], rollbackStates };
  return { ...window.SourceCleanupPolicy.prepareGroups(queueJobs, jobs, () => window.crypto.randomUUID(), 'win32'), rollbackStates };
}

function serializeUploadJob(job) {
  return {
    id: job.id,
    file: job.file,
    fileName: job.fileName,
    hoster: job.hoster,
    ...(job.sourceType === 'mega' ? {
      sourceType: 'mega',
      megaMeta: job.megaMeta || null,
      remoteResume: job.remoteResume || null
    } : {}),
    sourceCleanupToken: job.sourceType === 'mega' ? null : (job.sourceCleanupToken || null),
    sourceCleanupRequiredHosters: job.sourceType === 'mega' ? [] : (job.sourceCleanupRequiredHosters || []),
    sourceCleanupCompletedHosters: job.sourceType === 'mega' ? [] : (job.sourceCleanupCompletedHosters || []),
    sourceCleanupFingerprint: job.sourceType === 'mega' ? null : (job.sourceCleanupFingerprint || null),
    automationAdmission: job.automationAdmission === true,
    automationMtimeMs: job.automationMtimeMs,
    automationSize: job.automationSize,
    sourceMtimeMs: job.sourceMtimeMs,
    sourceFileIdentity: job.sourceFileIdentity,
    sourceSize: job.sourceSize
  };
}

function captureUploadJobStates(jobs) {
  return jobs.map(job => [job, { ...job }]);
}

function restoreUploadJobStates(states, jobs = null) {
  const selected = Array.isArray(jobs) ? new Set(jobs) : null;
  for (const [job, state] of states) {
    if (selected && !selected.has(job)) continue;
    for (const key of Object.keys(job)) {
      if (!Object.prototype.hasOwnProperty.call(state, key)) delete job[key];
    }
    Object.assign(job, state);
    _touchJobRev(job);
  }
}

const ALLOWED_UPLOAD_CONTROL_ERRORS = [
  'Ein Upload wird bereits ausgeführt oder abgeschlossen',
  'Upload wird gerade abgeschlossen',
  'Einstellungen werden gerade importiert',
  'MCP-Update wird vorbereitet'
];

function sanitizeUploadControlError(error, fallback) {
  const message = String(error?.message || error || '').trim();
  if (/pausiert/i.test(message)) return 'Automatik ist pausiert';
  for (const allowed of ALLOWED_UPLOAD_CONTROL_ERRORS) {
    if (message.includes(allowed)) return allowed;
  }
  return fallback;
}

function analyzeAddJobsInput(jobs, relevantJobs = jobs) {
  const inputJobs = Array.isArray(jobs) ? jobs : [];
  const identityJobs = Array.isArray(relevantJobs) ? relevantJobs : [];
  const idCounts = new Map();
  for (const job of identityJobs) {
    const id = job?.id;
    if (typeof id !== 'string' || id.trim().length === 0) continue;
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const confirmableJobs = [];
  const confirmableJobsById = new Map();
  for (const job of identityJobs) {
    if (typeof job?.id !== 'string' || job.id.trim().length === 0 || idCounts.get(job.id) !== 1) continue;
    confirmableJobs.push(job);
    confirmableJobsById.set(job.id, job);
  }
  const sendableJobs = [];
  const unconfirmableJobs = [];
  const jobsById = new Map();
  for (const job of inputJobs) {
    if (typeof job?.id === 'string' && job.id.trim().length > 0 && idCounts.get(job.id) === 1) {
      sendableJobs.push(job);
      jobsById.set(job.id, job);
    } else {
      unconfirmableJobs.push(job);
    }
  }
  return { inputJobs, sendableJobs, unconfirmableJobs, jobsById, confirmableJobs, confirmableJobsById };
}

function prepareAddSourceCleanup(analysis) {
  const rollbackStates = captureSourceCleanupStates();
  if (!config.globalSettings?.deleteSourceAfterSuccessfulUpload || !window.SourceCleanupPolicy) return { groups: [], rollbackStates };
  const cleanupJobs = analysis.confirmableJobs.map(job => ({ ...job }));
  const cleanupJobsById = new Map(cleanupJobs.map(job => [job.id, job]));
  const prepared = window.SourceCleanupPolicy.prepareGroups(
    cleanupJobs,
    analysis.sendableJobs.map(job => cleanupJobsById.get(job.id)).filter(Boolean),
    () => window.crypto.randomUUID(),
    'win32'
  );
  for (const cleanupJob of prepared.touchedJobs) {
    const job = analysis.confirmableJobsById.get(cleanupJob.id);
    if (!job) continue;
    for (const field of sourceCleanupFields) {
      if (!Object.prototype.hasOwnProperty.call(cleanupJob, field)) delete job[field];
      else job[field] = cloneSourceCleanupValue(cleanupJob[field]);
    }
  }
  return { ...prepared, rollbackStates };
}

function createAddJobsRequest(jobs) {
  const analysis = analyzeAddJobsInput(jobs, queueJobs.slice());
  const cleanupPreparation = analysis.sendableJobs.length > 0
    ? prepareAddSourceCleanup(analysis)
    : { groups: [], rollbackStates: [] };
  return {
    ...analysis,
    cleanupPreparation,
    payload: {
      jobs: analysis.sendableJobs.map(serializeUploadJob),
      sourceCleanupGroups: cleanupPreparation.groups
    }
  };
}

async function submitAddJobsRequest(request) {
  if (request.sendableJobs.length === 0) return { added: 0 };
  return window.api.addJobsToBatch(request.payload);
}

function resolveAddJobsOutcome(jobs, result, analysis = null) {
  const { sendableJobs, unconfirmableJobs, jobsById } = analysis || analyzeAddJobsInput(jobs);
  const skippedEntries = [];
  const skippedIds = new Set();
  const alreadyIds = new Set();
  let valid = true;
  for (const entry of Array.isArray(result?.skippedJobs) ? result.skippedJobs : []) {
    const id = entry?.jobId;
    if (!jobsById.has(id) || skippedIds.has(id)) {
      valid = false;
      continue;
    }
    skippedIds.add(id);
    skippedEntries.push(entry);
  }
  for (const id of Array.isArray(result?.alreadyInBatchJobIds) ? result.alreadyInBatchJobIds : []) {
    if (!jobsById.has(id) || alreadyIds.has(id) || skippedIds.has(id)) {
      valid = false;
      continue;
    }
    alreadyIds.add(id);
  }
  const remainingJobs = sendableJobs.filter(job => !skippedIds.has(job.id) && !alreadyIds.has(job.id));
  const added = Number(result?.added);
  const confirmationConsistent = valid && Number.isInteger(added) && added >= 0 && added === remainingJobs.length;
  return {
    consistent: confirmationConsistent,
    added: Number.isInteger(added) && added >= 0 ? added : 0,
    addedJobs: confirmationConsistent ? remainingJobs : [],
    alreadyJobs: [...alreadyIds].map(id => jobsById.get(id)),
    skippedEntries,
    skippedJobs: skippedEntries.map(entry => jobsById.get(entry.jobId)),
    unconfirmedJobs: [...unconfirmableJobs, ...(confirmationConsistent ? [] : remainingJobs)]
  };
}

function applyAddJobsOutcome(jobs, result, options = {}) {
  const outcome = resolveAddJobsOutcome(jobs, result, options.analysis);
  const confirmedJobs = new Set([...outcome.addedJobs, ...outcome.alreadyJobs, ...outcome.skippedJobs]);
  const cleanupRollbackJobs = outcome.consistent
    ? []
    : (options.cleanupStates || []).map(([job]) => job).filter(job => !confirmedJobs.has(job));
  restoreSourceCleanupStates(options.cleanupStates, cleanupRollbackJobs);
  restoreUploadJobStates(options.uploadStates || [], outcome.unconfirmedJobs);
  for (const job of [...outcome.addedJobs, ...outcome.alreadyJobs]) {
    if (!job.uploadId && isStartableQueueStatus(job.status)) {
      job.status = 'queued';
      _touchJobRev(job);
    }
  }
  for (let index = 0; index < outcome.skippedJobs.length; index++) {
    const job = outcome.skippedJobs[index];
    job.status = 'skipped';
    job.error = outcome.skippedEntries[index]?.reason || 'Kein gültiger Account';
    _touchJobRev(job);
  }
  return outcome;
}

function applyAddJobsFingerprints(analysis, fingerprints) {
  if (!fingerprints || !window.SourceCleanupPolicy) return [];
  return window.SourceCleanupPolicy.applyFingerprints(analysis?.confirmableJobs || [], fingerprints);
}

function startUpload(opts) {
  if (uploading || _uploadStartInFlight) return Promise.resolve({ ok: false, error: 'Upload läuft bereits.' });
  _uploadStartInFlight = true;
  const runPromise = (async () => {
    try {
      if (await isAutomationPaused()) return { ok: false, error: 'Automatik ist pausiert' };
      if (!(opts && opts._restoredAutoStart)) cancelStartupQueueAutoStart();
      const automaticStart = !!(opts && (opts._autoRetry || opts._automationStart));
      if (automaticStart) _cancelAutoRetry(false);
      else _cancelAutoRetry(true);
      _batchManuallyAborted = false;
      uploading = true;
      _syncRendererPerfLoop();
      if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
      updateQueueActionButtons();
      _hydrateMissingJobSizes();

      const hosters = getSelectedHosters();
      if (queueJobs.length === 0 && selectedFiles.length > 0) {
        if (hosters.length === 0) {
          await showAppAlert('Bitte mindestens einen Hoster auswählen.');
          uploading = false;
          _syncRendererPerfLoop();
          if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
          updateQueueActionButtons();
          return { ok: false, error: 'Bitte mindestens einen Hoster auswählen.' };
        }
        buildQueuePreview();
      }

      const jobsToStart = queueJobs.filter(automaticStart ? isAutomaticallyStartableQueueJob : isStartableQueueJob);
      if (jobsToStart.length === 0) {
        uploading = false;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        updateQueueActionButtons();
        return { ok: false, error: 'Keine startbaren Jobs vorhanden.' };
      }
      const originalStates = captureUploadJobStates(jobsToStart);
      let cleanupPreparation = { groups: [], rollbackStates: [] };
      const startBatchGen = ++_rendererBatchGen;
      _markInFlightRetryJobs(jobsToStart, startBatchGen);

      try {
        cleanupPreparation = prepareSourceCleanup(jobsToStart);
        jobsToStart.forEach(j => {
          const wasError = j.status === 'error';
          const preferRight = j._megaPreferRightWhileQueued === true || _shouldPreferRightOnRetry(j);
          j.status = 'queued';
          j.error = null;
          j.result = null;
          j.bytesUploaded = 0;
          j.speedKbs = 0;
          j.elapsed = 0;
          j.remaining = 0;
          j.progress = 0;
          j.uploadId = null;
          j.statusDetail = null;
          j.accountId = null;
          j.failureDetails = null;
          j.attempt = 0;
          j.maxAttempts = 0;
          j.remoteResume = null;
          _clearJobMegaRuntimeFields(j);
          if (automaticStart) {
            if (wasError) _consumeJobAutoRetryRound(j);
          } else {
            _resetJobAutoRetryBudget(j);
          }
          if (preferRight) j._megaPreferRightWhileQueued = true;
          _touchJobRev(j);
        });
        updateQueueActionButtons();
        renderQueueTable();
        updateStatusBar();

        const uploadPayload = {
          hosters,
          isAutoRetry: !!(opts && opts._autoRetry),
          jobs: jobsToStart.map(serializeUploadJob),
          sourceCleanupGroups: cleanupPreparation.groups
        };
        let result = null;
        pendingUploadStartCount++;
        try {
          result = await window.api.startUpload(uploadPayload);
        } finally {
          pendingUploadStartCount = Math.max(0, pendingUploadStartCount - 1);
        }
        if (result && result.error) {
          restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
          restoreUploadJobStates(originalStates);
          const error = sanitizeUploadControlError(result.error, 'Upload konnte nicht gestartet werden.');
          uploading = false;
          _syncRendererPerfLoop();
          if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
          renderQueueTable();
          updateQueueActionButtons();
          updateStatusBar();
          await showAppAlert(error, 'Upload-Start fehlgeschlagen');
          return { ok: false, error };
        }
        const hasZeroTasks = typeof result?.taskCount === 'number' && result.taskCount === 0;
        const skippedJobs = Array.isArray(result?.skippedJobs) ? result.skippedJobs : [];
        if (result?.started !== true || hasZeroTasks) {
          restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
          restoreUploadJobStates(originalStates);
          if (skippedJobs.length > 0) {
            _markSkippedJobs(result);
          }
          const error = (hasZeroTasks && skippedJobs.length > 0)
            ? 'Kein gültiger Account für die ausgewählten Hoster.'
            : (hasZeroTasks ? 'Keine Upload-Aufgaben gestartet.' : 'Upload wurde nicht bestätigt.');
          uploading = false;
          _syncRendererPerfLoop();
          if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
          renderQueueTable();
          updateQueueActionButtons();
          updateStatusBar();
          persistQueueStateSoon();
          await showAppAlert(error, 'Upload-Start fehlgeschlagen');
          return { ok: false, error };
        }
        uploading = true;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        if (automaticStart) _cancelAutoRetry(false);
        else _cancelAutoRetry(true);
        if (result?.sourceCleanupFingerprints && window.SourceCleanupPolicy) {
          window.SourceCleanupPolicy.applyFingerprints(queueJobs, result.sourceCleanupFingerprints);
        }
        _markSkippedJobs(result);
        updateQueueActionButtons();
        updateStatusBar();
        persistQueueStateSoon();

        return { ok: true };
      } catch (err) {
        restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
        restoreUploadJobStates(originalStates);
        uploading = false;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        renderQueueTable();
        updateQueueActionButtons();
        updateStatusBar();
        const error = sanitizeUploadControlError(err, 'Upload konnte nicht gestartet werden.');
        await showAppAlert(error, 'Upload-Start fehlgeschlagen');
        return { ok: false, error };
      } finally {
        _releaseInFlightRetryJobs(jobsToStart);
      }
    } finally {
      _uploadStartInFlight = false;
      if (_uploadStartPromise === runPromise) _uploadStartPromise = null;
    }
  })();
  _uploadStartPromise = runPromise;
  return runPromise;
}

function _markSkippedJobs(result) {
  if (!result || !Array.isArray(result.skippedJobs) || result.skippedJobs.length === 0) return;
  for (const skipped of result.skippedJobs) {
    const job = _jobIndexById.get(skipped.jobId);
    if (job) {
      job.status = 'skipped';
      job.error = skipped.reason || 'Kein gültiger Account';
      _touchJobRev(job);
    }
  }
  renderQueueTable();
}

function startSelectedUpload(explicitJobs, options = {}) {
  if (_uploadStartInFlight) return Promise.resolve({ ok: false, added: 0, started: false, error: 'Upload läuft bereits.' });
  let scopedJobs = Array.isArray(explicitJobs) ? explicitJobs.slice() : _getVisibleSelectedQueueJobs();
  const hadSelection = scopedJobs.length > 0 || selectedJobIds.size > 0;
  const isAutoRetry = options._autoRetry === true;
  const isAutomationStart = options._automationStart === true;
  const automaticStart = isAutoRetry || isAutomationStart;
  _uploadStartInFlight = true;
  const runPromise = (async () => {
    try {
      if (await isAutomationPaused()) return { ok: false, added: 0, started: false, error: 'Automatik ist pausiert' };
      if (options.guard) await options.guard();
      if (automaticStart) _cancelAutoRetry(false);
      else _cancelAutoRetry(true);
      _batchManuallyAborted = false;
      let fellBackFromActiveBatch = false;
      if (uploading) {
        _hydrateMissingJobSizes();
        const addable = scopedJobs.filter(j => isStartableQueueStatus(j.status));
        if (addable.length === 0) {
          if (hadSelection && !options.suppressToast) showCopyToast('Keine startbaren Jobs ausgewählt (alle laufen schon oder sind fertig).');
          return { ok: false, added: 0, started: false, error: 'Keine startbaren Jobs vorhanden.' };
        }
        {
          const originalStates = captureUploadJobStates(addable);
          const addRequest = createAddJobsRequest(addable);
          const cleanupPreparation = addRequest.cleanupPreparation;
          addable.forEach(j => {
            const wasError = j.status === 'error';
            const preferRight = j._megaPreferRightWhileQueued === true || _shouldPreferRightOnRetry(j);
            j.status = 'queued'; j.error = null; j.result = null;
            j.bytesUploaded = 0; j.speedKbs = 0; j.progress = 0; j.uploadId = null;
            j.statusDetail = null; j.accountId = null; j.failureDetails = null;
            j.attempt = 0; j.maxAttempts = 0; j.remoteResume = null;
            _clearJobMegaRuntimeFields(j);
            if (isAutoRetry || (automaticStart && wasError)) _consumeJobAutoRetryRound(j);
            else if (!automaticStart) _resetJobAutoRetryBudget(j);
            if (preferRight) j._megaPreferRightWhileQueued = true;
            _touchJobRev(j);
          });
          renderQueueTable();
          let result = null;
          try {
            if (options.guard) await options.guard();
            result = await submitAddJobsRequest(addRequest);
          } catch (err) {
            restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
            restoreUploadJobStates(originalStates);
            renderQueueTable();
            updateQueueActionButtons();
            const error = sanitizeUploadControlError(err, 'Jobs konnten nicht hinzugefügt werden.');
            if (!options.suppressToast) showCopyToast(error, 6000, 'error');
            return { ok: false, added: 0, started: false, error };
          }

          const skippedCount = Array.isArray(result?.skippedJobs) ? result.skippedJobs.length : 0;
          const alreadyCount = Array.isArray(result?.alreadyInBatchJobIds) ? result.alreadyInBatchJobIds.length : 0;
          const unaddedSendable = addRequest.sendableJobs.length - skippedCount - alreadyCount;
          const isBatchEnding = !result
            || result.error === 'Kein Upload aktiv'
            || result.error === 'batch-ending'
            || result.rejected === 'batch-ending'
            || (result.ok === false && !result.error)
            || (!result.error && addRequest.sendableJobs.length > 0 && Number(result.added) === 0 && unaddedSendable > 0);

          if (isBatchEnding) {
            restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
            restoreUploadJobStates(originalStates);
            uploading = false;
            _syncRendererPerfLoop();
            if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
            updateQueueActionButtons();
            updateStatusBar();
            scopedJobs = addable;
            fellBackFromActiveBatch = true;
          } else {
            if (result && result.error) {
              restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
              restoreUploadJobStates(originalStates);
              renderQueueTable();
              updateQueueActionButtons();
              const error = sanitizeUploadControlError(result.error, 'Jobs konnten nicht hinzugefügt werden.');
              if (!options.suppressToast) showCopyToast(error, 6000, 'error');
              return { ok: false, added: 0, started: false, error };
            }
            const outcome = applyAddJobsOutcome(addable, result, {
              analysis: addRequest,
              cleanupStates: cleanupPreparation.rollbackStates,
              uploadStates: originalStates
            });
            renderQueueTable();
            updateQueueActionButtons();
            if (!outcome.consistent) {
              persistQueueStateSoon();
              const error = 'Jobs konnten nicht eindeutig bestätigt werden.';
              if (!options.suppressToast) showCopyToast(error, 6000, 'error');
              return { ok: false, added: 0, started: false, error };
            }
            applyAddJobsFingerprints(addRequest, result?.sourceCleanupFingerprints);
            persistQueueStateSoon();
            const added = outcome.added;
            const skipped = Array.isArray(result && result.skippedJobs) ? result.skippedJobs.length : 0;
            const alreadyInBatch = Array.isArray(result && result.alreadyInBatchJobIds)
              ? result.alreadyInBatchJobIds.length
              : Math.max(0, addable.length - added - skipped);
            const toastParts = [];
            if (added > 0) toastParts.push(`${_formatUiInteger(added)} hinzugefügt`);
            if (alreadyInBatch > 0) toastParts.push(`${_formatUiInteger(alreadyInBatch)} bereits im Batch`);
            if (skipped > 0) toastParts.push(`${_formatUiInteger(skipped)} ohne gültigen Account`);
            if (!options.suppressToast) {
              if (result && result.error) {
                showCopyToast(`Jobs konnten nicht hinzugefügt werden: ${result.error}`, 6000, 'error');
              } else if (toastParts.length > 0) {
                showCopyToast(`Jobs: ${toastParts.join(', ')}`);
              } else {
                showCopyToast('Keine Jobs hinzugefügt');
              }
            }
            if (added <= 0) {
              const noStartError = skipped > 0
                ? `${_formatUiInteger(skipped)} Job${skipped === 1 ? '' : 's'} ohne gültigen Account übersprungen.`
                : (alreadyInBatch > 0 ? 'Jobs sind bereits im laufenden Batch.' : 'Keine Jobs zum laufenden Batch hinzugefügt.');
              return { ok: false, added: 0, started: false, error: noStartError };
            }
            return { ok: true, added, started: true };
          }
        }
      }
      if (fellBackFromActiveBatch) {
        if (await isAutomationPaused()) return { ok: false, added: 0, started: false, error: 'Automatik ist pausiert' };
        if (options.guard) await options.guard();
        if (automaticStart) _cancelAutoRetry(false);
        else _cancelAutoRetry(true);
      }
      uploading = true;
      _syncRendererPerfLoop();
      if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
      updateQueueActionButtons();

      const hosterSourceJobs = fellBackFromActiveBatch ? scopedJobs : explicitJobs;
      const hosters = Array.isArray(hosterSourceJobs) && hosterSourceJobs.length > 0
        ? [...new Set(hosterSourceJobs.map(j => j.hoster).filter(Boolean))]
        : getSelectedHosters();
      const jobsToStart = scopedJobs.filter(job => isStartableQueueStatus(job.status));
      if (jobsToStart.length === 0) {
        uploading = false;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        updateQueueActionButtons();
        return { ok: false, added: 0, started: false, error: 'Keine startbaren Jobs vorhanden.' };
      }
      const originalStates = captureUploadJobStates(jobsToStart);
      let cleanupPreparation = { groups: [], rollbackStates: [] };
      const startBatchGen = ++_rendererBatchGen;
      _markInFlightRetryJobs(jobsToStart, startBatchGen);

      try {
        cleanupPreparation = prepareSourceCleanup(jobsToStart);
        jobsToStart.forEach(j => {
          const wasError = j.status === 'error';
          const preferRight = j._megaPreferRightWhileQueued === true || _shouldPreferRightOnRetry(j);
          j.status = 'queued';
          j.error = null;
          j.result = null;
          j.bytesUploaded = 0;
          j.speedKbs = 0;
          j.progress = 0;
          j.uploadId = null;
          j.statusDetail = null;
          j.accountId = null;
          j.failureDetails = null;
          j.attempt = 0;
          j.maxAttempts = 0;
          j.remoteResume = null;
          _clearJobMegaRuntimeFields(j);
          if (isAutoRetry || (automaticStart && wasError)) _consumeJobAutoRetryRound(j);
          else if (!automaticStart) _resetJobAutoRetryBudget(j);
          if (preferRight) j._megaPreferRightWhileQueued = true;
          _touchJobRev(j);
        });
        updateQueueActionButtons();
        renderQueueTable();
        updateStatusBar();

        const uploadPayload = {
          hosters,
          isAutoRetry,
          jobs: jobsToStart.map(serializeUploadJob),
          sourceCleanupGroups: cleanupPreparation.groups
        };
        let result = null;
        pendingUploadStartCount++;
        try {
          const maxBusyRetries = fellBackFromActiveBatch ? 40 : 0;
          for (let attempt = 0; attempt <= maxBusyRetries; attempt++) {
            if (attempt > 0) {
              await new Promise(resolve => setTimeout(resolve, 250));
              if (await isAutomationPaused()) {
                result = { error: 'Automatik ist pausiert' };
                break;
              }
            }
            if (options.guard) await options.guard();
            result = await window.api.startUpload(uploadPayload);
            if (!fellBackFromActiveBatch || result?.error !== 'Ein Upload wird bereits ausgeführt oder abgeschlossen') {
              break;
            }
          }
        } finally {
          pendingUploadStartCount = Math.max(0, pendingUploadStartCount - 1);
        }
        if (result && result.error) {
          restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
          restoreUploadJobStates(originalStates);
          const error = sanitizeUploadControlError(result.error, 'Upload konnte nicht gestartet werden.');
          uploading = false;
          _syncRendererPerfLoop();
          if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
          renderQueueTable();
          updateQueueActionButtons();
          updateStatusBar();
          if (options.silentAlert) {
            if (!options.suppressToast) showCopyToast(error, 6500, 'error');
          } else {
            await showAppAlert(error, 'Upload-Start fehlgeschlagen');
          }
          return { ok: false, added: 0, started: false, error };
        }
        const hasZeroTasks = typeof result?.taskCount === 'number' && result.taskCount === 0;
        if (result?.started !== true || hasZeroTasks) {
          restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
          restoreUploadJobStates(originalStates);
          const skippedJobs = Array.isArray(result?.skippedJobs) ? result.skippedJobs : [];
          if (skippedJobs.length > 0) {
            _markSkippedJobs(result);
          }
          const skippedReason = skippedJobs.find(s => s && s.reason)?.reason || '';
          const error = (hasZeroTasks || skippedReason)
            ? sanitizeUploadControlError(skippedReason, 'Keine Upload-Aufgaben gestartet.')
            : 'Upload wurde nicht bestätigt.';
          uploading = false;
          _syncRendererPerfLoop();
          if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
          renderQueueTable();
          updateQueueActionButtons();
          updateStatusBar();
          persistQueueStateSoon();
          if (options.silentAlert) {
            if (!options.suppressToast) showCopyToast(error, 6500, 'error');
          } else {
            await showAppAlert(error, 'Upload-Start fehlgeschlagen');
          }
          return { ok: false, added: 0, started: false, error };
        }
        uploading = true;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        if (automaticStart) _cancelAutoRetry(false);
        else _cancelAutoRetry(true);
        if (result?.sourceCleanupFingerprints && window.SourceCleanupPolicy) {
          window.SourceCleanupPolicy.applyFingerprints(queueJobs, result.sourceCleanupFingerprints);
        }
        _markSkippedJobs(result);
        updateQueueActionButtons();
        updateStatusBar();
        persistQueueStateSoon();

        const startedCount = typeof result?.taskCount === 'number' && result.taskCount > 0
          ? result.taskCount
          : jobsToStart.length;
        return { ok: true, added: startedCount, started: true };
      } catch (err) {
        restoreSourceCleanupStates(cleanupPreparation.rollbackStates);
        restoreUploadJobStates(originalStates);
        uploading = false;
        _syncRendererPerfLoop();
        if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
        renderQueueTable();
        updateQueueActionButtons();
        updateStatusBar();
        const error = sanitizeUploadControlError(err, 'Upload konnte nicht gestartet werden.');
        if (options.silentAlert) {
          if (!options.suppressToast) showCopyToast(error, 6500, 'error');
        } else {
          await showAppAlert(error, 'Upload-Start fehlgeschlagen');
        }
        return { ok: false, added: 0, started: false, error };
      } finally {
        _releaseInFlightRetryJobs(jobsToStart);
      }
    } finally {
      _uploadStartInFlight = false;
      if (_uploadStartPromise === runPromise) _uploadStartPromise = null;
    }
  })();
  _uploadStartPromise = runPromise;
  return runPromise;
}

async function cancelUpload() {
  if (_cancelUploadInFlight) return;
  _cancelUploadInFlight = true;
  _cancelUploadGen++;
  _batchManuallyAborted = true;
  try {
    _cancelAutoRetry(true);
    try {
      await window.api.cancelUpload();
    } catch (err) {
      showCopyToast(`Fehler: ${err?.message || err}`, 6000, 'error');
      return;
    }
    uploading = false;
    _syncRendererPerfLoop();
    if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
    for (const job of queueJobs) {
      delete job.automationPaused;
      if (['uploading', 'getting-server', 'retrying', 'queued'].includes(job.status)) {
        job.status = 'queued';
        job.progress = 0;
        job.bytesUploaded = 0;
        job.speedKbs = 0;
        job.elapsed = 0;
        job.remaining = 0;
        job.error = null;
        job.statusDetail = null;
        _clearJobMegaRuntimeFields(job);
        _touchJobRev(job);
      }
    }
    renderQueueTable();
    updateQueueActionButtons();
    updateStatusBar();
    persistQueueStateSoon();
  } finally {
    _cancelUploadInFlight = false;
  }
}

function _reportProgressError(err) {
  if (window.api && window.api.debugLog) window.api.debugLog(`handleProgress error: ${err && err.stack ? err.stack : err}`);
}

function handleProgressBatch(batch) {
  if (!Array.isArray(batch)) return;
  const pending = {};
  for (const data of batch) handleProgress(data, pending);
  if (pending.accounts) {
    for (const id of pending.accounts) {
      try {
        updateAccountCard(id);
      } catch (err) {
        _reportProgressError(err);
      }
    }
  }
  if (_uiThrottleTimer) _scheduleUiFlush({});
}

function _recordProgressAccount(data, pending) {
  if (!data.accountId || !data.hoster || (data.status !== 'done' && data.status !== 'error')) return;
  const status = accountStatuses[data.accountId] || { status: 'unchecked', message: '' };
  if (data.status === 'done') {
    accountStatuses[data.accountId] = { ...status, status: 'ok', message: 'Letzter Upload erfolgreich', lastSuccessAt: new Date().toISOString() };
  } else if (data.status === 'error' && data.isMegaStageError !== true) {
    accountStatuses[data.accountId] = { ...status, status: 'error', message: data.error || 'Letzter Upload fehlgeschlagen', lastFailureAt: new Date().toISOString() };
  } else return;
  if (!pending) return updateAccountCard(data.accountId);
  if (!pending.accounts) pending.accounts = new Set();
  pending.accounts.add(data.accountId);
}

function handleProgress(data, pending) {
  try {
    if (!data || typeof data !== 'object') return;
    _handleProgressImpl(data, pending);
  } catch (err) {
    _reportProgressError(err);
  }
}

function _handleProgressImpl(data, pending) {
  if ((data.uploadId && _deletedJobIds.has(data.uploadId)) || (data.jobId && _deletedJobIds.has(data.jobId))) {
    return;
  }
  let job = data.jobId ? _jobIndexById.get(data.jobId) : null;
  if (!job && data.uploadId) job = _jobIndexByUploadId.get(data.uploadId);
  if (!job && !data.jobId) {
    job = queueJobs.find(j =>
      j.fileName === data.fileName && j.hoster === data.hoster && j.status === 'queued'
    ) || queueJobs.find(j =>
      j.fileName === data.fileName && j.hoster === data.hoster && j.status === 'preview'
    );
    if (job && data.uploadId) {
      job.uploadId = data.uploadId;
      _jobIndexByUploadId.set(data.uploadId, job);
    }
  }
  let isNewJob = false;
  if (!job) {
    if (data.jobId && _deletedJobIds.has(data.jobId)) {
      return;
    }
    job = {
      id: data.jobId || data.uploadId || `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      uploadId: data.uploadId,
      file: '', fileName: data.fileName, hoster: data.hoster,
      status: data.status, bytesUploaded: 0, bytesTotal: data.bytesTotal || 0,
      speedKbs: 0, elapsed: 0, remaining: 0,
      error: null, result: null, attempt: 0, maxAttempts: 0, link: ''
    };
    queueJobs.push(job);
    indexJob(job);
    isNewJob = true;
  }

  if (job.status === 'done' || job.status === 'skipped') return;
  if (job.status === 'aborted' && (
    (data.uploadId && job.uploadId && data.uploadId === job.uploadId)
    || !['done', 'skipped', 'error', 'aborted'].includes(data.status)
  )) return;

  const prevStatus = job.status;
  const prevMegaPhase = job.megaPhase || null;
  const prevAutomationPaused = job.automationPaused === true;
  const prevPersistedStatus = prevAutomationPaused
    ? 'queued'
    : ((prevStatus === 'done' || prevStatus === 'error' || prevStatus === 'skipped') ? prevStatus : 'preview');
  const prevBytesTotal = job.bytesTotal || 0;
  let persistableChanged = isNewJob;

  job.status = data.status;
  if (data.status === 'aborted' && data.error === 'Warteschlange angehalten') job.automationPaused = true;
  else if (data.status !== 'queued') delete job.automationPaused;
  const nextAutomationPaused = job.automationPaused === true;
  const nextPersistedStatus = nextAutomationPaused
    ? 'queued'
    : ((job.status === 'done' || job.status === 'error' || job.status === 'skipped') ? job.status : 'preview');
  if (nextAutomationPaused !== prevAutomationPaused || nextPersistedStatus !== prevPersistedStatus) {
    persistableChanged = true;
  }
  if (data.status !== 'preview') job.interrupted = false;
  job.bytesUploaded = data.bytesUploaded || 0;
  const nextBytesTotal = data.bytesTotal || job.bytesTotal;
  if (nextBytesTotal !== prevBytesTotal) {
    job.bytesTotal = nextBytesTotal;
    persistableChanged = true;
  }
  if (job.bytesTotal > 0 && !_sessionTrackedJobs.has(job.id)) {
    _sessionTotalBytes += job.bytesTotal;
    _sessionTrackedJobs.add(job.id);
  }
  job.speedKbs = data.speedKbs || 0;
  job.elapsed = data.elapsed || 0;
  job.remaining = data.remaining || 0;
  job.error = data.error || null;
  job.failureDetails = data.failureDetails || job.failureDetails || null;
  job.result = data.result || job.result;
  job.attempt = data.attempt || 0;
  job.maxAttempts = data.maxAttempts || 0;
  job.progress = data.progress || 0;
  job.statusDetail = data.statusDetail || null;
  const incomingMegaPhase = typeof data.megaPhase === 'string' && data.megaPhase ? data.megaPhase : null;
  const isMegaQueuedPhase = data.status === 'queued' && (
    incomingMegaPhase === 'queued'
    || incomingMegaPhase === 'staged-ready'
    || incomingMegaPhase === 'starting'
    || data.megaStage === 'queued'
    || data.megaStage === 'staged-ready'
  );
  const isActiveMegaProgress = isMegaQueuedPhase || (
    (data.status === 'uploading' || data.status === 'getting-server')
    && data.megaPhase !== null
    && (Boolean(incomingMegaPhase) || Boolean(data.megaStage) || Boolean(data.megaMode) || _isMegaStatusDetail(data.statusDetail))
  );
  if (isActiveMegaProgress) {
    delete job._megaPreferRightWhileQueued;
    if (incomingMegaPhase) job.megaPhase = incomingMegaPhase;
    else delete job.megaPhase;
    if (typeof data.megaStage === 'string') job.megaStage = data.megaStage;
    else delete job.megaStage;
    if (typeof data.megaMode === 'string') job.megaMode = data.megaMode;
    else delete job.megaMode;
    if (data.megaPct !== undefined && data.megaPct !== null && Number.isFinite(Number(data.megaPct))) {
      job.megaPct = Math.min(100, Math.max(0, Number(data.megaPct)));
    } else {
      delete job.megaPct;
    }
    const megaDlBytes = Number(data.megaDownloadedBytes);
    if (Number.isFinite(megaDlBytes) && megaDlBytes >= 0) job.megaDownloadedBytes = Math.round(megaDlBytes);
    else delete job.megaDownloadedBytes;
    if (typeof data.megaWaitReason === 'string' && data.megaWaitReason) job.megaWaitReason = data.megaWaitReason;
    else delete job.megaWaitReason;
    const poolReady = data.proxyPoolReady ?? data.megaPoolHealthy ?? data.activeProxies;
    if (typeof poolReady === 'number' && Number.isFinite(poolReady)) {
      job.proxyPoolReady = poolReady;
      job.activeProxies = poolReady;
    } else {
      delete job.proxyPoolReady;
      delete job.activeProxies;
    }
    const megaBps = Number(data.megaSpeedBytesPerSec ?? data.megaSpeedBps);
    if (Number.isFinite(megaBps) && megaBps >= 0) job.megaSpeedBytesPerSec = megaBps;
    else delete job.megaSpeedBytesPerSec;
    const directSlots = data.directSlots ?? data.megaDirectSlots;
    if (typeof directSlots === 'number' && Number.isFinite(directSlots)) job.directSlots = directSlots;
    else delete job.directSlots;
    const proxySlots = data.proxySlots ?? data.megaProxySlots;
    if (typeof proxySlots === 'number' && Number.isFinite(proxySlots)) job.proxySlots = proxySlots;
    else delete job.proxySlots;
    if (typeof data.distinctProxiesUsed === 'number' && Number.isFinite(data.distinctProxiesUsed)) {
      job.distinctProxiesUsed = data.distinctProxiesUsed;
    } else {
      delete job.distinctProxiesUsed;
    }
    if (typeof data.megaStageLeader === 'boolean') job.megaStageLeader = data.megaStageLeader;
    else delete job.megaStageLeader;
    if (data.proxyAuthWarning === true) job.proxyAuthWarning = true;
    else delete job.proxyAuthWarning;
    if (incomingMegaPhase === 'queued' || incomingMegaPhase === 'staged-ready') {
      job.speedKbs = 0;
    }
  } else {
    _clearJobMegaRuntimeFields(job);
  }
  if (data.status === 'error') {
    if (data.isMegaStageError === true) job.isMegaStageError = true;
    else if (data.isMegaStageError === false) job.isMegaStageError = false;
  } else {
    delete job.isMegaStageError;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'remoteJobMeta')) {
    const nextRemoteResume = data.remoteJobMeta || null;
    if (JSON.stringify(job.remoteResume || null) !== JSON.stringify(nextRemoteResume)) {
      persistableChanged = true;
    }
    job.remoteResume = nextRemoteResume;
  }
  if (data.accountId) job.accountId = data.accountId;
  _recordProgressAccount(data, pending);
  if (data.uploadId) {
    job.uploadId = data.uploadId;
    _jobIndexByUploadId.set(data.uploadId, job);
  }
  _touchJobRev(job);

  maybeAddSessionFile(job);

  if (job.status === 'done' && !_sessionDoneJobs.has(job.id)) {
    _sessionUploadedBytes += job.bytesTotal || 0;
    _sessionDoneJobs.add(job.id);
  }

  if (job.status === 'done') {
    delete job.autoRetryRoundsUsed;
    delete job.autoRetryExhausted;
    if (pending && window.SourceCleanupPolicy?.createCompletionBatch) {
      if (!pending.markCompleted) pending.markCompleted = window.SourceCleanupPolicy.createCompletionBatch('win32');
      pending.markCompleted(queueJobs, job);
    } else if (window.SourceCleanupPolicy) {
      window.SourceCleanupPolicy.markCompleted(queueJobs, job, 'win32');
    }
    _completedUploadKeys.add(`${job.file}|${job.hoster}`);
    recordSessionAutomationCompletion(job);
  }

  if (job.status === 'done' && config.globalSettings && config.globalSettings.removeFromQueueOnDone) {
    removeJobFromIndex(job, true);
    selectedJobIds.delete(job.id);
    if (_doneRemovalCoalescer) {
      _doneRemovalCoalescer.add(job.id);
    } else {
      queueJobs = queueJobs.filter(j => j !== job);
    }
  }

  const nextMegaPhase = job.megaPhase || null;
  if (
    (data.status === 'uploading' && prevMegaPhase === nextMegaPhase)
    || (data.status === 'getting-server' && prevStatus === 'getting-server' && prevMegaPhase === nextMegaPhase)
    || (data.status === 'queued' && prevStatus === 'queued' && prevMegaPhase === nextMegaPhase)
  ) {
    const progressOnly = !persistableChanged && prevStatus === 'uploading' && data.status === 'uploading'
      && (job.megaPhase === 'downloading' || (!isActiveMegaProgress && job.sourceType !== 'mega'));
    scheduleThrottledUIUpdate(progressOnly ? job : null);
  } else {
    scheduleStatusChangeUpdate();
  }
  if (persistableChanged || data.status === 'done' || data.status === 'error' || data.status === 'skipped') {
    persistQueueStateSoon();
  }
}

function handleBatchDone(summary) {
  sessionAutomationCompletions.clear();
  invalidateAutomationEvidenceSnapshot();
  uploading = pendingUploadStartCount > 0;
  _syncRendererPerfLoop();
  if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();
  if (Array.isArray(summary?.files) && summary.files.length > 0) _hasCompletedSessionBatch = true;
  const summaryHasAborted = Array.isArray(summary?.files) && summary.files.some(
    file => Array.isArray(file?.results) && file.results.some(res => res?.status === 'aborted')
  );
  applySummaryResults(summary);
  _deletedJobIds.clear();
  if (_sessionTrackedJobs.size > 0 || _sessionDoneJobs.size > 0) {
    const aliveIds = new Set();
    for (const j of queueJobs) aliveIds.add(j.id);
    for (const id of _sessionTrackedJobs) if (!aliveIds.has(id)) _sessionTrackedJobs.delete(id);
    for (const id of _sessionDoneJobs) if (!aliveIds.has(id)) _sessionDoneJobs.delete(id);
  }

  for (const job of queueJobs) {
    if (job.status === 'aborted' && !_inFlightRetryJobIds.has(job.id)) {
      job.status = 'queued';
      job.progress = 0;
      job.bytesUploaded = 0;
      job.speedKbs = 0;
      job.elapsed = 0;
      job.remaining = 0;
      job.error = null;
      job.statusDetail = null;
      _clearJobMegaRuntimeFields(job);
      _touchJobRev(job);
    }
  }

  const removeOnDone = config.globalSettings && config.globalSettings.removeFromQueueOnDone;
  if (removeOnDone) {
    const nextJobs = [];
    for (const job of queueJobs) {
      if (job.status === 'done') {
        removeJobFromIndex(job, true);
        selectedJobIds.delete(job.id);
      } else {
        nextJobs.push(job);
      }
    }
    queueJobs = nextJobs;
  } else {
    const TERMINAL_KEEP_LIMIT = 500;
    const result = window.QueuePrune?.pruneOldestTerminalJobs(queueJobs, TERMINAL_KEEP_LIMIT);
    if (result) {
      for (const j of result.dropped) {
        removeJobFromIndex(j, true);
        selectedJobIds.delete(j.id);
      }
      queueJobs = result.kept;
    }
  }

  syncSelectedFilesFromQueue();
  if (_completedUploadKeys.size > 0 || _suppressedPreviewKeys.size > 0) {
    const activePaths = new Set();
    for (const f of selectedFiles) if (f && f.path) activePaths.add(f.path);
    for (const j of queueJobs) if (j && j.file) activePaths.add(j.file);
    for (const key of [..._completedUploadKeys]) {
      const sep = key.lastIndexOf('|');
      if (sep <= 0 || !activePaths.has(key.slice(0, sep))) _completedUploadKeys.delete(key);
    }
    for (const key of [..._suppressedPreviewKeys]) {
      const sep = key.lastIndexOf('|');
      if (sep <= 0 || !activePaths.has(key.slice(0, sep))) _suppressedPreviewKeys.delete(key);
    }
  }
  updateQueueActionButtons();
  renderQueueTable();
  renderRecentUploadsPanel();
  syncDataActionState();
  _historyDirty = true;
  if (_isHistoryTabActive()) loadHistory();

  if (queueJobs.some((job) => !['done', 'skipped'].includes(job.status))) persistQueueStateSoon(true);
  else clearPersistedQueueStateSoon();

  if (pendingUploadStartCount === 0) {
    lastUploadStats = { state: 'idle', globalSpeedKbs: 0, totalBytes: lastUploadStats.totalBytes, elapsed: lastUploadStats.elapsed, activeJobs: 0, megaStage: null };
    if (statsRunTimer) {
      clearInterval(statsRunTimer);
      statsRunTimer = null;
    }
    statsStartTime = 0;
  }
  updateStatusBar();
  updateMegaStageStrip();
  _refreshSessionFailedSnapshot();
  const manualAbort = _batchManuallyAborted;
  _batchManuallyAborted = false;
  if (pendingUploadStartCount === 0 && !manualAbort && !summaryHasAborted && createAutomationStatusSnapshot().paused !== true) {
    _scheduleAutoRetryIfNeeded();
  }
}

let _sessionFailedKeys = new Set();
let _sessionFailedAccountStates = new Map();
let _sessionFailedRevision = -1;
let _sessionFailedRefreshPending = false;

const _autoRetryState = { round: 0, timer: null };
function _cancelAutoRetry(resetRound) {
  if (_autoRetryState.timer) { clearTimeout(_autoRetryState.timer); _autoRetryState.timer = null; }
  if (resetRound) _autoRetryState.round = 0;
}
function _collectAutoRetryableJobs() {
  if (!window.Stats) return [];
  const rounds = getConfiguredAutoRetryRounds();
  if (rounds <= 0) return [];
  return queueJobs.filter(j => j.status === 'error'
    && !isMissingSourceError(j.error)
    && !window.SourceCleanupPolicy?.isStagedSourceFile(j.file || j.fileName)
    && !isJobAutoRetryExhausted(j)
    && isAutoRetryableErrorCategory(j.error));
}
function _scheduleAutoRetryIfNeeded() {
  if (_batchManuallyAborted || createAutomationStatusSnapshot().paused === true) return;
  const rounds = getConfiguredAutoRetryRounds();
  if (rounds <= 0) return;
  for (const job of queueJobs) {
    if (job.status === 'error' && getJobAutoRetryRoundsUsed(job) >= rounds) {
      job.autoRetryExhausted = true;
    }
  }
  const retryable = _collectAutoRetryableJobs();
  if (retryable.length === 0) { _autoRetryState.round = 0; return; }
  const delayMin = Math.max(1, Math.min(120, Number(config.globalSettings?.autoRetryDelayMin) || 5));
  const minUsed = retryable.reduce((min, j) => Math.min(min, getJobAutoRetryRoundsUsed(j)), rounds);
  const nextRound = Math.min(rounds, minUsed + 1);
  const waitMin = delayMin * nextRound;
  _autoRetryState.round = nextRound;
  showCopyToast(`Auto-Retry Runde ${nextRound}/${rounds}: ${_formatUiInteger(retryable.length)} transiente Fehler werden in ${waitMin} min neu versucht.`, 10000);
  _autoRetryState.timer = setTimeout(async () => {
    _autoRetryState.timer = null;
    if (uploading || _uploadStartInFlight || pendingUploadStartCount > 0) return;
    if (_batchManuallyAborted || createAutomationStatusSnapshot().paused === true) return;
    if (await isAutomationPaused()) return;
    if (uploading || _uploadStartInFlight || pendingUploadStartCount > 0) return;
    const jobs = _collectAutoRetryableJobs();
    if (jobs.length === 0) { _autoRetryState.round = 0; return; }
    await startSelectedUpload(jobs, { silentAlert: true, _autoRetry: true });
  }, waitMin * 60_000);
}
async function _refreshSessionFailedSnapshot() {
  if (!window.api || !window.api.getSessionFailedAccounts) return;
  try {
    if (window.api.getSessionFailedAccountStates) {
      _applySessionFailedSnapshot(await window.api.getSessionFailedAccountStates());
    } else {
      const keys = await window.api.getSessionFailedAccounts();
      _applySessionFailedSnapshot(Array.isArray(keys) ? keys : []);
    }
  } catch { /* ignore */ }
}

function _applySessionFailedSnapshot(snapshot) {
  const revision = Number(snapshot?.revision);
  if (Number.isFinite(revision) && revision < _sessionFailedRevision) return;
  if (Number.isFinite(revision)) _sessionFailedRevision = revision;
  const source = Array.isArray(snapshot) ? snapshot : snapshot?.accounts;
  const next = new Map();
  for (const value of Array.isArray(source) ? source : []) {
    if (typeof value === 'string') {
      next.set(value, { key: value, mode: 'manual', pausedUntil: null });
      continue;
    }
    if (!value || typeof value !== 'object' || !value.hoster || !value.accountId) continue;
    const key = `${value.hoster}:${value.accountId}`;
    const normalizedMode = value.mode === 'storage-exhausted'
      ? 'storage-exhausted'
      : (value.mode === 'manual' ? 'manual' : 'cooldown');
    next.set(key, {
      key,
      hoster: value.hoster,
      accountId: value.accountId,
      mode: normalizedMode,
      pausedUntil: normalizedMode === 'cooldown' ? Number(value.pausedUntil) : null,
      failures: Number(value.failures) || 1
    });
  }
  if (snapshot?.cause === 'expired') {
    for (const [key, record] of _sessionFailedAccountStates) {
      if (next.has(key) || record.mode !== 'cooldown') continue;
      showCopyToast(`${getHosterLabel(record.hoster)}: ${localizeUiText('Account automatisch wieder aktiv')}`);
    }
  }
  if (snapshot?.cause === 'storage-rechecked') {
    const recovered = [..._sessionFailedAccountStates.values()].filter(record => !next.has(record.key) && record.mode === 'storage-exhausted');
    for (const record of recovered) {
      showCopyToast(`${getHosterLabel(record.hoster)}: ${localizeUiText('Account automatisch wieder aktiv')}`);
    }
    if (recovered.length > 0) runHealthCheck('storage', recovered.map(({ hoster, accountId }) => ({ hoster, accountId }))).catch(() => {});
  }
  _sessionFailedAccountStates = next;
  _sessionFailedKeys = new Set(next.keys());
  _sessionFailedRefreshPending = false;
  renderAccounts();
}

function _accountPauseText(record, now = Date.now()) {
  const presentation = window.AccountStatus.getAccountPausePresentation(record, now);
  if (presentation.mode === 'storage-exhausted') return localizeUiText('Speicher voll - pausiert');
  if (presentation.mode === 'manual') return localizeUiText('Pausiert - Aktion nötig');
  return `${localizeUiText('Pausiert - noch')} ${window.AccountStatus.formatAccountPauseRemaining(presentation.remainingSeconds)}`;
}

function _updateAccountPauseCountdowns() {
  if (_sessionFailedAccountStates.size === 0) return;
  let expired = false;
  const now = Date.now();
  for (const element of document.querySelectorAll('[data-account-pause-key]')) {
    const record = _sessionFailedAccountStates.get(element.dataset.accountPauseKey);
    if (!record) continue;
    const presentation = window.AccountStatus.getAccountPausePresentation(record, now);
    if (presentation.expired) expired = true;
    element.textContent = _accountPauseText(record, now);
  }
  if (expired && !_sessionFailedRefreshPending) {
    _sessionFailedRefreshPending = true;
    _refreshSessionFailedSnapshot().finally(() => { _sessionFailedRefreshPending = false; });
  }
}

function handleStats(data) {
  try {
    if (!data || typeof data !== 'object') return;
    _handleStatsImpl(data);
  } catch (err) {
    if (window.api && window.api.debugLog) window.api.debugLog(`handleStats error: ${err && err.stack ? err.stack : err}`);
  }
}
function _handleStatsImpl(data) {
  lastUploadStats = {
    state: data.state || 'idle',
    globalSpeedKbs: data.globalSpeedKbs || 0,
    totalBytes: data.totalBytes || 0,
    elapsed: data.elapsed || 0,
    activeJobs: data.activeJobs || 0,
    megaStage: data.megaStage && typeof data.megaStage === 'object' ? data.megaStage : null
  };
  _scheduleUiFlush({ stats: true }, false);
  if (typeof _syncUploadSpeedSparklineTimer === 'function') _syncUploadSpeedSparklineTimer();

  if (data.state === 'uploading' && (data.activeJobs || 0) > 0) {
    _maybeLogRendererPerf(data.activeJobs);
  } else {
    _resetRendererPerf();
  }

  if (data.state === 'uploading' || data.state === 'stopping') {
    if (!statsStartTime) {
      statsStartTime = Date.now();
      statsRunTimer = setInterval(() => {
        const statsTab = document.getElementById('statsTab');
        if (!statsTab || !statsTab.classList.contains('active')) return;
        const el = document.getElementById('statRunTime');
        if (el) el.textContent = formatDuration(Math.round((Date.now() - statsStartTime) / 1000));
      }, 1000);
    }
  } else if (data.state === 'idle') {
    if (statsRunTimer) clearInterval(statsRunTimer);
    statsRunTimer = null;
    statsStartTime = 0;
  }
}

// --- Per-job log modal ---
function _sanitizeFailureClipboardValue(value, limit = 320) {
  let text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]');
  text = text.replace(/((?:api[_-]?key|token|password|cookie|authorization|session)\s*[:=]\s*)[^,;\s}"']+/gi, '$1[redacted]');
  return text.slice(0, limit);
}

function formatFailureDetailsForClipboard(job) {
  if (!job || job.status !== 'error') return '';
  const english = getUiLocale() === 'en-US';
  const details = job.failureDetails && typeof job.failureDetails === 'object' ? job.failureDetails : {};
  const labels = english
    ? { file: 'File', host: 'Host', account: 'Account', attempt: 'Attempt', error: 'Error', http: 'HTTP status', contentType: 'Content type', response: 'Response excerpt' }
    : { file: 'Datei', host: 'Hoster', account: 'Account', attempt: 'Versuch', error: 'Fehler', http: 'HTTP-Status', contentType: 'Inhaltstyp', response: 'Antwortauszug' };
  const account = getAccountLabel(job) || _sanitizeFailureClipboardValue(job.accountId, 80) || '–';
  return [
    `${labels.file}: ${_sanitizeFailureClipboardValue(job.fileName || job.file, 260) || '–'}`,
    `${labels.host}: ${_sanitizeFailureClipboardValue(job.hoster, 120) || '–'}`,
    `${labels.account}: ${account}`,
    `${labels.attempt}: ${Math.max(0, Number(job.attempt) || 0)} / ${Math.max(0, Number(job.maxAttempts) || 0)}`,
    `${labels.error}: ${_sanitizeFailureClipboardValue(job.error, 400) || '–'}`,
    details.httpStatus ? `${labels.http}: ${details.httpStatus}` : '',
    details.contentType ? `${labels.contentType}: ${_sanitizeFailureClipboardValue(details.contentType, 120)}` : '',
    details.responseSnippet ? `${labels.response}: ${_sanitizeFailureClipboardValue(details.responseSnippet, 320)}` : ''
  ].filter(Boolean).join('\n');
}

async function copyFailureDetails(jobId) {
  const job = _jobIndexById.get(jobId);
  const text = formatFailureDetailsForClipboard(job);
  if (!text) return;
  await _copyTextWithToast(text, localizeUiText('Fehlerdetails kopiert'));
}

async function showJobLogModal() {
  const selectedJobs = _getVisibleSelectedQueueJobs();
  if (selectedJobs.length === 0) return;
  const job = selectedJobs[0];
  const jobId = job.id;
  const modal = document.getElementById('jobLogModal');
  const titleEl = document.getElementById('jobLogTitle');
  const bodyEl = document.getElementById('jobLogBody');
  if (!modal || !titleEl || !bodyEl) return;

  const requestGen = ++_jobLogRequestGen;
  titleEl.textContent = job && job.fileName ? `Log · ${job.fileName}` : 'Upload-Log';
  bodyEl.textContent = 'Lade…';
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  _pushModalFocus(modal, {
    initialFocus: document.getElementById('copyJobLogBtn') || document.getElementById('closeJobLogBtn2'),
    syncFocus: true
  });

  let entries = [];
  try { entries = await window.api.getJobLog(jobId); } catch {}
  if (requestGen !== _jobLogRequestGen || modal.style.display === 'none') return;

  if (!Array.isArray(entries) || entries.length === 0) {
    bodyEl.textContent = 'Keine Log-Einträge für diesen Job (entweder noch nichts passiert oder aus vorherigem Batch und schon geräumt).';
    return;
  }

  const fmt = (e) => {
    const t = new Date(e.ts || Date.now()).toLocaleTimeString(getUiLocale(), { hour12: false }) + '.' +
      String((e.ts || 0) % 1000).padStart(3, '0');
    if (e.kind === 'progress') {
      const attempt = e.attempt ? ` (${e.attempt}/${e.maxAttempts || '?'})` : '';
      const acc = e.accountId ? ` acc=${e.accountId.slice(0, 32)}` : '';
      const err = e.error ? `\n    → ${e.error}` : '';
      return `[${t}] status=${e.status}${attempt}${acc}${err}`;
    }
    const rest = Object.entries(e)
      .filter(([k]) => !['ts', 'kind', 'event', 'jobId'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    return `[${t}] [${e.event}] ${rest}`;
  };
  const details = job.failureDetails && typeof job.failureDetails === 'object'
    ? Object.entries(job.failureDetails).map(([key, value]) => `${key}: ${value}`).join('\n')
    : '';
  const summary = [
    `Hoster: ${job.hoster || '–'}`,
    `Account: ${getAccountLabel(job) || job.accountId || '–'}`,
    `Versuch: ${job.attempt || '–'} / ${job.maxAttempts || '–'}`,
    job.error ? `Fehler: ${job.error}` : '',
    details ? `Diagnose:\n${details}` : ''
  ].filter(Boolean).join('\n');
  bodyEl.textContent = `${summary}\n\n${entries.map(fmt).join('\n')}`;
}

function hideJobLogModal() {
  _jobLogRequestGen++;
  const m = document.getElementById('jobLogModal');
  if (m) {
    m.style.display = 'none';
    m.setAttribute('aria-hidden', 'true');
    _popModalFocus(m);
  }
}

async function copyJobLogToClipboard() {
  const body = document.getElementById('jobLogBody');
  if (!body || !body.textContent) return;
  await _copyTextWithToast(body.textContent, 'Log in Zwischenablage');
}

async function retrySelectedJobs(explicitJobs = null) {
  if (_uploadStartInFlight) {
    showCopyToast('Ein Upload-Start läuft bereits - bitte kurz warten.', 3500, 'warning');
    return { ok: false, error: 'Upload-Start läuft bereits.' };
  }
  let retryJobs;
  if (Array.isArray(explicitJobs)) {
    retryJobs = explicitJobs.filter(j => j && ['error', 'done', 'aborted', 'skipped'].includes(j.status));
  } else {
    _normalizeQueueSelectionToVisible();
    retryJobs = queueJobs.filter(j => selectedJobIds.has(j.id) && ['error', 'done', 'aborted', 'skipped'].includes(j.status));
  }
  if (retryJobs.length === 0) return { ok: false, error: 'Keine wiederholbaren Jobs ausgewählt.' };

  const previousSelection = new Set(selectedJobIds);
  const previousAnchor = selectionAnchorJobId;
  const rollbackStates = captureUploadJobStates(retryJobs);
  const existingFilePaths = new Set();
  for (const f of selectedFiles) existingFilePaths.add(f.path);

  const removedCompletedKeys = [];
  const removedSuppressedKeys = [];
  const addedSelectedFilePaths = new Set();
  const remintedJobIds = [];
  for (const j of retryJobs) {
    if (j.uploadId) {
      _jobIndexByUploadId.delete(j.uploadId);
      _deletedJobIds.add(j.uploadId);
    }
    if (uploading && j.status === 'aborted') {
      const prevId = j.id;
      const nextId = `retry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      _jobIndexById.delete(prevId);
      _deletedJobIds.add(prevId);
      j.id = nextId;
      _jobIndexById.set(nextId, j);
      _queueStructureRev++;
      remintedJobIds.push([j, prevId, nextId]);
    }
    const preferRight = _shouldPreferRightOnRetry(j);
    j.status = 'queued';
    j.error = null;
    j.result = null;
    j.bytesUploaded = 0;
    j.speedKbs = 0;
    j.elapsed = 0;
    j.remaining = 0;
    j.progress = 0;
    j.uploadId = null;
    j.statusDetail = null;
    j.accountId = null;
    j.failureDetails = null;
    j.attempt = 0;
    j.maxAttempts = 0;
    j.remoteResume = null;
    delete j.autoRetryRoundsUsed;
    delete j.autoRetryExhausted;
    _clearJobMegaRuntimeFields(j);
    if (preferRight) j._megaPreferRightWhileQueued = true;
    _touchJobRev(j);
    if (j.file && j.sourceType !== 'mega' && !String(j.file).startsWith('mega://') && !existingFilePaths.has(j.file)) {
      selectedFiles.push({ path: j.file, name: j.fileName, size: j.bytesTotal });
      existingFilePaths.add(j.file);
      addedSelectedFilePaths.add(j.file);
    }
    if (j.file && j.hoster) {
      const key = `${j.file}|${j.hoster}`;
      if (_completedUploadKeys.delete(key)) removedCompletedKeys.push(key);
      if (_suppressedPreviewKeys.delete(key)) removedSuppressedKeys.push(key);
    }
  }
  _markInFlightRetryJobs(retryJobs);
  try {
    selectedJobIds.clear();
    retryJobs.forEach(j => selectedJobIds.add(j.id));
    selectionAnchorJobId = retryJobs[0]?.id || null;
    const startResult = await startSelectedUpload(retryJobs);
    if (!startResult || startResult.ok !== true) {
      const toRestore = retryJobs.filter(j => j.status !== 'skipped');
      const toRestoreSet = new Set(toRestore);
      for (const [job, prevId, nextId] of remintedJobIds) {
        if (!toRestoreSet.has(job)) continue;
        _jobIndexById.delete(nextId);
        _deletedJobIds.delete(prevId);
        job.id = prevId;
        _jobIndexById.set(prevId, job);
        _queueStructureRev++;
      }
      restoreUploadJobStates(rollbackStates, toRestore);
      for (const j of toRestore) {
        if (j.uploadId) {
          _deletedJobIds.delete(j.uploadId);
          _jobIndexByUploadId.set(j.uploadId, j);
        }
      }
      if (addedSelectedFilePaths.size > 0) {
        selectedFiles = selectedFiles.filter(f => !addedSelectedFilePaths.has(f.path));
      }
      for (const key of removedCompletedKeys) _completedUploadKeys.add(key);
      for (const key of removedSuppressedKeys) _suppressedPreviewKeys.add(key);
      selectedJobIds.clear();
      for (const id of previousSelection) selectedJobIds.add(id);
      selectionAnchorJobId = previousAnchor;
      renderQueueTable();
      updateQueueActionButtons();
      updateStatusBar();
    }
    persistQueueStateSoon();
    return startResult || { ok: false };
  } finally {
    _releaseInFlightRetryJobs(retryJobs);
  }
}

async function abortSelectedJobs() {
  _normalizeQueueSelectionToVisible();
  const targetJobs = queueJobs.filter(job => selectedJobIds.has(job.id));
  const activeJobs = targetJobs.filter(job => ['queued', 'getting-server', 'uploading', 'retrying'].includes(job.status));
  const previewJobs = targetJobs.filter(job => job.status === 'preview');
  const activeJobIds = activeJobs.map(job => job.id);

  if (activeJobIds.length > 0) {
    try {
      await window.api.cancelSelectedJobs(activeJobIds);
    } catch (err) {
      showCopyToast(`Fehler: ${err?.message || err}`, 6000, 'error');
      return;
    }
  }

  for (const job of [...previewJobs, ...activeJobs]) {
    const wasPreview = job.status === 'preview';
    job.status = 'aborted';
    job.error = 'Abgebrochen';
    job.progress = 0;
    if (wasPreview) job.uploadId = null;
    job.statusDetail = null;
    _clearJobMegaRuntimeFields(job);
    _touchJobRev(job);
  }

  selectedJobIds.clear();
  selectionAnchorJobId = null;
  syncSelectedFilesFromQueue();
  renderQueueTable();
  updateQueueActionButtons();
  updateStatusBar();
  persistQueueStateSoon(true);
}

async function abortAllUploads() {
  if (!uploading) return;
  if (!await showAppConfirm({ title: 'Alle Uploads abbrechen?', message: 'Alle laufenden Uploads werden abgebrochen und in die Warteschlange zurückgesetzt.', confirmText: 'Alle abbrechen', danger: true })) return;
  await cancelUpload();
}

function moveSelectedJobs(direction) {
  _normalizeQueueSelectionToVisible();
  if (uploading || selectedJobIds.size === 0) return;

  const jobs = queueSortState.key ? sortQueueJobs(queueJobs) : queueJobs.slice();
  const visibleIds = new Set(_getVisibleQueueJobs().map(job => job.id));
  const visibleIndices = [];
  for (let i = 0; i < jobs.length; i++) {
    if (visibleIds.has(jobs[i].id)) visibleIndices.push(i);
  }

  if (direction === 'top') {
    queueJobs = jobs.filter((job) => selectedJobIds.has(job.id)).concat(jobs.filter((job) => !selectedJobIds.has(job.id)));
  } else if (direction === 'bottom') {
    queueJobs = jobs.filter((job) => !selectedJobIds.has(job.id)).concat(jobs.filter((job) => selectedJobIds.has(job.id)));
  } else if (direction === 'up') {
    for (let k = 1; k < visibleIndices.length; k++) {
      const curIdx = visibleIndices[k];
      const prevIdx = visibleIndices[k - 1];
      if (selectedJobIds.has(jobs[curIdx].id) && !selectedJobIds.has(jobs[prevIdx].id)) {
        [jobs[prevIdx], jobs[curIdx]] = [jobs[curIdx], jobs[prevIdx]];
      }
    }
    queueJobs = jobs;
  } else if (direction === 'down') {
    for (let k = visibleIndices.length - 2; k >= 0; k--) {
      const curIdx = visibleIndices[k];
      const nextIdx = visibleIndices[k + 1];
      if (selectedJobIds.has(jobs[curIdx].id) && !selectedJobIds.has(jobs[nextIdx].id)) {
        [jobs[curIdx], jobs[nextIdx]] = [jobs[nextIdx], jobs[curIdx]];
      }
    }
    queueJobs = jobs;
  }

  queueSortState.key = null;
  _queueFilterCache = { filter: '', source: null, result: [] };
  _queueSortCache = { sig: '', result: [], jobsRef: null };
  _dynamicSortCache.clear();
  _invalidateVirtualWindow();
  rebuildJobIndex();
  syncSelectedFilesFromQueue();
  renderQueueTable();
  updateQueueActionButtons();
  updateStatusBar();
  persistQueueStateSoon(true);
}

function syncSelectedFilesFromQueue() {
  const fileMap = new Map();
  queueJobs
    .filter((job) => job.sourceType !== 'mega' && !String(job.file || '').startsWith('mega://') && job.automationAdmission !== true && job.mcpAdmission !== true && !['done', 'skipped', 'aborted'].includes(job.status))
    .forEach((job) => {
      if (!job.file || fileMap.has(job.file)) return;
      fileMap.set(job.file, {
        path: job.file,
        name: job.fileName,
        size: job.sourceSize ?? job.automationSize ?? job.bytesTotal ?? 0,
        fileIdentity: job.sourceFileIdentity,
        mtimeMs: job.sourceMtimeMs ?? job.automationMtimeMs ?? null
      });
    });
  selectedFiles = Array.from(fileMap.values());
}

// Cap recent-files panel growth so a multi-thousand-job session doesn't
// turn every renderRecentUploadsPanel call into a multi-MB innerHTML write.
const SESSION_FILES_CAP = 2000;

function maybeAddSessionFile(job) {
  if (!job) return;

  if (job.status === 'done' && job.result) {
    const link = job.result.download_url || job.result.embed_url || '';
    if (!link) return;
    const dedupKey = `${link}\u0001${job.fileName}\u0001${job.hoster}`;
    if (!_sessionFileKeys.has(dedupKey)) {
      _sessionFileKeys.add(dedupKey);
      const dt = formatDateTime(new Date());
      sessionFilesData.push({
        date: dt.text,
        dateTs: dt.ts,
        filename: job.fileName || '',
        host: job.hoster || '',
        link,
        isError: false,
        order: _recentSeqCounter++
      });
      _recentDataVersion++;
      _sessionDoneCount++;
      _recentPendingAppends++;
      // Drop oldest entries past the cap to keep render cost bounded.
      // Without this, sessionFilesData grows unbounded across the session
      // and every renderRecentUploadsPanel call becomes a megabyte-sized
      if (sessionFilesData.length > SESSION_FILES_CAP) {
        const drop = sessionFilesData.length - SESSION_FILES_CAP;
        for (let i = 0; i < drop; i++) {
          const r = sessionFilesData[i];
          _sessionFileKeys.delete(`${r.link}\u0001${r.filename}\u0001${r.host}`);
        }
        sessionFilesData = sessionFilesData.slice(drop);
      }
      // Coalesce rapid successive adds into one render per frame.
      scheduleRecentRender();
    }
  }

}

function applySummaryResults(summary) {
  const files = Array.isArray(summary?.files) ? summary.files : [];
  const summaryBatchGen = pendingUploadStartCount > 0 ? Math.max(0, _rendererBatchGen - 1) : _rendererBatchGen;
  const jobById = new Map();
  const jobByKey = new Map();
  for (const j of queueJobs) {
    if (j.status === 'preview') continue;
    if (j.id && _inFlightRetryJobIds.has(j.id)) continue;
    if (Number.isFinite(j._batchGen) && j._batchGen > summaryBatchGen) continue;
    if (j.id) jobById.set(j.id, j);
    jobByKey.set(`${j.fileName}\u0001${j.hoster}`, j);
  }
  for (const file of files) {
    for (const result of file.results || []) {
      let job = result.jobId ? jobById.get(result.jobId) : null;
      if (!job) {
        const fallbackJob = jobByKey.get(`${file.name}\u0001${result.hoster}`);
        if (fallbackJob && (!result.jobId || !fallbackJob.id)) {
          job = fallbackJob;
        }
      }
      if (!job) continue;
      const prevMegaStageError = job.status === 'error' ? job.isMegaStageError : undefined;
      if (result.status === 'done') {
        job.status = 'done';
        job.result = {
          download_url: result.download_url || null,
          embed_url: result.embed_url || null,
          file_code: result.file_code || null
        };
        job.error = null;
        job.progress = 1;
        job.bytesUploaded = job.bytesTotal || file.size || 0;
        job.failureDetails = null;
        job.statusDetail = null;
        delete job.autoRetryRoundsUsed;
        delete job.autoRetryExhausted;
      } else if (result.status === 'aborted') {
        job.status = 'aborted';
        job.error = result.error || 'Abgebrochen';
        job.statusDetail = null;
      } else if (result.status === 'error') {
        job.status = 'error';
        job.error = result.error || 'Fehlgeschlagen';
        job.failureDetails = result.failureDetails || job.failureDetails || null;
        job.statusDetail = null;
      } else if (result.status === 'skipped') {
        job.status = 'skipped';
        job.error = result.error || 'Übersprungen';
        job.statusDetail = null;
      }
      _clearJobMegaRuntimeFields(job);
      if (result.status === 'error' && typeof prevMegaStageError === 'boolean') {
        job.isMegaStageError = prevMegaStageError;
      }
      _touchJobRev(job);
      maybeAddSessionFile(job);
    }
  }
}

// Single-pass queue stats computation (shared by status bar + stats panel).
// Also tracks inProgressBytes so the status bar doesn't need a second scan.
//
// Memoized within a single tick: back-to-back calls (updateStatusBar +
// updateStatsPanel fire together 4×/sec during upload) share one scan. The
// cache is cleared on microtask so the next tick picks up fresh state.
let _queueStatsCache = null;
function _computeQueueStats() {
  if (_queueStatsCache) return _queueStatsCache;
  _queueStatsCache = window.QueueStats.calculateQueueStats(queueJobs);
  (typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn))(() => { _queueStatsCache = null; });
  return _queueStatsCache;
}

function _setSidebarCount(id, value) {
  const element = document.getElementById(id);
  if (!element) return;
  const text = _formatUiInteger(value);
  if (element.textContent !== text) element.textContent = text;
}

const _sidebarIndicatorTransitionRafs = new WeakMap();
const _observedSidebarNavs = new WeakSet();
let _sidebarNavResizeObserver = null;

function _ensureSidebarNavObserver() {
  if (_sidebarNavResizeObserver || typeof window.ResizeObserver !== 'function') return _sidebarNavResizeObserver;
  _sidebarNavResizeObserver = new window.ResizeObserver((entries) => {
    const navigations = new Set();
    for (const entry of entries) {
      const navigation = entry.target?.closest?.('.view-sidebar-navigation, .settings-navigation');
      if (navigation && navigation.isConnected) navigations.add(navigation);
    }
    for (const navigation of navigations) {
      const activeButton = navigation.querySelector(':scope > .view-sidebar-item.active, .settings-nav-button.active');
      if (activeButton) _syncSidebarIndicator(activeButton, true);
    }
  });
  return _sidebarNavResizeObserver;
}

function _observeSidebarNavigation(navigation) {
  if (!navigation || _observedSidebarNavs.has(navigation)) return;
  const observer = _ensureSidebarNavObserver();
  if (!observer) return;
  _observedSidebarNavs.add(navigation);
  observer.observe(navigation);
  navigation.querySelectorAll(':scope > .view-sidebar-item, .settings-nav-button').forEach((button) => {
    observer.observe(button);
  });
}

function _syncAllActiveSidebarIndicators(immediate = true) {
  document.querySelectorAll('.view.active .view-sidebar-navigation > .view-sidebar-item.active, .view.active .settings-navigation .settings-nav-button.active').forEach((button) => {
    _syncSidebarIndicator(button, immediate);
  });
}

function _syncSidebarIndicator(button, immediate = false) {
  const navigation = button?.closest('.view-sidebar-navigation, .settings-navigation');
  const indicator = navigation?.querySelector(':scope > .view-sidebar-indicator, :scope > .settings-nav-indicator');
  if (!indicator || !button) return;
  _observeSidebarNavigation(navigation);
  let width = 0;
  let height = 0;
  let left = 0;
  let top = 0;
  if (button.offsetParent === navigation) {
    width = button.offsetWidth;
    height = button.offsetHeight;
    left = button.offsetLeft;
    top = button.offsetTop;
  } else {
    const navigationRect = navigation.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    width = buttonRect.width;
    height = buttonRect.height;
    left = buttonRect.left - navigationRect.left - (navigation.clientLeft || 0);
    top = buttonRect.top - navigationRect.top - (navigation.clientTop || 0);
  }
  if (width <= 0 || height <= 0) return;
  const firstPosition = indicator.dataset.ready !== 'true';
  const transform = `translate(${left}px, ${top}px)`;
  if (!firstPosition && indicator.style.width === width + 'px' && indicator.style.height === height + 'px' && indicator.style.transform === transform) return;
  const prevRaf = _sidebarIndicatorTransitionRafs.get(indicator);
  if (prevRaf) {
    window.cancelAnimationFrame(prevRaf);
    _sidebarIndicatorTransitionRafs.delete(indicator);
  }
  if (immediate || firstPosition) indicator.style.transition = 'none';
  indicator.style.width = `${width}px`;
  indicator.style.height = `${height}px`;
  indicator.style.transform = transform;
  if (immediate || firstPosition) {
    const rafId = window.requestAnimationFrame(() => {
      _sidebarIndicatorTransitionRafs.delete(indicator);
      indicator.style.transition = '';
      indicator.dataset.ready = 'true';
    });
    _sidebarIndicatorTransitionRafs.set(indicator, rafId);
  }
}

function _syncSidebarFilterButtons(selector, datasetKey, value) {
  let activeButton = null;
  let selectionChanged = false;
  document.querySelectorAll(selector).forEach(button => {
    const active = button.dataset[datasetKey] === value;
    if (active && !button.classList.contains('active')) selectionChanged = true;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (active) activeButton = button;
  });
  _syncSidebarIndicator(activeButton, !selectionChanged);
}

function setUploadSidebarFilter(value) {
  if (!['all', 'active', 'waiting', 'done', 'error'].includes(value)) return;
  uploadSidebarFilter = value;
  _syncSidebarFilterButtons('[data-upload-sidebar-target]', 'uploadSidebarTarget', value);
  _queueFilterCache = { filter: '', source: null, result: [] };
  _invalidateVirtualWindow();
  const container = document.getElementById('queueContainer');
  if (container) container.scrollTop = 0;
  syncQueueFilterResetAction();
  renderQueueTable();
}

function applyQueueDetailFilters() {
  queueSearchQuery = String(document.getElementById('queueSearchInput')?.value || '').trim().toLocaleLowerCase(getUiLocale());
  queueHosterFilter = String(document.getElementById('queueHosterFilter')?.value || '');
  queueStatusFilter = String(document.getElementById('queueStatusFilter')?.value || '');
  _queueFilterCache = { filter: '', source: null, result: [] };
  _invalidateVirtualWindow();
  syncQueueFilterResetAction();
  renderQueueTable();
}

function _hasActiveQueueFilters() {
  return _activeQueueFilterCount() > 0;
}

function _activeQueueFilterCount() {
  return Number(uploadSidebarFilter !== 'all') + Number(Boolean(queueSearchQuery)) + Number(Boolean(queueHosterFilter)) + Number(Boolean(queueStatusFilter));
}

function syncQueueFilterResetAction() {
  const button = document.getElementById('queueFilterResetBtn');
  const count = document.getElementById('queueActiveFilterCount');
  const activeCount = _activeQueueFilterCount();
  const active = activeCount > 0;
  if (count) {
    count.textContent = String(activeCount);
    count.setAttribute('aria-label', String(activeCount));
    count.classList.toggle('is-active', active);
  }
  if (!button) return;
  button.disabled = !active;
}

function resetQueueFilters() {
  uploadSidebarFilter = 'all';
  queueSearchQuery = '';
  queueHosterFilter = '';
  queueStatusFilter = '';
  const search = document.getElementById('queueSearchInput');
  const hoster = document.getElementById('queueHosterFilter');
  const status = document.getElementById('queueStatusFilter');
  if (search) search.value = '';
  if (hoster) hoster.value = '';
  if (status) status.value = '';
  _syncSidebarFilterButtons('[data-upload-sidebar-target]', 'uploadSidebarTarget', 'all');
  _queueFilterCache = { filter: '', source: null, result: [] };
  _invalidateVirtualWindow();
  const container = document.getElementById('queueContainer');
  if (container) container.scrollTop = 0;
  syncQueueFilterResetAction();
  renderQueueTable();
}

let _cachedEnabledAccountCount = null;
function _invalidateEnabledAccountCount() {
  _cachedEnabledAccountCount = null;
}
function _getEnabledAccountCount() {
  if (_cachedEnabledAccountCount === null) {
    _cachedEnabledAccountCount = getAccountsWithCredsFlat().filter(({ account }) => account.enabled !== false).length;
  }
  return _cachedEnabledAccountCount;
}

function syncQueueHosterFilterOptions() {
  const select = document.getElementById('queueHosterFilter');
  if (!select) return;
  const names = Array.from(_getHosterCounts().keys()).filter(Boolean).sort(_collatorSimple.compare);
  const sig = `${uiLocalizer.getLanguage()}|${names.join('|')}`;
  if (sig === _lastQueueHosterFilterSig) return;
  _lastQueueHosterFilterSig = sig;
  const current = select.value;
  const allLabel = escapeHtml(localizeUiText('Alle Hoster'));
  select.innerHTML = `<option value="">${allLabel}</option>${names.map(name => `<option value="${escapeAttr(name)}">${escapeHtml(getHosterLabel(name))}</option>`).join('')}`;
  select.value = names.includes(current) ? current : '';
  queueHosterFilter = select.value;
  syncQueueFilterResetAction();
}

function updateUploadSidebarSummary(stats = _computeQueueStats()) {
  const active = stats.inProgress;
  const waiting = Math.max(0, stats.remaining - stats.inProgress);
  const accountCount = _getEnabledAccountCount();
  _setSidebarCount('uploadSidebarAllCount', stats.total);
  _setSidebarCount('uploadSidebarActiveCount', active);
  _setSidebarCount('uploadSidebarWaitingCount', waiting);
  _setSidebarCount('uploadSidebarDoneCount', stats.done);
  _setSidebarCount('uploadSidebarErrorCount', stats.errors);
  _setSidebarCount('uploadSidebarAccountsCount', accountCount);
}

function updateAccountSidebarSummary(allAccounts = getAllAccountsFlat()) {
  let ready = 0;
  let warning = 0;
  let error = 0;
  let availableAccounts = 0;
  const hosterCounts = new Map();
  for (const { name, account } of allAccounts) {
    hosterCounts.set(name, (hosterCounts.get(name) || 0) + 1);
    if (account.enabled !== false && accountHasCreds(name, account)) availableAccounts++;
    const category = _getAccountSidebarCategory(name, account);
    if (category === 'ready') ready++;
    else if (category === 'error') error++;
    else warning++;
  }
  _cachedEnabledAccountCount = availableAccounts;
  _setSidebarCount('accountsSidebarAllCount', allAccounts.length);
  _setSidebarCount('accountsSidebarReadyCount', ready);
  _setSidebarCount('accountsSidebarWarningCount', warning);
  _setSidebarCount('accountsSidebarErrorCount', error);
  _setSidebarCount('uploadSidebarAccountsCount', availableAccounts);
  const container = document.getElementById('accountsSidebarHosters');
  if (container) {
    container.replaceChildren(...HOSTERS.filter(name => hosterCounts.has(name)).map(name => {
      const row = document.createElement('div');
      row.className = 'view-sidebar-hoster';
      const dot = document.createElement('span');
      dot.className = 'view-sidebar-hoster-dot';
      const label = document.createElement('span');
      label.className = 'view-sidebar-copy';
      label.textContent = getHosterLabel(name);
      const count = document.createElement('span');
      count.className = 'view-sidebar-badge';
      count.textContent = hosterCounts.get(name).toLocaleString(getUiLocale());
      row.append(dot, label, count);
      return row;
    }));
  }
}

function _getAccountSidebarCategory(name, account) {
  if (account.enabled === false || !accountHasCreds(name, account)) return 'warning';
  const status = (accountStatuses[account.id] && accountStatuses[account.id].status) || 'unchecked';
  if (status === 'ok') return 'ready';
  if (status === 'error') return 'error';
  return 'warning';
}

function _applyAccountSidebarFilter() {
  const entries = new Map(getAllAccountsFlat().map(entry => [entry.account.id, entry]));
  const list = document.getElementById('accountsList');
  let visibleAccounts = 0;
  document.querySelectorAll('#accountsList .account-hoster-group').forEach(group => {
    let matches = 0;
    group.querySelectorAll('.account-card').forEach(card => {
      const entry = entries.get(card.dataset.accountId);
      const visible = !!entry && (accountSidebarFilter === 'all' || _getAccountSidebarCategory(entry.name, entry.account) === accountSidebarFilter);
      card.hidden = !visible;
      if (visible) { matches++; visibleAccounts++; }
    });
    group.hidden = matches === 0;
  });
  let empty = list?.querySelector('.account-filter-empty');
  if (visibleAccounts === 0 && entries.size > 0) {
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state account-filter-empty';
      list.appendChild(empty);
    }
    empty.textContent = localizeUiText('Keine Accounts entsprechen diesem Filter.');
    empty.hidden = false;
  } else if (empty) {
    empty.hidden = true;
  }
}

function setAccountSidebarFilter(value) {
  if (!['all', 'ready', 'warning', 'error'].includes(value)) return;
  accountSidebarFilter = value;
  _syncSidebarFilterButtons('[data-accounts-sidebar-filter]', 'accountsSidebarFilter', value);
  _applyAccountSidebarFilter();
}

function setHistorySidebarFilter(value) {
  if (!['all', 'success', 'error', 'skipped'].includes(value)) return;
  window.UploadStatisticsView?.showHistory();
  historySidebarFilter = value;
  _syncSidebarFilterButtons('[data-history-filter]', 'historyFilter', value);
  if (_historyLoadError) return;
  const container = document.getElementById('historyContainer');
  if (container) {
    container.scrollTop = 0;
    renderHistoryTable(container);
  }
}

function updateHistorySidebarSummary() {
  _setSidebarCount('historySidebarAllCount', historySidebarCounts.total);
  _setSidebarCount('historySidebarSuccessCount', historySidebarCounts.success);
  _setSidebarCount('historySidebarErrorCount', historySidebarCounts.error);
  _setSidebarCount('historySidebarSkippedCount', historySidebarCounts.skipped);
  const retention = document.getElementById('historySidebarRetention');
  const select = document.getElementById('historyRetentionSelect');
  const labels = {
    all: 'Alles behalten',
    '7d': 'Letzte 7 Tage',
    '14d': 'Letzte 14 Tage',
    '30d': 'Letzte 30 Tage',
    '90d': 'Letzte 90 Tage',
    '1000': 'Letzte 1.000 Uploads',
    '100': 'Letzte 100 Uploads'
  };
  if (retention && select) retention.textContent = labels[select.value] || labels.all;
}

function _setUploadTelemetryText(id, value) {
  const element = document.getElementById(id);
  if (!element) return;
  const text = String(value);
  if (element.textContent !== text) element.textContent = text;
  if (element.getAttribute('aria-label') !== text) element.setAttribute('aria-label', text);
}

function _setRollingUploadMetric(id, value) {
  const element = document.getElementById(id);
  if (!element) return;
  const numericValue = Number(value) || 0;
  const nextText = _formatUiInteger(numericValue);
  const compactStr = String(nextText.length > 6);
  const wideStr = String(nextText.length > 9);
  if (element.dataset.compactValue !== compactStr) element.dataset.compactValue = compactStr;
  if (element.dataset.wideValue !== wideStr) element.dataset.wideValue = wideStr;
  const previousValue = Number(element.dataset.numericValue) || 0;
  const previousText = element.getAttribute('aria-label');
  if (previousValue === numericValue) {
    if (previousText !== nextText) {
      element.setAttribute('aria-label', nextText);
      if (previousText !== null) {
        if (element.children.length > 1) {
          element.querySelectorAll(':scope > span').forEach(span => span.getAnimations().forEach(animation => animation.cancel()));
          const settled = document.createElement('span');
          settled.textContent = nextText;
          element.replaceChildren(settled);
        } else if (element.firstElementChild) {
          element.firstElementChild.textContent = nextText;
        } else {
          element.textContent = nextText;
        }
        if (element.dataset.direction !== 'none') element.dataset.direction = 'none';
      }
    }
    return;
  }

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  if (uploading || reducedMotion) {
    element.dataset.numericValue = String(numericValue);
    if (element.dataset.direction !== 'none') element.dataset.direction = 'none';
    if (previousText !== nextText) element.setAttribute('aria-label', nextText);
    if (element.children.length > 1) {
      element.querySelectorAll(':scope > span').forEach(span => span.getAnimations().forEach(animation => animation.cancel()));
      const settled = document.createElement('span');
      settled.textContent = nextText;
      element.replaceChildren(settled);
    } else if (element.firstElementChild) {
      if (element.firstElementChild.textContent !== nextText) element.firstElementChild.textContent = nextText;
    } else {
      if (element.textContent !== nextText) element.textContent = nextText;
    }
    return;
  }

  const direction = numericValue > previousValue ? 'up' : 'down';
  const prevDisplay = previousText || _formatUiInteger(previousValue);
  const outgoing = document.createElement('span');
  const incoming = document.createElement('span');
  outgoing.textContent = prevDisplay;
  incoming.textContent = nextText;
  outgoing.className = 'upload-rolling-outgoing';
  incoming.className = 'upload-rolling-incoming';
  element.querySelectorAll(':scope > span').forEach(span => span.getAnimations().forEach(animation => animation.cancel()));
  element.dataset.numericValue = String(numericValue);
  element.dataset.direction = direction;
  element.setAttribute('aria-label', nextText);
  element.replaceChildren(outgoing, incoming);

  const distance = direction === 'up' ? -1 : 1;
  const options = { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' };
  const outgoingAnimation = outgoing.animate([
    { transform: 'translateY(0)', opacity: 1 },
    { transform: `translateY(${distance * 100}%)`, opacity: 0 }
  ], options);
  const incomingAnimation = incoming.animate([
    { transform: `translateY(${-distance * 100}%)`, opacity: 0 },
    { transform: 'translateY(0)', opacity: 1 }
  ], options);
  Promise.allSettled([outgoingAnimation.finished, incomingAnimation.finished]).then(() => {
    if (!incoming.isConnected || incoming.parentElement !== element) return;
    const settled = document.createElement('span');
    settled.textContent = nextText;
    element.replaceChildren(settled);
    element.dataset.direction = 'none';
  });
}

function getUploadSpeedText(kbs = lastUploadStats.globalSpeedKbs) {
  return !kbs || kbs <= 0 ? '0 B/s' : formatSpeed(kbs);
}

function updateUploadSpeedDisplays() {
  const text = getUploadSpeedText();
  _setUploadTelemetryText('uploadTelemetrySpeed', text);
  _setUploadTelemetryText('uploadSpeedValue', text);
}

let _sparklineCanvasWidth = 0;
let _sparklineCanvasHeight = 0;
let _sparklineStrokeColor = '';
let _sparklineInitialized = false;
let _uploadSpeedTimerIntervalMs = 0;

function _refreshSparklineStrokeColor() {
  _sparklineStrokeColor = window.getComputedStyle(document.documentElement).getPropertyValue('--success').trim() || '#75d39b';
}

function _measureSparklineCanvas(canvas) {
  if (!canvas) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w > 0 && h > 0) {
    _sparklineCanvasWidth = w;
    _sparklineCanvasHeight = h;
  }
}

function _shouldRunSparklineTimer() {
  if (document.hidden) return false;
  if (uploading || megaSpeedBps > 0 || (lastUploadStats.globalSpeedKbs || 0) > 0) return true;
  return uploadSpeedState.history.some(v => v > 0);
}

function _getSparklineIntervalMs() {
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return 1000;
  return 250;
}

function _syncUploadSpeedSparklineTimer() {
  if (!_sparklineInitialized) return;
  const active = _shouldRunSparklineTimer();
  if (active) {
    const desiredInterval = _getSparklineIntervalMs();
    if (uploadSpeedTimer === null) {
      updateUploadSpeedSparkline();
      _uploadSpeedTimerIntervalMs = desiredInterval;
      uploadSpeedTimer = window.setInterval(updateUploadSpeedSparkline, desiredInterval);
    } else if (_uploadSpeedTimerIntervalMs !== desiredInterval) {
      window.clearInterval(uploadSpeedTimer);
      _uploadSpeedTimerIntervalMs = desiredInterval;
      uploadSpeedTimer = window.setInterval(updateUploadSpeedSparkline, desiredInterval);
    }
  } else if (uploadSpeedTimer !== null) {
    window.clearInterval(uploadSpeedTimer);
    uploadSpeedTimer = null;
    _uploadSpeedTimerIntervalMs = 0;
    if (!document.hidden) {
      updateUploadSpeedDisplays();
      drawUploadSpeedSparkline();
    }
  }
}

let _megaSpeedHideTimer = null;

function _applyMegaSpeedSparklineHidden() {
  _megaSpeedHideTimer = null;
  if (!megaSpeedVisible) return;
  megaSpeedVisible = false;
  megaSpeedBps = 0;
  const el = document.getElementById('megaSpeedSparkline');
  if (el) el.hidden = true;
  megaSpeedState = window.SpeedHistory.createInitialSpeedHistoryState();
  _syncUploadSpeedSparklineTimer();
}

function syncMegaSpeedSparkline(visible, speedBps) {
  if (visible) {
    if (_megaSpeedHideTimer !== null) {
      clearTimeout(_megaSpeedHideTimer);
      _megaSpeedHideTimer = null;
    }
    megaSpeedBps = speedBps;
    if (megaSpeedVisible) {
      if (megaSpeedBps > 0 && uploadSpeedTimer === null) _syncUploadSpeedSparklineTimer();
      return;
    }
    megaSpeedVisible = true;
    const el = document.getElementById('megaSpeedSparkline');
    if (el) el.hidden = false;
    megaSpeedState = window.SpeedHistory.createInitialSpeedHistoryState();
    updateMegaSpeedSparkline();
    _syncUploadSpeedSparklineTimer();
    return;
  }
  megaSpeedBps = 0;
  if (!megaSpeedVisible) return;
  if (typeof setTimeout !== 'function') {
    _applyMegaSpeedSparklineHidden();
    return;
  }
  if (_megaSpeedHideTimer === null) {
    _megaSpeedHideTimer = setTimeout(_applyMegaSpeedSparklineHidden, 1000);
  }
}

function updateMegaSpeedSparkline() {
  if (!megaSpeedVisible) return;
  window.SpeedHistory.updateSpeedHistory(megaSpeedState, megaSpeedBps);
  _setUploadTelemetryText('megaSpeedValue', getUploadSpeedText(megaSpeedBps / 1000));
  drawMegaSpeedSparkline();
}

function drawMegaSpeedSparkline() {
  if (!megaSpeedVisible) return;
  const canvas = document.getElementById('megaSpeedCanvas');
  const blue = document.documentElement.dataset.theme === 'light' ? '#186ac9' : '#56adff';
  const size = canvas._chartSize;
  drawSpeedHistory(canvas, size?.width ?? canvas.clientWidth, size?.height ?? canvas.clientHeight, megaSpeedState.history, blue);
}

function drawUploadSpeedSparkline() {
  const canvas = document.getElementById('uploadSpeedCanvas');
  if (!canvas) return;
  if (_sparklineCanvasWidth <= 0 || _sparklineCanvasHeight <= 0) {
    _measureSparklineCanvas(canvas);
  }
  if (!_sparklineStrokeColor) _refreshSparklineStrokeColor();
  drawSpeedHistory(canvas, _sparklineCanvasWidth, _sparklineCanvasHeight, uploadSpeedState.history, _sparklineStrokeColor);
}

function drawSpeedHistory(canvas, width, height, values, color) {
  if (width <= 0 || height <= 0) return;
  const scale = Math.max(1, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * scale);
  const pixelHeight = Math.round(height * scale);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext('2d');
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  if (values.length < 2) return;
  const maximum = Math.max(1, ...values);
  const step = width / Math.max(1, values.length - 1);
  const y = value => height - 2 - (value / maximum) * (height - 4);
  context.beginPath();
  values.forEach((value, index) => {
    const x = index * step;
    if (index === 0) context.moveTo(x, y(value));
    else context.lineTo(x, y(value));
  });
  context.lineTo(width, height);
  context.lineTo(0, height);
  context.closePath();
  const fill = context.createLinearGradient(0, 0, 0, height);
  fill.addColorStop(0, color);
  fill.addColorStop(1, 'transparent');
  context.globalAlpha = 0.22;
  context.fillStyle = fill;
  context.fill();
  context.globalAlpha = 1;
  context.beginPath();
  values.forEach((value, index) => {
    const x = index * step;
    if (index === 0) context.moveTo(x, y(value));
    else context.lineTo(x, y(value));
  });
  context.strokeStyle = color;
  context.lineWidth = 1.5;
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.stroke();
}

function updateUploadSpeedSparkline() {
  if (document.hidden) {
    if (uploadSpeedTimer !== null) {
      window.clearInterval(uploadSpeedTimer);
      uploadSpeedTimer = null;
      _uploadSpeedTimerIntervalMs = 0;
    }
    return;
  }
  const speedKbs = Math.max(0, Number(lastUploadStats.globalSpeedKbs) || 0);
  window.SpeedHistory.updateSpeedHistory(uploadSpeedState, speedKbs * 1000);
  updateMegaSpeedSparkline();
  updateUploadSpeedDisplays();
  drawUploadSpeedSparkline();
  if (uploadSpeedTimer !== null && !_shouldRunSparklineTimer()) {
    window.clearInterval(uploadSpeedTimer);
    uploadSpeedTimer = null;
    _uploadSpeedTimerIntervalMs = 0;
  } else if (uploadSpeedTimer !== null && _uploadSpeedTimerIntervalMs !== _getSparklineIntervalMs()) {
    _syncUploadSpeedSparklineTimer();
  }
}

function initUploadSpeedSparkline() {
  if (_sparklineInitialized) return;
  _sparklineInitialized = true;
  document.querySelector('.upload-speed-baseline')?.remove();
  if (typeof window.ResizeObserver !== 'undefined') {
    new window.ResizeObserver(entries => {
      const { target, contentRect } = entries[0];
      target._chartSize = contentRect;
      drawMegaSpeedSparkline();
    }).observe(document.getElementById('megaSpeedCanvas'));
  }
  _refreshSparklineStrokeColor();
  const canvas = document.getElementById('uploadSpeedCanvas');
  if (canvas) {
    _measureSparklineCanvas(canvas);
    if (typeof window.ResizeObserver !== 'undefined') {
      new window.ResizeObserver(entries => {
        const rect = entries[0]?.contentRect;
        if (rect && rect.width > 0 && rect.height > 0) {
          _sparklineCanvasWidth = rect.width;
          _sparklineCanvasHeight = rect.height;
          drawUploadSpeedSparkline();
        }
      }).observe(canvas);
    }
  }
  if (typeof window.MutationObserver !== 'undefined') {
    new window.MutationObserver(() => {
      _refreshSparklineStrokeColor();
      drawUploadSpeedSparkline();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
  }
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', () => {
        _refreshSparklineStrokeColor();
        drawUploadSpeedSparkline();
      });
    }
  }
  updateUploadSpeedSparkline();
  _syncUploadSpeedSparklineTimer();
  window.addEventListener('focus', _syncUploadSpeedSparklineTimer);
  window.addEventListener('blur', _syncUploadSpeedSparklineTimer);
  if (typeof window.ResizeObserver !== 'function') {
    window.addEventListener('resize', () => {
      _measureSparklineCanvas(document.getElementById('uploadSpeedCanvas'));
      drawUploadSpeedSparkline();
    });
  }
  window.addEventListener('beforeunload', () => {
    if (uploadSpeedTimer !== null) {
      window.clearInterval(uploadSpeedTimer);
      uploadSpeedTimer = null;
      _uploadSpeedTimerIntervalMs = 0;
    }
  }, { once: true });
}

function setApplicationVersion(version) {
  if (typeof version !== 'string' || version !== version.trim() || !/^\d+\.\d+\.\d+$/.test(version)) return;
  _currentAppVersion = version;
  const versionLabel = document.getElementById('versionLabel');
  if (versionLabel) versionLabel.textContent = `v${version}`;
  const development = new URLSearchParams(window.location.search).get('development') === '1';
  const devSuffix = development ? ` | ${localizeUiText('Entwicklerversion')}` : '';
  document.title = `Multi-Hoster-Uploader | v.${version}${devSuffix}`;
}

function initializeStaticHeader() {
  setApplicationVersion(new URLSearchParams(window.location.search).get('version'));
  initUploadSpeedSparkline();
  _syncHeaderUpdateState();
}

function updateStatusBar() {
  const stats = _computeQueueStats();

  const etaSeconds = lastUploadStats.globalSpeedKbs > 0
    ? Math.round(stats.bytesRemaining / (lastUploadStats.globalSpeedKbs * 1000))
    : 0;

  _setRollingUploadMetric('uploadTelemetryTotal', stats.total);
  _setRollingUploadMetric('uploadTelemetryConnections', lastUploadStats.activeJobs || 0);
  _setRollingUploadMetric('uploadTelemetryRemaining', stats.remaining);
  _setUploadTelemetryText('uploadTelemetryRemainingSize', formatBytes(stats.bytesRemaining));
  _setRollingUploadMetric('uploadTelemetryRunning', stats.inProgress);
  _setRollingUploadMetric('uploadTelemetryCompleted', _sessionDoneCount);
  _setRollingUploadMetric('uploadTelemetryFailed', Math.max(_sessionErrorCount, stats.errors));
  updateUploadSpeedDisplays();
  _setUploadTelemetryText('uploadTelemetryEta', etaSeconds > 0 ? formatTime(etaSeconds) : '--:--');
  updateUploadSidebarSummary(stats);
  updateMegaStageStrip();
}

// --- Health Check ---

function renderHealthCheckResults(_results) {
  const container = document.getElementById('healthCheckResults');
  if (container) container.innerHTML = '';
}

let _appAlertResolve = null;
let _appAlertReturnFocus = null;
let _appAlertInertState = [];

function _setAppAlertBackgroundInert(active) {
  const modal = document.getElementById('appAlertModal');
  if (!modal) return;
  if (active) {
    if (_appAlertInertState.length > 0) return;
    _appAlertInertState = Array.from(document.body.children)
      .filter(element => element !== modal && !(typeof element.contains === 'function' && element.contains(modal)) && 'inert' in element)
      .map(element => ({ element, inert: element.inert }));
    _appAlertInertState.forEach(({ element }) => { element.inert = true; });
    return;
  }
  _appAlertInertState.forEach(({ element, inert }) => {
    if (element.isConnected) element.inert = inert;
  });
  _appAlertInertState = [];
}

function closeAppAlert(result = false) {
  const modal = document.getElementById('appAlertModal');
  if (!modal) return;
  modal.style.display = 'none';
  modal.setAttribute('aria-hidden', 'true');
  delete modal.dataset.defaultAction;
  _setAppAlertBackgroundInert(false);
  const resolve = _appAlertResolve;
  _appAlertResolve = null;
  const returnFocus = _appAlertReturnFocus;
  _appAlertReturnFocus = null;
  if (returnFocus?.isConnected) returnFocus.focus();
  if (resolve) resolve(result);
}

function showAppDialog({ message, title = 'Hinweis', confirmText = 'OK', cancelText = 'Abbrechen', alternateText = '', showCancel = false, danger = false, defaultAction = 'cancel' } = {}) {
  const modal = document.getElementById('appAlertModal');
  const titleEl = document.getElementById('appAlertTitle');
  const messageEl = document.getElementById('appAlertMessage');
  const confirm = document.getElementById('appAlertConfirmBtn');
  const cancel = document.getElementById('appAlertCancelBtn');
  const alternate = document.getElementById('appAlertAlternateBtn');
  if (!modal || !titleEl || !messageEl || !confirm || !cancel || !alternate) return Promise.resolve(false);
  if (_appAlertResolve) closeAppAlert(false);
  _appAlertReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  titleEl.textContent = localizeUiText(title);
  messageEl.textContent = localizeUiText(String(message || ''));
  confirm.textContent = localizeUiText(confirmText);
  confirm.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  cancel.textContent = localizeUiText(cancelText);
  cancel.hidden = !showCancel;
  alternate.textContent = localizeUiText(alternateText);
  alternate.hidden = !alternateText;
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  modal.dataset.defaultAction = defaultAction === 'confirm' ? 'confirm' : 'cancel';
  _setAppAlertBackgroundInert(true);
  (showCancel && modal.dataset.defaultAction !== 'confirm' ? cancel : confirm).focus();
  return new Promise(resolve => { _appAlertResolve = resolve; });
}

function showAppAlert(message, title = 'Hinweis') {
  return showAppDialog({ message, title });
}

function showAppConfirm({ message, title = 'Bestätigen', confirmText = 'Bestätigen', cancelText = 'Abbrechen', danger = false, defaultAction = 'cancel' } = {}) {
  return showAppDialog({ message, title, confirmText, cancelText, showCancel: true, danger, defaultAction });
}

function showAppChoice({ message, title, confirmText, alternateText, cancelText = 'Abbrechen' } = {}) {
  return showAppDialog({ message, title, confirmText, alternateText, cancelText, showCancel: true });
}

async function executeHealthCheck(hosters, _mode, generations) {
  renderHealthCheckResults([]);
  const requestId = `hc-${Date.now()}-${++healthCheckRequestSequence}`;
  const rowsByKey = new Map();
  const applyResult = (row, checkedAt) => {
    if (!row) return false;
    const key = row.accountId || row.hoster;
    const generation = generations?.get(key);
    if (!key || (generation !== undefined && !_isCurrentAccountStatusGeneration(key, generation))) return false;
    rowsByKey.set(key, row);
    accountStatuses[key] = {
      status: row.status || 'unchecked',
      message: row.message || '',
      storage: row.storage || null,
      checkedAt: row.checkedAt || checkedAt
    };
    if (row.accountId) updateAccountCard(row.accountId);
    else renderAccounts();
    if (document.getElementById('hosterModal')?.style.display === 'none') renderHosterModal();
    renderHealthCheckResults([...rowsByKey.values()]);
    return true;
  };
  const stopListening = typeof window.api.onHealthCheckResult === 'function'
    ? window.api.onHealthCheckResult((payload) => {
        if (payload?.requestId === requestId) applyResult(payload.result, payload.checkedAt || new Date().toISOString());
      })
    : null;
  let result;
  try {
    result = await window.api.runHealthCheck({ hosters, requestId });
  } finally {
    if (typeof stopListening === 'function') stopListening();
  }
  const rows = result && Array.isArray(result.results) ? result.results : [];
  const checkedAt = result?.checkedAt || new Date().toISOString();
  rows.forEach(row => applyResult(row, checkedAt));
  for (const [key, generation] of generations || []) {
    if (rowsByKey.has(key) || !_isCurrentAccountStatusGeneration(key, generation)) continue;
    accountStatuses[key] = { status: 'error', message: 'Keine Antwort vom Hoster erhalten', checkedAt };
    updateAccountCard(key);
  }
  const currentRows = [...rowsByKey.values()];
  renderHealthCheckResults(currentRows);
  if (document.getElementById('hosterModal')?.style.display === 'none') renderHosterModal();
  return currentRows;
}

async function runHealthCheck(mode = 'manual', requestedHosters = null) {
  if (healthCheckRunning) {
    if (mode === 'manual') showCopyToast('Account-Check läuft bereits.');
    return [];
  }
  let hosters;
  if (Array.isArray(requestedHosters) && requestedHosters.length > 0) {
    hosters = requestedHosters;
  } else {
    hosters = getAccountsWithCredsFlat()
      .filter(({ account }) => account.enabled !== false)
      .map(({ name, account }) => ({ hoster: name, accountId: account.id }));
  }
  if (hosters.length === 0) {
    if (mode === 'manual') await showAppAlert('Keine Hoster mit Zugangsdaten für einen Check.');
    return [];
  }
  healthCheckRunning = true;
  const generations = new Map();
  // Mark all accounts as checking
  for (const h of hosters) {
    const key = typeof h === 'string' ? h : (h.accountId || h.hoster);
    generations.set(key, _nextAccountStatusGeneration(key));
    accountStatuses[key] = { ...(accountStatuses[key] || {}), status: 'checking', message: '' };
  }
  renderAccounts();
  try {
    return await executeHealthCheck(hosters, mode, generations);
  } catch (err) {
    const checkedAt = new Date().toISOString();
    for (const [key, generation] of generations) {
      if (_isCurrentAccountStatusGeneration(key, generation)) accountStatuses[key] = { status: 'error', message: err.message || 'Prüfung fehlgeschlagen', checkedAt };
    }
    renderHealthCheckResults([{ hoster: 'System', status: 'error', message: err.message }]);
    return [];
  } finally {
    for (const [key, generation] of generations) _finishAccountStatusGeneration(key, generation);
    healthCheckRunning = false;
    renderAccounts();
  }
}

// --- Settings ---
let cloudLogBusy = false;
let cloudLogBackfillBusy = false;
let cloudLogLastStatus = null;
const cloudLogErrors = {
  KEY_STORAGE_UNAVAILABLE: 'Der API-Key konnte nicht im sicheren Zugangsdaten-Speicher gesichert werden.',
  INVALID_KEY: 'Der Clouddrop-API-Key ist ungültig oder wurde widerrufen.',
  ACCESS_DENIED: 'Der API-Key hat keine Berechtigung für diese Aktion.',
  UNRESTRICTED_KEY_REQUIRED: 'Für die Synchronisierung wird ein API-Key ohne Zielordner-Bindung benötigt.',
  IP_UNAVAILABLE: 'Die öffentliche IP-Adresse konnte nicht ermittelt werden.',
  CONNECTION_FAILED: 'Clouddrop ist nicht erreichbar. Ausstehende Einträge bleiben lokal gespeichert.',
  RATE_LIMIT: 'Clouddrop begrenzt die Anfragen. Die Synchronisierung wird automatisch erneut versucht.',
  LOCAL_WRITE_FAILED: 'Die lokale Synchronisierungsdatei konnte nicht gespeichert werden. Bitte Speicherplatz und Zugriffsrechte prüfen.',
  LOCAL_STATE_INVALID: 'Die lokale Synchronisierungsdatei konnte nicht gelesen werden.',
  LOCAL_STATE_RECOVERED: 'Die lokale Synchronisierungsdatei wurde nach einem Fehler wiederhergestellt.',
  REQUEST_ABORTED: 'Die Synchronisierungsanfrage wurde abgebrochen.',
  REMOTE_ERROR: 'Clouddrop hat die Aktualisierung abgelehnt. Ausstehende Einträge bleiben lokal gespeichert.',
  REVISION_REQUIRED: 'Clouddrop verlangt eine Dateirevision. Bitte den Uploader aktualisieren. Ausstehende Einträge bleiben lokal gespeichert.',
  REMOTE_CONTENT_CHANGED: 'Die Cloud-Datei wurde zwischenzeitlich geändert. Sie wird nicht überschrieben; ausstehende Einträge bleiben lokal gespeichert. Bitte den Dateiinhalt prüfen.',
  REMOTE_FILE_LOCKED: 'Die Cloud-Datei ist gesperrt. Die Synchronisierung wird automatisch erneut versucht; ausstehende Einträge bleiben lokal gespeichert.',
  INVALID_RESPONSE: 'Clouddrop hat eine unerwartete Antwort geliefert.',
  VERIFICATION_FAILED: 'Die Testdatei konnte nicht verifiziert werden.',
  RESPONSE_TOO_LARGE: 'Die Clouddrop-Antwort überschreitet die zulässige Größe.',
  LINE_TOO_LARGE: 'Ein Log-Eintrag überschreitet die zulässige Größe.',
  CONNECTION_REQUIRED: 'Bitte die CloudDrop-Verbindung zuerst prüfen und aktivieren.',
  LOG_NOT_FOUND: 'Die aktuelle lokale Upload-Log-Datei wurde noch nicht angelegt.',
  LOG_READ_FAILED: 'Die aktuelle lokale Upload-Log-Datei konnte nicht vollständig gelesen werden. Bereits übernommene Einträge bleiben gespeichert.',
  LOG_TOO_LARGE: 'Die Upload-Log-Datei überschreitet das sichere Leselimit.',
  BACKFILL_CANCELED: 'Die Nachsynchronisierung wurde beendet. Bereits übernommene Einträge bleiben gespeichert.'
};

function renderCloudLogStatus(status) {
  if (status) cloudLogLastStatus = status;
  if (!status || !document.getElementById('cloudLogPhase')) return;
  const phases = { disabled: 'Inaktiv', checking: 'Verbindung wird geprüft…', ready: 'Aktiv', syncing: 'Wird synchronisiert…', error: 'Synchronisierung fehlgeschlagen' };
  document.getElementById('cloudLogPhase').textContent = localizeUiText(phases[status.phase] || phases.disabled);
  document.getElementById('cloudLogPhase').dataset.phase = status.phase || 'disabled';
  const keyState = document.getElementById('cloudLogKeyState');
  if (keyState) {
    keyState.textContent = localizeUiText(status.hasApiKey ? 'API-Key gespeichert' : 'Kein API-Key gespeichert');
    keyState.dataset.saved = String(Boolean(status.hasApiKey));
  }
  document.getElementById('cloudLogIp').textContent = status.ip || '-';
  document.getElementById('cloudLogLastSync').textContent = status.lastSyncedAt
    ? new Date(status.lastSyncedAt).toLocaleString(getUiLocale()) : localizeUiText('Noch nicht synchronisiert');
  document.getElementById('cloudLogPending').textContent = (Number(status.pendingFiles) || 0).toLocaleString(getUiLocale());
  const key = document.getElementById('cloudLogKeyInput');
  key.placeholder = localizeUiText(status.hasApiKey ? 'Gespeicherten API-Key verwenden' : 'API-Key eingeben');
  const busy = cloudLogBusy || cloudLogBackfillBusy || status.backfillRunning;
  document.getElementById('cloudLogActivateBtn').disabled = busy;
  document.getElementById('cloudLogDisableBtn').disabled = busy || !status.enabled;
  const backfillButton = document.getElementById('cloudLogBackfillBtn');
  if (backfillButton) {
    backfillButton.disabled = busy || !status.enabled || !['ready', 'syncing'].includes(status.phase);
    backfillButton.textContent = localizeUiText(status.backfillRunning || cloudLogBackfillBusy ? 'Vorhandenes Log wird eingelesen…' : 'Vorhandenes Log nachsynchronisieren');
  }
  const backfillResult = document.getElementById('cloudLogBackfillResult');
  if (backfillResult) {
    backfillResult.hidden = !status.backfillResult;
    backfillResult.textContent = status.backfillResult
      ? localizeUiText('Neu übernommen') + ': ' + Number(status.backfillResult.added || 0).toLocaleString(getUiLocale())
        + ' · ' + localizeUiText('Bereits vorhanden') + ': ' + Number(status.backfillResult.skipped || 0).toLocaleString(getUiLocale())
      : '';
  }
  const error = document.getElementById('cloudLogError');
  error.hidden = !status.errorCode;
  error.textContent = status.errorCode ? localizeUiText(cloudLogErrors[status.errorCode] || cloudLogErrors.CONNECTION_FAILED) : '';
}

async function refreshCloudLogStatus() {
  try { renderCloudLogStatus(await window.api.getCloudLogStatus?.()); } catch {}
}

async function configureCloudLog(enabled) {
  if (cloudLogBusy || cloudLogBackfillBusy || cloudLogLastStatus?.backfillRunning) return;
  cloudLogBusy = true;
  const key = document.getElementById('cloudLogKeyInput');
  document.getElementById('cloudLogActivateBtn').disabled = true;
  document.getElementById('cloudLogDisableBtn').disabled = true;
  try {
    const result = await window.api.configureCloudLog({ enabled, apiKey: key?.value.trim() || '' });
    if (result?.ok) {
      if (key) key.value = '';
      showCopyToast(enabled ? 'Clouddrop-Log-Synchronisierung ist aktiv.' : 'Clouddrop-Log-Synchronisierung ist deaktiviert.');
    } else {
      showCopyToast(cloudLogErrors[result?.errorCode] || cloudLogErrors.CONNECTION_FAILED, 6500, 'error');
    }
  } catch {
    showCopyToast(cloudLogErrors.CONNECTION_FAILED, 6500, 'error');
  } finally {
    cloudLogBusy = false;
    await refreshCloudLogStatus();
  }
}

async function backfillCloudLog() {
  if (cloudLogBusy || cloudLogBackfillBusy || cloudLogLastStatus?.backfillRunning) return;
  cloudLogBackfillBusy = true;
  renderCloudLogStatus(cloudLogLastStatus);
  try {
    const response = await window.api.backfillCloudLog();
    if (response?.status) renderCloudLogStatus(response.status);
    if (response?.ok) {
      showCopyToast(response.result?.added > 0
        ? 'Vorhandene Log-Einträge wurden zur Synchronisierung übernommen.'
        : 'Keine fehlenden Log-Einträge gefunden.');
    } else {
      showCopyToast(cloudLogErrors[response?.errorCode] || cloudLogErrors.LOG_READ_FAILED, 6500, 'error');
    }
  } catch {
    showCopyToast(cloudLogErrors.LOG_READ_FAILED, 6500, 'error');
  } finally {
    cloudLogBackfillBusy = false;
    await refreshCloudLogStatus();
  }
}

const CLOUDDROP_BRIDGE_HOSTERS = [
  { id: 'voe.sx', label: 'VOE' },
  { id: 'byse.sx', label: 'BYSE' },
  { id: 'vidmoly.me', label: 'Vidmoly' },
  { id: 'doodstream.com', label: 'Doodstream' }
];
let cloudDropBridgeLastStatus = null;
let cloudDropBridgeLastHostersState = null;
let cloudDropBridgeTestBusy = false;
let cloudDropBridgeHostersSyncSeq = 0;

function getActiveBridgeHosters() {
  const available = new Set(
    getAvailableHosters()
      .map(item => item && item.name)
      .filter(name => typeof name === 'string' && name && name !== 'clouddrop.cc')
  );
  const ordered = CLOUDDROP_BRIDGE_HOSTERS.map(item => item.id).filter(id => available.has(id));
  for (const name of available) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

function resolveBridgeSelectedHosters(configuredHosters, activeHosters) {
  const active = Array.isArray(activeHosters)
    ? [...new Set(activeHosters.filter(h => typeof h === 'string' && h && h !== 'clouddrop.cc'))]
    : [];
  if (active.length === 0) return [];
  const activeSet = new Set(active);
  const configured = Array.isArray(configuredHosters)
    ? [...new Set(configuredHosters.filter(h => typeof h === 'string' && activeSet.has(h)))]
    : [];
  return configured.length > 0 ? configured : active.slice();
}

function _formatBridgeHostersCountText(selectedCount, activeCount) {
  if (activeCount <= 0) return localizeUiText('Kein aktiver Hoster');
  return localizeUiText(`${_formatUiInteger(selectedCount)} von ${_formatUiInteger(activeCount)} aktiv`);
}

function _getEffectiveBridgeHostersState() {
  const activeHosters = Array.isArray(cloudDropBridgeLastHostersState?.activeHosters)
    ? cloudDropBridgeLastHostersState.activeHosters.slice()
    : getActiveBridgeHosters();
  const configured = Array.isArray(cloudDropBridgeLastHostersState?.selectedHosters)
    ? cloudDropBridgeLastHostersState.selectedHosters
    : config?.globalSettings?.mega?.cloudDropBridge?.hosters;
  const selectedHosters = resolveBridgeSelectedHosters(configured, activeHosters);
  return { activeHosters, selectedHosters };
}

function _renderCloudDropBridgeHostersDom() {
  const checkboxes = document.querySelectorAll('.clouddrop-bridge-hoster-checkbox');
  if (!checkboxes.length) return;
  const { activeHosters, selectedHosters } = _getEffectiveBridgeHostersState();
  const activeSet = new Set(activeHosters);
  const selectedSet = new Set(selectedHosters);
  const noAccountText = localizeUiText('(kein Account)');
  checkboxes.forEach((cb) => {
    const hosterId = cb.dataset.bridgeHoster;
    const isActive = activeSet.has(hosterId);
    const isChecked = isActive && selectedSet.has(hosterId);
    cb.disabled = !isActive;
    cb.checked = isChecked;
    const option = cb.closest('.clouddrop-bridge-hoster-option');
    if (option) {
      option.classList.toggle('is-disabled', !isActive);
      const note = option.querySelector('.clouddrop-bridge-hoster-note');
      if (note) {
        note.hidden = isActive;
        if (!isActive && note.textContent !== noAccountText) note.textContent = noAccountText;
      }
    }
  });
  const countEl = document.getElementById('cloudDropBridgeHostersCount');
  if (countEl) {
    const nextText = _formatBridgeHostersCountText(selectedHosters.length, activeHosters.length);
    if (countEl.textContent !== nextText) countEl.textContent = nextText;
  }
}

function _syncCloudDropBridgeHostersFromAccounts() {
  const activeHosters = getActiveBridgeHosters();
  const currentConfigured = Array.isArray(cloudDropBridgeLastHostersState?.selectedHosters)
    ? cloudDropBridgeLastHostersState.selectedHosters
    : config?.globalSettings?.mega?.cloudDropBridge?.hosters;
  const selectedHosters = resolveBridgeSelectedHosters(currentConfigured, activeHosters);
  cloudDropBridgeLastHostersState = {
    ...(cloudDropBridgeLastHostersState || {}),
    activeHosters,
    selectedHosters
  };
  _renderCloudDropBridgeHostersDom();
}

function applyCloudDropBridgeHostersUpdate(payload) {
  if (!payload || typeof payload !== 'object') return;
  const hasActive = Array.isArray(payload.activeHosters) || Array.isArray(payload.availableHosters);
  const hasSelected = Array.isArray(payload.selectedHosters) || Array.isArray(payload.defaultHosters) || Array.isArray(payload.hosters);
  if (!hasActive && !hasSelected) return;
  if (payload.source === 'clouddrop') {
    cloudDropBridgeHostersSyncSeq++;
  }
  const activeHosters = Array.isArray(payload.activeHosters)
    ? payload.activeHosters.filter(h => typeof h === 'string' && h && h !== 'clouddrop.cc')
    : (Array.isArray(payload.availableHosters)
      ? payload.availableHosters.filter(h => typeof h === 'string' && h && h !== 'clouddrop.cc')
      : getActiveBridgeHosters());
  const rawSelected = Array.isArray(payload.selectedHosters)
    ? payload.selectedHosters
    : (Array.isArray(payload.defaultHosters)
      ? payload.defaultHosters
      : (Array.isArray(payload.hosters)
        ? payload.hosters
        : config?.globalSettings?.mega?.cloudDropBridge?.hosters));
  const selectedHosters = resolveBridgeSelectedHosters(rawSelected, activeHosters);
  cloudDropBridgeLastHostersState = {
    activeHosters,
    selectedHosters,
    hosterLabels: payload.hosterLabels || cloudDropBridgeLastHostersState?.hosterLabels || null,
    hostersUpdatedAt: payload.hostersUpdatedAt ?? cloudDropBridgeLastHostersState?.hostersUpdatedAt ?? null,
    hostersRev: payload.hostersRev ?? cloudDropBridgeLastHostersState?.hostersRev ?? null
  };
  if (config && config.globalSettings) {
    if (!config.globalSettings.mega || typeof config.globalSettings.mega !== 'object') {
      config.globalSettings.mega = {};
    }
    if (!config.globalSettings.mega.cloudDropBridge || typeof config.globalSettings.mega.cloudDropBridge !== 'object') {
      config.globalSettings.mega.cloudDropBridge = {};
    }
    config.globalSettings.mega.cloudDropBridge.hosters = selectedHosters.slice();
    if (payload.hostersUpdatedAt !== undefined) {
      config.globalSettings.mega.cloudDropBridge.hostersUpdatedAt = payload.hostersUpdatedAt;
    }
  }
  _renderCloudDropBridgeHostersDom();
}

async function handleCloudDropBridgeHosterCheckboxChange(checkbox) {
  if (!checkbox) return;
  const { activeHosters, selectedHosters: previousSelected } = _getEffectiveBridgeHostersState();
  const nextSelected = Array.from(document.querySelectorAll('.clouddrop-bridge-hoster-checkbox:checked:not(:disabled)'))
    .map(el => el.dataset.bridgeHoster)
    .filter(Boolean);
  if (activeHosters.length > 0 && nextSelected.length === 0) {
    checkbox.checked = true;
    showCopyToast('Mindestens ein aktiver Ziel-Hoster muss ausgewählt bleiben.', 3500, 'warning');
    _renderCloudDropBridgeHostersDom();
    return;
  }
  const reqSeq = ++cloudDropBridgeHostersSyncSeq;
  applyCloudDropBridgeHostersUpdate({ activeHosters, selectedHosters: nextSelected });
  if (typeof window.api?.setCloudDropBridgeHosters !== 'function') return;
  try {
    const res = await window.api.setCloudDropBridgeHosters(nextSelected);
    if (reqSeq !== cloudDropBridgeHostersSyncSeq) return;
    if (res && res.ok === false) {
      applyCloudDropBridgeHostersUpdate({
        activeHosters: Array.isArray(res.activeHosters) ? res.activeHosters : activeHosters,
        selectedHosters: Array.isArray(res.selectedHosters) ? res.selectedHosters : previousSelected,
        hostersRev: res.hostersRev,
        hostersUpdatedAt: res.hostersUpdatedAt
      });
      showCopyToast(res.error || 'Ziel-Hoster konnten nicht gespeichert werden.', 5000, 'error');
      return;
    }
    if (res && typeof res === 'object') {
      applyCloudDropBridgeHostersUpdate(res);
    }
  } catch (err) {
    if (reqSeq !== cloudDropBridgeHostersSyncSeq) return;
    applyCloudDropBridgeHostersUpdate({ activeHosters, selectedHosters: previousSelected });
    showCopyToast(err?.message || 'Ziel-Hoster konnten nicht gespeichert werden.', 5000, 'error');
  }
}

function formatCloudDropBridgeTime(iso) {
  if (!iso) return '-';
  const formatted = typeof formatDateTime === 'function' ? formatDateTime(iso) : null;
  if (formatted && formatted.text) return formatted.text;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString(getUiLocale());
}

function formatCloudDropBridgeLastJob(status) {
  if (!status || (!status.lastJobSummary && !status.lastJobAt)) return 'Noch kein Batch empfangen';
  const summary = status.lastJobSummary;
  const locale = getUiLocale();
  let label = '';
  if (typeof summary === 'string') {
    label = summary.trim();
  } else if (summary && typeof summary === 'object') {
    const parts = [];
    if (summary.sourceLabel) parts.push(String(summary.sourceLabel).trim());
    const queued = Number(summary.queuedCount);
    const duplicates = Number(summary.duplicateCount);
    const skipped = Number(summary.skippedCount);
    if (Number.isFinite(queued)) parts.push(`${queued.toLocaleString(locale)} in Queue`);
    if (Number.isFinite(duplicates) && duplicates > 0 && Number.isFinite(skipped) && skipped > duplicates) {
      parts.push(`${skipped.toLocaleString(locale)} übersprungen (${duplicates.toLocaleString(locale)} ${duplicates === 1 ? 'Duplikat' : 'Duplikate'})`);
    } else if (Number.isFinite(duplicates) && duplicates > 0) {
      parts.push(`${duplicates.toLocaleString(locale)} ${duplicates === 1 ? 'Duplikat' : 'Duplikate'} übersprungen`);
    } else if (Number.isFinite(skipped) && skipped > 0) {
      parts.push(`${skipped.toLocaleString(locale)} übersprungen`);
    }
    if (summary.started === true) parts.push('gestartet');
    const errorText = typeof summary.error === 'string' ? summary.error.trim() : '';
    if (errorText) parts.push(`Fehler: ${errorText}`);
    label = parts.join(' - ');
  }
  const timeText = status.lastJobAt ? formatCloudDropBridgeTime(status.lastJobAt) : '';
  if (label && timeText && timeText !== '-') return `${label} (${timeText})`;
  if (label) return label;
  if (timeText && timeText !== '-') return timeText;
  return 'Noch kein Batch empfangen';
}

function renderCloudDropBridgeStatus(status) {
  if (status) {
    cloudDropBridgeLastStatus = status;
    if (
      Array.isArray(status.activeHosters)
      || Array.isArray(status.selectedHosters)
      || Array.isArray(status.availableHosters)
      || Array.isArray(status.defaultHosters)
    ) {
      applyCloudDropBridgeHostersUpdate(status);
    }
  }
  const stateEl = document.getElementById('cloudDropBridgeState');
  if (!stateEl) return;
  const bridgeCfg = config?.globalSettings?.mega?.cloudDropBridge || {};
  const fallbackState = bridgeCfg.enabled === true && bridgeCfg.hasToken === true ? 'connecting' : 'disabled';
  const s = status || cloudDropBridgeLastStatus || {
    state: fallbackState,
    enabled: bridgeCfg.enabled === true,
    accountUsername: '',
    lastSeenAt: null,
    lastError: null,
    lastJobAt: null,
    lastJobSummary: null,
    hasToken: bridgeCfg.hasToken === true
  };
  const state = s.state || fallbackState;
  stateEl.dataset.state = state;
  const stateTextEl = document.getElementById('cloudDropBridgeStateText');
  let stateLabel = 'Getrennt';
  if (state === 'connected') {
    stateLabel = s.accountUsername ? `Verbunden mit Konto ${s.accountUsername}` : 'Verbunden';
  } else if (state === 'connecting') {
    stateLabel = 'Verbindung wird hergestellt…';
  } else if (state === 'reconnecting') {
    stateLabel = 'Verbindung wird wiederhergestellt…';
  } else if (state === 'unauthorized') {
    stateLabel = 'Token ungültig';
  } else if (state === 'error') {
    stateLabel = 'Verbindungsfehler';
  }
  if (stateTextEl) stateTextEl.textContent = stateLabel;

  const tokenStateEl = document.getElementById('cloudDropBridgeTokenState');
  if (tokenStateEl) {
    const saved = s.hasToken === true;
    tokenStateEl.dataset.saved = String(saved);
    tokenStateEl.textContent = saved ? 'Token gespeichert' : 'Kein Token gespeichert';
  }

  const accountEl = document.getElementById('cloudDropBridgeAccount');
  if (accountEl) accountEl.textContent = s.accountUsername || '-';

  const clientNameEl = document.getElementById('cloudDropBridgeClientName');
  if (clientNameEl) clientNameEl.textContent = s.clientName || '-';

  const lastSeenEl = document.getElementById('cloudDropBridgeLastSeen');
  if (lastSeenEl) lastSeenEl.textContent = s.lastSeenAt ? formatCloudDropBridgeTime(s.lastSeenAt) : '-';

  const lastJobEl = document.getElementById('cloudDropBridgeLastJob');
  if (lastJobEl) lastJobEl.textContent = formatCloudDropBridgeLastJob(s);

  const errorEl = document.getElementById('cloudDropBridgeError');
  if (errorEl) {
    const showError = state === 'error' || state === 'unauthorized' || Boolean(s.enabled && !s.hasToken && s.lastError);
    const errText = showError && typeof s.lastError === 'string' ? s.lastError.trim() : '';
    errorEl.hidden = !errText;
    errorEl.textContent = errText;
  }
}

async function refreshCloudDropBridgeStatus() {
  try {
    const status = await window.api.getCloudDropBridgeStatus?.();
    if (status) renderCloudDropBridgeStatus(status);
  } catch {}
}

async function testCloudDropBridgeConnection() {
  if (cloudDropBridgeTestBusy) return;
  const btn = document.getElementById('cloudDropBridgeTestBtn');
  const feedbackEl = document.getElementById('cloudDropBridgeTestResult');
  cloudDropBridgeTestBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Prüfe…';
  }
  if (feedbackEl) {
    feedbackEl.hidden = false;
    feedbackEl.dataset.tone = 'info';
    feedbackEl.textContent = 'Verbindung wird geprüft…';
  }
  try {
    const override = {
      token: (document.getElementById('cloudDropBridgeTokenInput')?.value || '').trim(),
      clearToken: (document.getElementById('cloudDropBridgeClearTokenFlag')?.value || '0') === '1',
      baseUrl: (document.getElementById('cloudDropBridgeBaseUrlInput')?.value || '').trim() || 'https://clouddrop.cc',
      clientName: (document.getElementById('cloudDropBridgeClientNameInput')?.value || '').trim(),
      hosters: Array.from(document.querySelectorAll('.clouddrop-bridge-hoster-checkbox:checked:not(:disabled)')).map(el => el.dataset.bridgeHoster)
    };
    const res = await window.api.testCloudDropBridge(override);
    if (res?.status) renderCloudDropBridgeStatus(res.status);
    if (feedbackEl) {
      if (res && res.ok) {
        const account = res.client?.accountUsername || '';
        const clientName = res.client?.name || override.clientName || '';
        const suffix = [account ? `Konto: ${account}` : '', clientName ? `Gerät: ${clientName}` : ''].filter(Boolean).join(' - ');
        feedbackEl.dataset.tone = 'success';
        feedbackEl.textContent = suffix ? `Verbindung erfolgreich - ${suffix}` : 'Verbindung erfolgreich.';
      } else {
        const detail = res?.error || (res?.statusCode ? `HTTP ${res.statusCode}` : 'Unbekannter Fehler');
        feedbackEl.dataset.tone = 'error';
        feedbackEl.textContent = `Verbindung fehlgeschlagen: ${detail}`;
      }
    }
  } catch (err) {
    if (feedbackEl) {
      feedbackEl.hidden = false;
      feedbackEl.dataset.tone = 'error';
      feedbackEl.textContent = `Verbindung fehlgeschlagen: ${err?.message || err}`;
    }
  } finally {
    cloudDropBridgeTestBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Verbindung testen';
    }
  }
}

function bindCloudDropBridgeClearTokenButton(btn) {
  if (!btn) return;
  btn.addEventListener('click', () => {
    const flag = document.getElementById('cloudDropBridgeClearTokenFlag');
    const input = document.getElementById('cloudDropBridgeTokenInput');
    if (flag) flag.value = '1';
    if (input) {
      input.value = '';
      input.placeholder = 'Wird beim Speichern entfernt';
    }
    btn.disabled = true;
    markSettingsDirty();
  });
}

let megaProxyTestBusy = false;
let megaProxyLastTestResult = null;
let megaProxyLastServerIp = '';
let megaProxyLastFeedback = null;

function _normalizeMegaDownloadMode(value, legacySmartProxyEnabled) {
  if (value === 'auto' || value === 'proxy-swarm' || value === 'hybrid' || value === 'direct-only') {
    return value;
  }
  return legacySmartProxyEnabled === false ? 'direct-only' : 'auto';
}

function _getMegaDownloadModeHint(mode) {
  if (mode === 'proxy-swarm') return 'Lädt alle Dateien gebündelt über den Proxy-Schwarm ohne Direkt-Limit.';
  if (mode === 'hybrid') return 'Kombiniert Direkt-Verbindung und Proxy-Schwarm gleichzeitig für maximale Geschwindigkeit.';
  if (mode === 'direct-only') return 'Nutzt ausschließlich die direkte Verbindung ohne Proxys.';
  return 'Startet direkt und wechselt bei Mega 509 automatisch auf den Proxy-Schwarm.';
}

function _formatMegaDecimal(value, decimals = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  return new Intl.NumberFormat(getUiLocale(), {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  }).format(num);
}

function _countDraftProxyLines(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') && !/^#\s*https?:\/\//i.test(trimmed)) continue;
    count++;
  }
  return count;
}

function _getMegaCustomProxyCount(megaCfg) {
  const src = megaCfg && typeof megaCfg === 'object' ? megaCfg : {};
  return Math.max(0, Number(src.customProxyCount ?? src.customProxiesCount ?? 0) || 0);
}

function _setMegaProxyFeedback(tone, text) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  megaProxyLastFeedback = cleanText ? { tone: tone || 'error', text: cleanText } : null;
  const feedbackEl = document.getElementById('megaProxyTestFeedback');
  if (!feedbackEl) return;
  if (!cleanText) {
    feedbackEl.hidden = true;
    feedbackEl.textContent = '';
    delete feedbackEl.dataset.tone;
    return;
  }
  feedbackEl.hidden = false;
  feedbackEl.dataset.tone = tone || 'error';
  feedbackEl.textContent = cleanText;
}

function _syncMegaProxyCardState(megaCfgOverride) {
  const card = document.getElementById('megaProxyCard');
  if (!card) return;
  const megaCfg = (megaCfgOverride && typeof megaCfgOverride === 'object')
    ? megaCfgOverride
    : (config?.globalSettings?.mega || {});
  const modeSelect = document.getElementById('megaDownloadMode');
  const mode = _normalizeMegaDownloadMode(
    modeSelect ? modeSelect.value : megaCfg.downloadMode,
    megaCfg.smartProxyEnabled
  );
  card.dataset.mode = mode;
  const isDirectOnly = mode === 'direct-only';
  card.querySelectorAll('.mega-proxy-dependent').forEach((el) => {
    el.inert = isDirectOnly;
    if (isDirectOnly) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  });

  const modeHintEl = document.getElementById('megaDownloadModeHint');
  if (modeHintEl) modeHintEl.textContent = _getMegaDownloadModeHint(mode);

  const stateEl = document.getElementById('megaProxyState');
  const stateTextEl = document.getElementById('megaProxyStateText');
  if (stateEl && stateTextEl && !megaProxyTestBusy && !megaProxyLastTestResult) {
    if (mode === 'direct-only') {
      stateEl.dataset.state = 'disabled';
      stateTextEl.textContent = localizeUiText('Nur Direkt');
    } else {
      stateEl.dataset.state = 'idle';
      stateTextEl.textContent = localizeUiText('Bereit');
    }
  }

  const savedCount = _getMegaCustomProxyCount(megaCfg);
  const proxiesInput = document.getElementById('megaCustomProxiesInput');
  const proxiesActionFlag = document.getElementById('megaCustomProxiesActionFlag');
  const savedMetaEl = document.getElementById('megaProxySavedMeta');
  const clearProxiesBtn = document.getElementById('megaClearCustomProxiesBtn');
  const proxiesAction = proxiesActionFlag ? proxiesActionFlag.value : 'keep';
  const draftRaw = proxiesInput ? proxiesInput.value : '';
  const draftCount = _countDraftProxyLines(draftRaw);

  if (savedMetaEl) {
    if (proxiesAction === 'clear') {
      savedMetaEl.dataset.saved = 'false';
      savedMetaEl.textContent = 'Wird beim Speichern geleert';
    } else if (draftCount > 0) {
      savedMetaEl.dataset.saved = 'true';
      savedMetaEl.textContent = `${_formatUiInteger(draftCount)} ${draftCount === 1 ? 'Proxy' : 'Proxys'} bereit zum Speichern`;
    } else if (savedCount > 0) {
      savedMetaEl.dataset.saved = 'true';
      savedMetaEl.textContent = `Gespeichert (${_formatUiInteger(savedCount)} ${savedCount === 1 ? 'Proxy' : 'Proxys'})`;
    } else {
      savedMetaEl.dataset.saved = 'false';
      savedMetaEl.textContent = 'Keine eigene Liste gespeichert';
    }
  }

  if (proxiesInput) {
    if (proxiesAction === 'clear') {
      proxiesInput.placeholder = 'Wird beim Speichern geleert';
    } else if (savedCount > 0) {
      proxiesInput.placeholder = savedCount === 1
        ? '1 Proxy verschlüsselt gespeichert - leer lassen zum Behalten oder neue Liste einfügen'
        : `${_formatUiInteger(savedCount)} Proxys verschlüsselt gespeichert - leer lassen zum Behalten oder neue Liste einfügen`;
    } else {
      proxiesInput.placeholder = 'user:pass@ip:port\nip:port:user:pass\nhttp://ip:port\nsocks5://user:pass@ip:port';
    }
  }

  if (clearProxiesBtn) {
    const canClear = savedCount > 0 || draftRaw.trim().length > 0;
    clearProxiesBtn.hidden = !canClear;
    clearProxiesBtn.disabled = proxiesAction === 'clear';
  }

  const mddBtn = document.getElementById('megaImportMddProxiesBtn');
  if (mddBtn) {
    const mddDetected = megaCfg.mddProxyListDetected === true || megaCfg.hasMddProxyList === true;
    const mddCount = Math.max(0, Number(megaCfg.mddProxyListCount) || 0);
    mddBtn.hidden = !(mddDetected && mddCount > 0);
    if (mddDetected && mddCount > 0) {
      mddBtn.textContent = `MDD-Proxys übernehmen (${_formatUiInteger(mddCount)})`;
    }
  }

  const urlInput = document.getElementById('megaCustomProxyUrlInput');
  const urlActionFlag = document.getElementById('megaCustomProxyUrlActionFlag');
  const clearUrlBtn = document.getElementById('megaClearCustomProxyUrlBtn');
  const hasUrl = megaCfg.hasCustomProxyUrl === true;
  const maskedUrl = String(megaCfg.customProxyUrlMasked || megaCfg.customProxyUrlHost || '').trim();
  const urlAction = urlActionFlag ? urlActionFlag.value : 'keep';

  if (urlInput) {
    if (urlAction === 'clear') {
      urlInput.placeholder = 'Wird beim Speichern entfernt';
    } else if (hasUrl) {
      urlInput.placeholder = maskedUrl
        ? `Gespeichert: ${maskedUrl} (leer lassen zum Behalten)`
        : 'Gespeichert (leer lassen zum Behalten)';
    } else {
      urlInput.placeholder = 'https://proxy-anbieter.beispiel/download/proxies.txt';
    }
  }

  if (clearUrlBtn) {
    clearUrlBtn.hidden = !hasUrl;
    clearUrlBtn.disabled = urlAction === 'clear';
  }
}

function renderMegaProxyTestResult(result) {
  megaProxyLastTestResult = result || null;
  const stateEl = document.getElementById('megaProxyState');
  const stateTextEl = document.getElementById('megaProxyStateText');
  const summaryEl = document.getElementById('megaProxyTestSummary');
  const gridEl = document.getElementById('megaProxyTestGrid');
  const activeEl = document.getElementById('megaProxyMetricActive');
  const speedEl = document.getElementById('megaProxyMetricSpeed');
  const bundledEl = document.getElementById('megaProxyMetricBundled');
  const topLaneEl = document.getElementById('megaProxyMetricTopLane');
  const blocked509El = document.getElementById('megaProxyMetric509');
  const blocked509SubEl = document.getElementById('megaProxyMetric509Sub');
  const warningEl = document.getElementById('megaProxyWhitelistWarning');
  const warningTextEl = document.getElementById('megaProxyWhitelistWarningText');
  const copyIpBtn = document.getElementById('megaCopyServerIpBtn');
  if (!summaryEl || !gridEl) return;

  if (!result) {
    summaryEl.textContent = 'Noch nicht geprüft';
    gridEl.hidden = true;
    if (warningEl) warningEl.hidden = true;
    megaProxyLastServerIp = '';
    _syncMegaProxyCardState();
    return;
  }

  if (result.aborted) {
    summaryEl.textContent = 'Proxy-Test abgebrochen.';
    gridEl.hidden = true;
    if (warningEl) warningEl.hidden = true;
    megaProxyLastServerIp = '';
    if (stateEl && stateTextEl) {
      const mode = document.getElementById('megaDownloadMode')?.value || 'auto';
      stateEl.dataset.state = mode === 'direct-only' ? 'disabled' : 'idle';
      stateTextEl.textContent = mode === 'direct-only' ? 'Nur Direkt' : 'Bereit';
    }
    return;
  }

  const tested = Math.max(0, Number(result.tested) || 0);
  const active = Math.max(0, Number(result.active) || 0);
  const avgMbps = Number(result.avgMbps ?? result.avgSpeedMbps ?? 0) || 0;
  const slotsInput = parseInt(document.getElementById('megaProxyMaxParallelSlots')?.value || '32', 10);
  const slots = Math.max(4, Math.min(64, Number(result.effectiveSlots) || (Number.isFinite(slotsInput) ? slotsInput : 32)));
  const estimatedBundled = Number(result.estimatedBundledMbps) || (avgMbps > 0 ? avgMbps * Math.min(slots, active || slots) : 0);
  const topLaneCount = Math.max(0, Number(result.topLaneCount) || 0);
  const banned509 = Math.max(0, Number(result.banned509 ?? result.blocked509 ?? 0) || 0);
  const authFailed = Math.max(0, Number(result.authFailed) || 0);
  const authError = result.authErrorDetected === true || result.whitelistWarning === true || authFailed > 0;
  const publicIp = String(result.publicIp || result.serverPublicIp || '').trim();
  const durationMs = Math.max(0, Number(result.durationMs) || 0);
  const errMsg = typeof result.error === 'string' ? result.error.trim() : '';

  if (result.ok === false && tested === 0 && !authError) {
    summaryEl.textContent = 'Proxy-Test fehlgeschlagen';
    gridEl.hidden = true;
    if (warningEl) warningEl.hidden = true;
    megaProxyLastServerIp = '';
    if (stateEl && stateTextEl) {
      stateEl.dataset.state = 'error';
      stateTextEl.textContent = 'Fehler';
    }
    _setMegaProxyFeedback('error', errMsg ? `Proxy-Test fehlgeschlagen: ${errMsg}` : 'Proxy-Test fehlgeschlagen');
    return;
  }

  if (stateEl && stateTextEl) {
    if (authError) {
      stateEl.dataset.state = 'warn';
      stateTextEl.textContent = 'Whitelist prüfen';
    } else if (active > 0) {
      stateEl.dataset.state = 'ok';
      stateTextEl.textContent = 'Aktiv';
    } else {
      stateEl.dataset.state = 'error';
      stateTextEl.textContent = 'Keine Proxys aktiv';
    }
  }

  if (durationMs > 0) {
    summaryEl.textContent = `Geprüft in ${_formatMegaDecimal(durationMs / 1000, 1)} s`;
  } else if (active === 0) {
    summaryEl.textContent = 'Keine aktiven Proxys erreichbar.';
  } else {
    summaryEl.textContent = `${_formatUiInteger(active)} / ${_formatUiInteger(tested)} aktiv`;
  }

  gridEl.hidden = false;

  if (activeEl) {
    activeEl.textContent = `${_formatUiInteger(active)} / ${_formatUiInteger(tested)} aktiv`;
    activeEl.dataset.tone = active > 0 ? 'ok' : 'error';
  }
  if (speedEl) {
    speedEl.textContent = avgMbps > 0 ? `Ø ${_formatMegaDecimal(avgMbps, 1)} MB/s` : '-';
    if (avgMbps >= 8) speedEl.dataset.tone = 'ok';
    else if (avgMbps > 0) delete speedEl.dataset.tone;
    else speedEl.dataset.tone = 'warn';
  }
  if (bundledEl) {
    bundledEl.textContent = estimatedBundled > 0
      ? `~${_formatUiInteger(Math.round(estimatedBundled))} MB/s bei ${_formatUiInteger(slots)} Slots`
      : '';
  }
  if (topLaneEl) {
    topLaneEl.textContent = `${_formatUiInteger(topLaneCount)} ${topLaneCount === 1 ? 'schneller Proxy' : 'schnelle Proxys'}`;
    topLaneEl.dataset.tone = topLaneCount > 0 ? 'ok' : 'warn';
  }
  if (blocked509El) {
    blocked509El.textContent = _formatUiInteger(banned509);
    blocked509El.dataset.tone = banned509 > 0 ? 'warn' : 'ok';
  }
  if (blocked509SubEl) {
    blocked509SubEl.textContent = authFailed > 0 ? `${_formatUiInteger(authFailed)} Auth-Fehler` : '';
  }

  megaProxyLastServerIp = publicIp;
  if (warningEl && warningTextEl) {
    if (authError) {
      warningEl.hidden = false;
      warningTextEl.textContent = publicIp
        ? `Proxy-Auth/Whitelist fehlt für Server-IP ${publicIp} - bitte beim Proxy-Anbieter freischalten oder Zugangsdaten (user:pass@ip:port) angeben.`
        : 'Proxy-Auth/Whitelist fehlt - bitte die Server-IP beim Proxy-Anbieter freischalten oder Zugangsdaten (user:pass@ip:port) angeben.';
      if (copyIpBtn) copyIpBtn.hidden = !publicIp;
    } else {
      warningEl.hidden = true;
    }
  }

  if (errMsg) {
    _setMegaProxyFeedback('error', `Proxy-Test fehlgeschlagen: ${errMsg}`);
  } else if (active === 0 && !authError) {
    _setMegaProxyFeedback('error', 'Keine aktiven Proxys erreichbar.');
  } else {
    _setMegaProxyFeedback('', '');
  }
}

function refreshMegaProxyCardUi() {
  if (!document.getElementById('megaProxyCard')) return;
  _syncMegaProxyCardState();
  if (megaProxyLastTestResult) renderMegaProxyTestResult(megaProxyLastTestResult);
  else if (megaProxyLastFeedback) _setMegaProxyFeedback(megaProxyLastFeedback.tone, megaProxyLastFeedback.text);
}

async function runMegaProxyTest() {
  const btn = document.getElementById('megaTestProxiesBtn');
  const summaryEl = document.getElementById('megaProxyTestSummary');
  const stateEl = document.getElementById('megaProxyState');
  const stateTextEl = document.getElementById('megaProxyStateText');
  if (megaProxyTestBusy) {
    if (typeof window.api?.cancelMegaProxyTest === 'function') {
      if (btn) btn.disabled = true;
      await window.api.cancelMegaProxyTest().catch(() => {});
    }
    return;
  }
  if (typeof window.api?.testMegaProxies !== 'function') return;

  megaProxyTestBusy = true;
  const canCancel = typeof window.api?.cancelMegaProxyTest === 'function';
  if (btn) {
    btn.disabled = !canCancel;
    btn.textContent = canCancel ? 'Test abbrechen' : 'Prüfe Proxys…';
  }
  if (stateEl && stateTextEl) {
    stateEl.dataset.state = 'testing';
    stateTextEl.textContent = 'Prüfe Proxys…';
  }
  if (summaryEl) summaryEl.textContent = 'Prüfe Proxys…';
  _setMegaProxyFeedback('', '');

  try {
    const proxiesInputEl = document.getElementById('megaCustomProxiesInput');
    const proxiesFlagEl = document.getElementById('megaCustomProxiesActionFlag');
    const rawProxies = proxiesInputEl ? proxiesInputEl.value : '';
    const rawProxiesAction = proxiesFlagEl ? proxiesFlagEl.value : 'keep';
    const customProxiesAction = rawProxiesAction === 'clear'
      ? 'clear'
      : (rawProxies.trim().length > 0 ? 'replace' : 'keep');

    const urlInputEl = document.getElementById('megaCustomProxyUrlInput');
    const urlFlagEl = document.getElementById('megaCustomProxyUrlActionFlag');
    const rawUrl = (urlInputEl ? urlInputEl.value : '').trim();
    const rawUrlAction = urlFlagEl ? urlFlagEl.value : 'keep';
    const customProxyUrlAction = rawUrlAction === 'clear'
      ? 'clear'
      : (rawUrl.length > 0 ? 'replace' : 'keep');

    const slotsParsed = parseInt(document.getElementById('megaProxyMaxParallelSlots')?.value || '32', 10);
    const proxyMaxParallelSlots = Number.isFinite(slotsParsed) ? Math.max(4, Math.min(64, slotsParsed)) : 32;
    const usePublicProxyFallback = document.getElementById('megaUsePublicProxyFallback')?.checked !== false;

    const result = await window.api.testMegaProxies({
      customProxiesAction,
      customProxiesInput: customProxiesAction === 'replace' ? rawProxies : '',
      clearCustomProxies: customProxiesAction === 'clear',
      customProxyUrlAction,
      customProxyUrlInput: customProxyUrlAction === 'replace' ? rawUrl : '',
      clearCustomProxyUrl: customProxyUrlAction === 'clear',
      usePublicProxyFallback,
      proxyMaxParallelSlots
    });
    renderMegaProxyTestResult(result);
  } catch (err) {
    renderMegaProxyTestResult({ ok: false, tested: 0, error: err?.message || String(err) });
  } finally {
    megaProxyTestBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Proxys testen';
    }
  }
}

async function _applyImportedProxyResult(result, sourceKind) {
  if (!result || result.canceled) return;
  if (result.ok === false) {
    const errText = typeof result.error === 'string' && result.error.trim()
      ? `Proxy-Import fehlgeschlagen: ${result.error.trim()}`
      : (sourceKind === 'mdd' ? 'MDD-Proxy-Liste nicht gefunden.' : 'Keine gültigen Proxys gefunden.');
    _setMegaProxyFeedback('error', errText);
    return;
  }

  const importedCount = Math.max(0, Number(result.importedCount ?? result.validCount ?? 0) || 0);
  if (importedCount === 0 && !result.content) {
    _setMegaProxyFeedback('error', 'Keine gültigen Proxys gefunden.');
    return;
  }

  const proxiesInput = document.getElementById('megaCustomProxiesInput');
  const proxiesFlag = document.getElementById('megaCustomProxiesActionFlag');

  if (typeof result.content === 'string' && result.importedCount === undefined && !result.settings) {
    if (proxiesInput) proxiesInput.value = result.content;
    if (proxiesFlag) proxiesFlag.value = 'replace';
    _syncMegaProxyCardState();
    markSettingsDirty();
  } else {
    const wasDirtyBeforeImport = settingsDirty;
    let refreshedMega = result.settings && typeof result.settings === 'object' ? result.settings : null;
    if (!refreshedMega && typeof window.api?.getMegaSettings === 'function') {
      try { refreshedMega = await window.api.getMegaSettings(); } catch {}
    }
    if (refreshedMega) {
      if (!config.globalSettings) config.globalSettings = {};
      config.globalSettings.mega = refreshedMega;
    }
    if (proxiesInput) proxiesInput.value = '';
    if (proxiesFlag) proxiesFlag.value = 'keep';
    megaProxyLastTestResult = null;
    renderMegaProxyTestResult(null);
    _syncMegaProxyCardState(refreshedMega || config?.globalSettings?.mega);
    if (!wasDirtyBeforeImport) establishSettingsBaseline('Gespeichert!');
    else markSettingsDirty();
  }

  const fileLabel = String(result.fileName || 'Datei').trim();
  const countLabel = _formatUiInteger(importedCount);
  if (sourceKind === 'mdd') {
    _setMegaProxyFeedback(
      'ok',
      importedCount === 1
        ? '1 Proxy aus Multi-Debrid-Downloader übernommen'
        : `${countLabel} Proxys aus Multi-Debrid-Downloader übernommen`
    );
  } else {
    _setMegaProxyFeedback(
      'ok',
      importedCount === 1
        ? `1 Proxy aus ${fileLabel} importiert`
        : `${countLabel} Proxys aus ${fileLabel} importiert`
    );
  }
}

async function handleImportMegaProxyFile() {
  if (typeof window.api?.importMegaProxyFile !== 'function') return;
  const btn = document.getElementById('megaImportProxyFileBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Importiere…';
  }
  try {
    const result = await window.api.importMegaProxyFile();
    await _applyImportedProxyResult(result, 'file');
  } catch (err) {
    _setMegaProxyFeedback('error', `Proxy-Import fehlgeschlagen: ${err?.message || err}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '.txt importieren';
    }
  }
}

async function handleImportMddProxyList() {
  if (typeof window.api?.importMddProxyList !== 'function') return;
  const btn = document.getElementById('megaImportMddProxiesBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Importiere…';
  }
  try {
    const result = await window.api.importMddProxyList();
    await _applyImportedProxyResult(result, 'mdd');
  } catch (err) {
    _setMegaProxyFeedback('error', `Proxy-Import fehlgeschlagen: ${err?.message || err}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      _syncMegaProxyCardState();
    }
  }
}

async function _renderLogPathsList(el) {
  if (!el || !window.api || !window.api.getLogPaths) return;
  try {
    const paths = await window.api.getLogPaths();
    if (!paths || typeof paths !== 'object') { el.innerHTML = '<span class="hint">Pfade nicht verfügbar.</span>'; return; }
    const entries = [
      ['fileuploader', 'fileuploader.log'],
      ['uploadAudit', 'upload-audit.log'],
      ['debug', 'debug.log'],
      ['accountRotation', 'account-rotation.log'],
      ['doodstreamDebug', 'doodstream-debug.log']
    ];
    el.innerHTML = entries.map(([key, label]) => {
      const p = paths[key] || '';
      return `<div class="log-path-row">
        <span class="log-path-label">${escapeHtml(label)}</span>
        <code class="log-path-code" title="${escapeAttr(p)}">${escapeHtml(p) || '<nicht gesetzt>'}</code>
        <button type="button" class="btn btn-xs btn-secondary log-path-reveal-btn" data-reveal-log="${escapeAttr(key)}" title="Im Explorer zeigen">Zeigen</button>
      </div>`;
    }).join('');
    el.querySelectorAll('[data-reveal-log]').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-reveal-log');
        if (window.api && window.api.revealLogFile) window.api.revealLogFile(target).catch(() => {});
      });
    });
  } catch (err) {
    el.innerHTML = `<span class="hint">Fehler: ${escapeHtml(err.message || String(err))}</span>`;
  }
}

function renderSettings() {
  const container = document.getElementById('settingsHosters');
  container.innerHTML = '';

  const globalSettings = config.globalSettings || {};
  const configuredAccounts = getAvailableHosters();
  const fm = globalSettings.folderMonitor || {};
  const normalizedFm = window.AutomationControl.normalizeAutomationSettings(fm);

  const pageDefinitions = [
    { id: 'allgemein', label: 'Allgemein', group: 'base', icon: 'sliders', description: 'Fenster, Sprache und Updates', search: 'fenster window vordergrund foreground always on top drop target oberfläche interface updates update aktualisierung version language sprache' },
    { id: 'uploads', label: 'Uploads', group: 'base', icon: 'upload', description: 'Leistung und Warteschlange', search: 'upload queue warteschlange waiting fertig completed completion abschluss entfernen remove parallel geschwindigkeit speed limit drossel fortsetzen resume wiederherstellen restore hoster löschen quelldatei' },
    { id: 'mega', label: 'Mega-Import', group: 'base', icon: 'cloud', description: 'Download-Modus, Proxys und CloudDrop-Bridge', search: 'mega import clouddrop bridge direkt senden token remote upload voe byse kette chain real-debrid debrid proxy smartproxy proxy-schwarm swarm unlimited hybrid mdd whitelist 509 temp cache zwischenspeicher speicher worker chunk direkt parallel download-modus' },
    { id: 'automatik', label: 'Automatik', group: 'base', icon: 'clock', description: 'Ordner und Wiederholungen', search: 'automatisch automation automatic retry wiederholen ordner folder monitor überwachen watch dateierweiterungen extensions unterordner subfolders duplikate duplicates abgleich limit' },
    { id: 'benachrichtigungen', label: 'Benachrichtigungen', group: 'connections', icon: 'bell', description: 'Meldungen und Webhooks', search: 'benachrichtigungen notifications webhook discord meldung message ping erwähnung mention batch fertig completed json' },
    { id: 'logs', label: 'Logs & Support', group: 'management', icon: 'files', description: 'Protokolle und Supportpakete', search: 'log logs protokoll logging debug verbose diagnose diagnostics support paket package datei file ordner folder clouddrop sync' },
    { id: 'remote', label: 'MCP-Fernzugriff', group: 'connections', icon: 'monitor', description: 'Zugriff und Freigaben', search: 'remote control fernsteuerung fernzugriff mcp diagnose diagnostics access zugriff lesen read berechtigungen permissions verbindung connection client ordner freigaben' },
    { id: 'backup', label: 'Backup & Übertragen', group: 'management', icon: 'archive', description: 'Sichern, importieren und exportieren', search: 'backup transfer sichern export import online schlüssel key passwort password einstellungen settings accounts übertragen' }
  ];
  const navigationGroups = [{ id: 'base', label: 'Grundlagen' }, { id: 'connections', label: 'Verbindungen' }, { id: 'management', label: 'Verwaltung' }];
  const pageHeader = (title, description) => `
    <header class="settings-page-header">
      <h3>${title}</h3>
      <p>${description}</p>
    </header>`;

  const layout = document.createElement('div');
  layout.className = 'settings-layout settings-layout-grouped';
  layout.innerHTML = `
    <aside class="settings-sidebar settings-sidebar-grouped">
      <header class="settings-sidebar-header">
        <span>Konfiguration</span>
        <h2><svg aria-hidden="true"><use href="#icon-settings"></use></svg><span>Einstellungen</span></h2>
      </header>
      <div class="settings-search-wrap">
        <label for="settingsSearchInput">Schnell finden</label>
        <div class="settings-search-control">
          <span class="settings-search-icon" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false"><circle cx="10.8" cy="10.8" r="5.8"></circle><path d="m15.2 15.2 4.3 4.3"></path></svg></span>
          <input type="search" id="settingsSearchInput" placeholder="Einstellungen durchsuchen" autocomplete="off" spellcheck="false">
        </div>
      </div>
      <div class="settings-sidebar-body">
      <nav class="settings-navigation" aria-label="Einstellungskategorien">
        <span class="settings-nav-indicator" aria-hidden="true"></span>
        ${navigationGroups.map(group => `<section class="settings-navigation-group" aria-label="${group.label}">
          <h3>${group.label}</h3>
          ${pageDefinitions.filter(definition => definition.group === group.id).map(definition => `<button class="settings-nav-button${definition.id === 'allgemein' ? ' active' : ''}" data-settings-page="${definition.id}" data-search="${definition.label.toLowerCase()} ${definition.description.toLowerCase()} ${definition.search}" aria-current="${definition.id === 'allgemein' ? 'page' : 'false'}"><svg aria-hidden="true"><use href="#icon-${definition.icon}"></use></svg><span class="settings-nav-copy"><span class="settings-nav-title">${definition.label}</span><span class="settings-nav-description">${definition.description}</span></span></button>`).join('')}
        </section>`).join('')}
      </nav>
      <div class="settings-search-results" id="settingsSearchResults" role="list" aria-label="Suchergebnisse" hidden></div>
      <p class="settings-search-empty" id="settingsSearchEmpty" hidden>Keine passende Einstellung gefunden.</p>
      </div>
      <span class="settings-search-status" id="settingsSearchStatus" role="status" aria-live="polite"></span>
      <div class="settings-sidebar-status">
        <span class="view-sidebar-section-label">Speicherstatus</span>
        <div class="view-sidebar-summary view-sidebar-summary-block save-feedback" id="saveFeedback" role="status" aria-live="polite">Keine ungespeicherten Änderungen</div>
      </div>
    </aside>
    <div class="settings-content"></div>`;
  container.appendChild(layout);

  const navigation = layout.querySelector('.settings-navigation');
  const content = layout.querySelector('.settings-content');
  const pages = {};
  pageDefinitions.forEach(({ id }) => {
    const page = document.createElement('div');
    page.className = id === 'allgemein' ? 'settings-subpage active' : 'settings-subpage';
    page.dataset.subpage = id;
    pages[id] = page;
    content.appendChild(page);
  });

  pages.allgemein.innerHTML = `
      ${pageHeader('Allgemein', 'Fensterverhalten, Drop-Target und Programmupdates.')}
      <div class="settings-section-label">Oberfläche</div>
      <div class="settings-row language-settings-row" data-settings-keywords="sprache language deutsch englisch english ui oberfläche">
        <label id="languagePickerLabel">Sprache</label>
        <div class="language-picker" id="languagePicker" data-language="${globalSettings.language === 'de' ? 'de' : 'en'}" role="group" aria-labelledby="languagePickerLabel">
          <span class="language-picker-indicator" aria-hidden="true"></span>
          <button type="button" class="language-option" data-language="en" aria-pressed="${globalSettings.language !== 'de'}">
            <span class="language-flag language-flag-en" aria-hidden="true"></span>
            <span>Englisch</span>
          </button>
          <button type="button" class="language-option" data-language="de" aria-pressed="${globalSettings.language === 'de'}">
            <span class="language-flag language-flag-de" aria-hidden="true"></span>
            <span>Deutsch</span>
          </button>
        </div>
        <select class="settings-autosave" id="languageInput" hidden aria-hidden="true" tabindex="-1">
          <option value="en" ${globalSettings.language !== 'de' ? 'selected' : ''}>Englisch</option>
          <option value="de" ${globalSettings.language === 'de' ? 'selected' : ''}>Deutsch</option>
        </select>
      </div>
      <div class="settings-option" data-settings-keywords="immer im vordergrund always on top fenster window oben fixieren">
        <div class="settings-option-copy">
          <label for="alwaysOnTopInput">Immer im Vordergrund</label>
          <span class="settings-option-description">Hält das Programmfenster dauerhaft über anderen Fenstern.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="alwaysOnTopInput" ${(globalSettings.alwaysOnTop ?? alwaysOnTopState) ? 'checked' : ''}>
      </div>
      <div class="settings-option" data-settings-keywords="drop target schwebendes fenster ziehen ablegen drag floating">
        <div class="settings-option-copy">
          <label for="showDropTargetInput">Drop-Target anzeigen</label>
          <span class="settings-option-description">Zeigt ein kleines schwebendes Fenster, auf das du Dateien zum Hochladen ziehen kannst.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="showDropTargetInput" ${globalSettings.showDropTarget ? 'checked' : ''}>
      </div>
      <div class="settings-section-label">Programmupdate</div>
      <div class="settings-row program-update-row program-update-card" data-settings-search-entry data-settings-search-label="Nach Updates suchen" data-settings-keywords="update updates aktualisierung version neu changelog prüfen">
        <div class="program-update-copy">
          <strong class="program-update-title">Nach neuer Version suchen</strong>
          <span class="program-update-description">Verfügbare Updates werden zusammen mit dem Changelog angezeigt.</span>
        </div>
        <button type="button" class="btn btn-xs btn-secondary" id="manualUpdateCheckBtn">Nach Updates suchen</button>
      </div>
  `;
  const folderMonitorHelp = (key, text) => `<span class="settings-help" tabindex="0" role="note" aria-label="${escapeAttr(text)}" data-tooltip="${escapeAttr(text)}" data-folder-monitor-help="${escapeAttr(key)}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"></circle><path d="M9.8 9a2.3 2.3 0 0 1 4.4 1c0 1.8-2.2 2-2.2 3.7"></path><path d="M12 17h.01"></path></svg></span>`;

  pages.uploads.innerHTML = `
      ${pageHeader('Upload-Verhalten', 'Globale Leistung, Warteschlange und Verhalten nach einem erfolgreichen Upload.')}
      <div class="settings-section-label">Leistung</div>
      <div class="settings-row" data-settings-keywords="parallel gleichzeitig verbindungen leistung uploads anzahl">
        <label for="parallelUploadCountInput">Globale parallele Uploads</label>
        <input type="number" class="hs-input settings-autosave" id="parallelUploadCountInput" value="${globalSettings.parallelUploadCount ?? 0}" min="0" max="100">
        <span class="hint">0 = nur die Einstellung des jeweiligen Hosters verwenden</span>
      </div>
      <div class="settings-row" data-settings-keywords="geschwindigkeit speed limit bandbreite drossel mb/s max throttle">
        <label for="globalMaxSpeedMbsInput">Globales Geschwindigkeitslimit</label>
        <input type="text" inputmode="decimal" class="hs-input settings-autosave" id="globalMaxSpeedMbsInput" value="${_formatSpeedMbsValue(globalSettings.globalMaxSpeedKbs)}" autocomplete="off" spellcheck="false">
        <span class="hint">MB/s · 0 = unbegrenzt</span>
      </div>
      <div class="settings-option" data-settings-keywords="hoster limits skalieren parallel accounts verteilen">
        <div class="settings-option-copy">
          <label for="scaleParallelUploadsInput">Hoster-Limits automatisch hochskalieren</label>
          <span class="settings-option-description">Verteilt die globale Parallelität auf vorhandene Accounts eines Hosters.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="scaleParallelUploadsInput" ${globalSettings.scaleParallelUploads ? 'checked' : ''}>
      </div>
      <div class="settings-section-label">Warteschlange</div>
      <div class="settings-option" data-settings-keywords="entfernen löschen fertig liste warteschlange queue abschluss">
        <div class="settings-option-copy">
          <label for="removeFromQueueOnDoneInput">Nach Abschluss aus der Liste entfernen</label>
          <span class="settings-option-description">Erfolgreich hochgeladene Dateien verschwinden automatisch aus der Upload-Liste.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="removeFromQueueOnDoneInput" ${globalSettings.removeFromQueueOnDone ? 'checked' : ''}>
      </div>
      <div class="settings-option" data-settings-keywords="warteschlange queue start wiederherstellen resume neustart">
        <div class="settings-option-copy">
          <label for="resumeQueueOnLaunchInput">Warteschlange beim Start wiederherstellen</label>
          <span class="settings-option-description">Noch nicht abgeschlossene Uploads werden beim nächsten Programmstart erneut angezeigt.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="resumeQueueOnLaunchInput" ${globalSettings.resumeQueueOnLaunch === false ? '' : 'checked'}>
      </div>
      <div class="settings-option" data-settings-keywords="autostart automatisch starten resume countdown warteschlange">
        <div class="settings-option-copy">
          <label for="autoStartRestoredQueueInput">Wiederhergestellte Warteschlange automatisch starten</label>
          <span class="settings-option-description">Startet wartende Uploads nach einem sichtbaren, abbrechbaren Countdown. Fehler und übersprungene Einträge bleiben unangetastet.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="autoStartRestoredQueueInput" ${globalSettings.autoStartRestoredQueue ? 'checked' : ''}>
      </div>
      <div class="settings-section-label">Quelldateien</div>
      <div class="settings-option source-delete-option" data-settings-search-label="Nach erfolgreichem Upload löschen" data-settings-keywords="löschen entfernen quelldatei originaldatei papierkorb delete source">
        <div class="settings-option-copy">
          <label for="deleteSourceAfterSuccessfulUploadInput">Quelldatei nach vollständigem Upload dauerhaft löschen</label>
          <span class="settings-option-description">Löscht die Originaldatei endgültig, sobald alle dafür ausgewählten Hoster erfolgreich abgeschlossen sind. Der Papierkorb wird nicht verwendet.</span>
        </div>
        <input type="checkbox" class="settings-autosave" id="deleteSourceAfterSuccessfulUploadInput" ${globalSettings.deleteSourceAfterSuccessfulUpload ? 'checked' : ''}>
      </div>
      <div class="settings-hoster-pointer" data-settings-search-entry data-settings-search-section="Hoster-Einstellungen" data-settings-search-label="Zu den Accounts wechseln" data-settings-search-control="settingsGoToAccountsBtn" data-settings-keywords="hoster accounts einstellungen wiederholungen geschwindigkeit parallel dateigröße">
        <div class="settings-hoster-pointer-copy"><strong>Einstellungen einzelner Hoster</strong> wie Wiederholungen, Geschwindigkeit, Parallelität, Dateigröße und Logging findest du im <strong>Accounts</strong>-Tab direkt beim jeweiligen Hoster.</div>
        <button type="button" class="btn btn-xs btn-secondary" id="settingsGoToAccountsBtn">Zu den Accounts wechseln</button>
      </div>
  `;
  pages.uploads.querySelector('#settingsGoToAccountsBtn')?.addEventListener('click', () => {
    document.querySelector('.tab[data-view="accounts"]')?.click();
  });

  const megaCfg = globalSettings.mega || {};
  const hasRdKey = megaCfg.hasRealDebridApiKey === true;
  const megaDownloadMode = _normalizeMegaDownloadMode(megaCfg.downloadMode, megaCfg.smartProxyEnabled);
  const megaProxySlots = Math.max(4, Math.min(64, Number(megaCfg.proxyMaxParallelSlots ?? megaCfg.proxyConcurrency ?? 32) || 32));
  const megaProxyRefreshMin = Math.max(5, Math.min(1440, Number(megaCfg.proxyUrlRefreshMinutes ?? 15) || 15));
  const megaCustomProxyCount = _getMegaCustomProxyCount(megaCfg);
  const megaHasCustomProxyUrl = megaCfg.hasCustomProxyUrl === true;
  const megaCustomProxyUrlMasked = String(megaCfg.customProxyUrlMasked || megaCfg.customProxyUrlHost || '').trim();
  const megaMddDetected = megaCfg.mddProxyListDetected === true || megaCfg.hasMddProxyList === true;
  const megaMddCount = Math.max(0, Number(megaCfg.mddProxyListCount) || 0);
  const bridgeCfg = megaCfg.cloudDropBridge && typeof megaCfg.cloudDropBridge === 'object' ? megaCfg.cloudDropBridge : {};
  const hasBridgeToken = bridgeCfg.hasToken === true;
  const bridgeActiveHosters = Array.isArray(cloudDropBridgeLastHostersState?.activeHosters)
    ? cloudDropBridgeLastHostersState.activeHosters
    : getActiveBridgeHosters();
  const bridgeActiveHosterSet = new Set(bridgeActiveHosters);
  const bridgeResolvedHosters = resolveBridgeSelectedHosters(
    cloudDropBridgeLastHostersState?.selectedHosters ?? bridgeCfg.hosters,
    bridgeActiveHosters
  );
  const bridgeSelectedHosters = new Set(bridgeResolvedHosters);
  const bridgeInitialState = cloudDropBridgeLastStatus?.state || (bridgeCfg.enabled === true && hasBridgeToken ? 'connecting' : 'disabled');
  const bridgeInitialLabel = bridgeInitialState === 'connected'
    ? (cloudDropBridgeLastStatus?.accountUsername ? `Verbunden mit Konto ${cloudDropBridgeLastStatus.accountUsername}` : 'Verbunden')
    : bridgeInitialState === 'connecting'
      ? 'Verbindung wird hergestellt…'
      : bridgeInitialState === 'reconnecting'
        ? 'Verbindung wird wiederhergestellt…'
        : bridgeInitialState === 'unauthorized'
          ? 'Token ungültig'
          : bridgeInitialState === 'error'
            ? 'Verbindungsfehler'
            : 'Getrennt';
  pages.mega.innerHTML = `
      ${pageHeader('Mega-Import', 'Steuerung für Proxy-Schwarm, Download-Modus, CloudDrop-Bridge und erweiterte Mega-Optionen.')}
      <div class="settings-section-label">Mega Proxy-Schwarm & Download-Modus</div>
      <div class="mega-proxy-card" id="megaProxyCard" data-mode="${escapeAttr(megaDownloadMode)}">
        <div class="mega-proxy-heading" aria-live="polite">
          <div class="mega-proxy-status-wrap">
            <span class="mega-proxy-heading-label">Proxy-Schwarm</span>
            <strong class="mega-proxy-state" id="megaProxyState" data-state="${megaDownloadMode === 'direct-only' ? 'disabled' : 'idle'}">
              <span class="mega-proxy-dot" aria-hidden="true"></span>
              <span class="mega-proxy-state-text" id="megaProxyStateText">${megaDownloadMode === 'direct-only' ? 'Nur Direkt' : 'Bereit'}</span>
            </strong>
          </div>
          <span class="mega-proxy-saved-meta" id="megaProxySavedMeta" data-saved="${megaCustomProxyCount > 0 ? 'true' : 'false'}">${megaCustomProxyCount > 0 ? `Gespeichert (${_formatUiInteger(megaCustomProxyCount)} ${megaCustomProxyCount === 1 ? 'Proxy' : 'Proxys'})` : 'Keine eigene Liste gespeichert'}</span>
        </div>

        <div class="mega-proxy-field-row" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Download-Modus" data-settings-search-control="megaDownloadMode" data-settings-keywords="download-modus modus proxy schwarm swarm hybrid direkt auto 509 mega">
          <label for="megaDownloadMode">Download-Modus</label>
          <div class="mega-proxy-mode-wrap">
            <div class="settings-select-control mega-mode-select-control">
              <select class="hs-input settings-autosave" id="megaDownloadMode">
                <option value="auto" ${megaDownloadMode === 'auto' ? 'selected' : ''}>Automatisch (Direkt + Proxy-Schwarm bei 509)</option>
                <option value="proxy-swarm" ${megaDownloadMode === 'proxy-swarm' ? 'selected' : ''}>Proxy-Schwarm (Unlimited-Bündelung)</option>
                <option value="hybrid" ${megaDownloadMode === 'hybrid' ? 'selected' : ''}>Hybrid (Direkt + Proxy-Schwarm gleichzeitig)</option>
                <option value="direct-only" ${megaDownloadMode === 'direct-only' ? 'selected' : ''}>Nur Direkt</option>
              </select>
            </div>
            <p class="mega-proxy-hint" id="megaDownloadModeHint">${escapeHtml(_getMegaDownloadModeHint(megaDownloadMode))}</p>
          </div>
        </div>

        <div class="mega-proxy-field-row mega-proxy-dependent" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Parallele Proxy-Verbindungen" data-settings-search-control="megaProxyMaxParallelSlots" data-settings-keywords="parallele proxy verbindungen slots schwarm speed geschwindigkeit gigabit mega">
          <label for="megaProxyMaxParallelSlots">Parallele Proxy-Verbindungen</label>
          <div class="mega-proxy-inline-input">
            <input type="number" class="hs-input settings-autosave" id="megaProxyMaxParallelSlots" min="4" max="64" value="${megaProxySlots}">
            <span class="mega-proxy-hint">4 bis 64 parallele Proxy-Verbindungen pro Datei (Standard: 32, z. B. 32-48 für Gigabit-Leitungen)</span>
          </div>
        </div>

        <div class="mega-proxy-list-block mega-proxy-dependent" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Eigene Proxy-Liste" data-settings-search-control="megaCustomProxiesInput" data-settings-keywords="eigene proxy liste mdd übernehmen importieren txt leeren dpapi socks5 http https mega">
          <div class="mega-proxy-list-header">
            <label for="megaCustomProxiesInput">Eigene Proxy-Liste</label>
            <div class="mega-proxy-list-actions">
              <button type="button" class="btn btn-sm btn-secondary" id="megaImportProxyFileBtn">.txt importieren</button>
              <button type="button" class="btn btn-sm btn-secondary" id="megaImportMddProxiesBtn" ${megaMddDetected && megaMddCount > 0 ? '' : 'hidden'}>${megaMddDetected && megaMddCount > 0 ? `MDD-Proxys übernehmen (${_formatUiInteger(megaMddCount)})` : 'MDD-Proxys übernehmen (0)'}</button>
              <button type="button" class="btn btn-sm btn-secondary" id="megaClearCustomProxiesBtn" ${megaCustomProxyCount > 0 ? '' : 'hidden'}>Liste leeren</button>
            </div>
          </div>
          <textarea class="mega-proxy-textarea settings-autosave" id="megaCustomProxiesInput" rows="4" spellcheck="false" autocomplete="off" placeholder="${escapeAttr(megaCustomProxyCount > 0 ? (megaCustomProxyCount === 1 ? '1 Proxy verschlüsselt gespeichert - leer lassen zum Behalten oder neue Liste einfügen' : `${_formatUiInteger(megaCustomProxyCount)} Proxys verschlüsselt gespeichert - leer lassen zum Behalten oder neue Liste einfügen`) : 'user:pass@ip:port\nip:port:user:pass\nhttp://ip:port\nsocks5://user:pass@ip:port')}"></textarea>
          <input type="hidden" class="settings-autosave" id="megaCustomProxiesActionFlag" value="keep">
          <p class="mega-proxy-hint">Ein Proxy pro Zeile (ip:port, user:pass@ip:port, ip:port:user:pass, http://, https://, socks5://). Wird lokal mit Windows DPAPI verschlüsselt gespeichert.</p>
        </div>

        <div class="mega-proxy-test-bar mega-proxy-dependent" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Proxys testen" data-settings-search-control="megaTestProxiesBtn" data-settings-keywords="proxys testen test prüfen diagnose whitelist server ip 509 geschwindigkeit speed mega">
          <button type="button" class="btn btn-sm btn-secondary" id="megaTestProxiesBtn">Proxys testen</button>
          <span class="mega-proxy-test-summary" id="megaProxyTestSummary" role="status" aria-live="polite">Noch nicht geprüft</span>
        </div>

        <dl class="mega-proxy-test-grid" id="megaProxyTestGrid" aria-live="polite" hidden>
          <div class="mega-proxy-metric">
            <dt>Aktiv / Geprüft</dt>
            <dd id="megaProxyMetricActive">-</dd>
          </div>
          <div class="mega-proxy-metric">
            <dt>Durchschnitt / Bündelung</dt>
            <dd id="megaProxyMetricSpeed">-</dd>
            <span class="mega-proxy-metric-sub" id="megaProxyMetricBundled"></span>
          </div>
          <div class="mega-proxy-metric">
            <dt>Top-Lane</dt>
            <dd id="megaProxyMetricTopLane">-</dd>
          </div>
          <div class="mega-proxy-metric">
            <dt>509-gesperrt</dt>
            <dd id="megaProxyMetric509">-</dd>
            <span class="mega-proxy-metric-sub" id="megaProxyMetric509Sub"></span>
          </div>
        </dl>

        <div class="mega-proxy-warning" id="megaProxyWhitelistWarning" role="alert" hidden>
          <span class="mega-proxy-warning-text" id="megaProxyWhitelistWarningText"></span>
          <button type="button" class="btn btn-sm btn-secondary" id="megaCopyServerIpBtn">IP kopieren</button>
        </div>

        <p class="mega-proxy-feedback" id="megaProxyTestFeedback" role="status" aria-live="polite" hidden></p>

        <div class="mega-proxy-subblock mega-proxy-dependent">
          <div class="mega-proxy-field-row" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Private Proxy-Listen-URL (optional)" data-settings-search-control="megaCustomProxyUrlInput" data-settings-keywords="private proxy listen url link download anbieter mega">
            <label for="megaCustomProxyUrlInput">Private Proxy-Listen-URL (optional)</label>
            <div class="mega-proxy-url-controls">
              <input type="password" class="key-input settings-autosave" id="megaCustomProxyUrlInput" autocomplete="off" spellcheck="false" value="" placeholder="${escapeAttr(megaHasCustomProxyUrl ? (megaCustomProxyUrlMasked ? `Gespeichert: ${megaCustomProxyUrlMasked} (leer lassen zum Behalten)` : 'Gespeichert (leer lassen zum Behalten)') : 'https://proxy-anbieter.beispiel/download/proxies.txt')}">
              <input type="hidden" class="settings-autosave" id="megaCustomProxyUrlActionFlag" value="keep">
              <button type="button" class="btn btn-sm btn-secondary" id="megaClearCustomProxyUrlBtn" ${megaHasCustomProxyUrl ? '' : 'hidden'}>Entfernen</button>
            </div>
          </div>

          <div class="mega-proxy-field-row" data-settings-search-entry data-settings-search-section="Mega Proxy-Schwarm & Download-Modus" data-settings-search-label="Auto-Refresh (Min.)" data-settings-search-control="megaProxyUrlRefreshMinutesInput" data-settings-keywords="auto refresh aktualisieren intervall minuten proxy url mega">
            <label for="megaProxyUrlRefreshMinutesInput">Auto-Refresh (Min.)</label>
            <div class="mega-proxy-inline-input">
              <input type="number" class="hs-input settings-autosave" id="megaProxyUrlRefreshMinutesInput" min="5" max="1440" value="${megaProxyRefreshMin}">
              <span class="mega-proxy-hint">5 bis 1.440 Minuten (Standard: 15)</span>
            </div>
          </div>

          <div class="settings-option" data-settings-keywords="öffentliche proxys public reserve fallback mega">
            <div class="settings-option-copy">
              <label for="megaUsePublicProxyFallback">Öffentliche Proxys nur als Reserve nutzen</label>
              <span class="settings-option-description">Private Proxys haben immer Vorrang. Deaktivieren, um ausschließlich eigene Proxys zu verwenden.</span>
            </div>
            <input type="checkbox" class="settings-autosave" id="megaUsePublicProxyFallback" ${megaCfg.usePublicProxyFallback === false ? '' : 'checked'}>
          </div>
        </div>
      </div>

      <div class="settings-section-label">CloudDrop-Bridge (Direkt vom Browser senden)</div>
      <div class="clouddrop-bridge-card">
        <div class="clouddrop-bridge-heading" aria-live="polite">
          <div class="clouddrop-bridge-status-wrap">
            <span class="clouddrop-bridge-heading-label">Status</span>
            <strong class="clouddrop-bridge-state" id="cloudDropBridgeState" data-state="${escapeAttr(bridgeInitialState)}">
              <span class="clouddrop-bridge-dot" aria-hidden="true"></span>
              <span class="clouddrop-bridge-state-text" id="cloudDropBridgeStateText">${escapeHtml(bridgeInitialLabel)}</span>
            </strong>
          </div>
          <span class="clouddrop-bridge-token-state" id="cloudDropBridgeTokenState" data-saved="${hasBridgeToken ? 'true' : 'false'}">${hasBridgeToken ? 'Token gespeichert' : 'Kein Token gespeichert'}</span>
        </div>
        <p class="clouddrop-bridge-hint">Token in CloudDrop unter Uploader-Bridge erstellen und hier einmalig einfügen.</p>
        <div class="settings-option" data-settings-keywords="bridge clouddrop direkt senden browser aktivieren mega">
          <div class="settings-option-copy">
            <label for="cloudDropBridgeEnabledInput">Bridge aktivieren</label>
            <span class="settings-option-description">Empfängt Dateien direkt aus CloudDrop über eine ausgehende HTTPS-Verbindung ohne offene Ports.</span>
          </div>
          <input type="checkbox" class="settings-autosave" id="cloudDropBridgeEnabledInput" ${bridgeCfg.enabled === true ? 'checked' : ''}>
        </div>
        <div class="clouddrop-bridge-field-row" data-settings-search-entry data-settings-search-section="CloudDrop-Bridge (Direkt vom Browser senden)" data-settings-search-label="Bridge-Token" data-settings-search-control="cloudDropBridgeTokenInput" data-settings-keywords="bridge token clouddrop verbindung testen entfernen cdmhu mega">
          <label for="cloudDropBridgeTokenInput">Bridge-Token</label>
          <div class="clouddrop-bridge-token-controls">
            <input type="password" class="key-input settings-autosave" id="cloudDropBridgeTokenInput" autocomplete="off" spellcheck="false" value="" placeholder="${hasBridgeToken ? 'Gespeichert (leer lassen zum Behalten)' : 'cdmhu_…'}">
            <input type="hidden" class="settings-autosave" id="cloudDropBridgeClearTokenFlag" value="0">
            <button type="button" class="btn btn-xs btn-secondary" id="cloudDropBridgeTestBtn">Verbindung testen</button>
            ${hasBridgeToken ? '<button type="button" class="btn btn-xs btn-secondary" id="cloudDropBridgeClearTokenBtn">Token entfernen</button>' : ''}
          </div>
        </div>
        <div class="clouddrop-bridge-field-row" data-settings-search-entry data-settings-search-section="CloudDrop-Bridge (Direkt vom Browser senden)" data-settings-search-label="Gerätename" data-settings-search-control="cloudDropBridgeClientNameInput" data-settings-keywords="gerätename client name pc clouddrop bridge mega">
          <label for="cloudDropBridgeClientNameInput">Gerätename</label>
          <input type="text" class="key-input settings-autosave" id="cloudDropBridgeClientNameInput" autocomplete="off" spellcheck="false" maxlength="64" value="${escapeAttr(bridgeCfg.clientName || '')}" placeholder="z. B. Arbeits-PC">
        </div>
        <div class="clouddrop-bridge-field-row" data-settings-search-entry data-settings-search-section="CloudDrop-Bridge (Direkt vom Browser senden)" data-settings-search-label="CloudDrop-URL" data-settings-search-control="cloudDropBridgeBaseUrlInput" data-settings-keywords="clouddrop url server adresse bridge mega">
          <label for="cloudDropBridgeBaseUrlInput">CloudDrop-URL</label>
          <input type="url" class="key-input settings-autosave" id="cloudDropBridgeBaseUrlInput" autocomplete="off" spellcheck="false" value="${escapeAttr(bridgeCfg.baseUrl || 'https://clouddrop.cc')}" placeholder="https://clouddrop.cc">
        </div>
        <div class="settings-option" data-settings-keywords="nach übernahme automatisch starten autostart bridge clouddrop mega">
          <div class="settings-option-copy">
            <label for="cloudDropBridgeAutoStartInput">Nach Übernahme automatisch starten</label>
            <span class="settings-option-description">Startet empfangene Dateien direkt oder fügt sie einem laufenden Upload-Batch hinzu.</span>
          </div>
          <input type="checkbox" class="settings-autosave" id="cloudDropBridgeAutoStartInput" ${bridgeCfg.autoStart === false ? '' : 'checked'}>
        </div>
        <div class="settings-option" data-settings-keywords="duplikate überspringen bridge clouddrop mega">
          <div class="settings-option-copy">
            <label for="cloudDropBridgeSkipDuplicatesInput">Duplikate überspringen</label>
            <span class="settings-option-description">Überspringt Dateien, die bereits im Upload-Log oder im Verlauf vorhanden sind.</span>
          </div>
          <input type="checkbox" class="settings-autosave" id="cloudDropBridgeSkipDuplicatesInput" ${bridgeCfg.skipDuplicates === true ? 'checked' : ''}>
        </div>
        <div class="clouddrop-bridge-hosters" data-settings-search-entry data-settings-search-section="CloudDrop-Bridge (Direkt vom Browser senden)" data-settings-search-label="Ziel-Hoster" data-settings-keywords="ziel hoster voe byse vidmoly doodstream bridge clouddrop mega">
          <div class="clouddrop-bridge-hosters-header">
            <span class="clouddrop-bridge-hosters-label">Ziel-Hoster</span>
            <span class="clouddrop-bridge-hosters-count" id="cloudDropBridgeHostersCount">${escapeHtml(_formatBridgeHostersCountText(bridgeResolvedHosters.length, bridgeActiveHosters.length))}</span>
          </div>
          <div class="clouddrop-bridge-hosters-grid">
            ${CLOUDDROP_BRIDGE_HOSTERS.map(item => {
              const safeId = item.id.replace(/[^a-z0-9]/gi, '_');
              const isActive = bridgeActiveHosterSet.has(item.id);
              const isChecked = isActive && bridgeSelectedHosters.has(item.id);
              return `
            <label class="clouddrop-bridge-hoster-option${isActive ? '' : ' is-disabled'}" for="cloudDropBridgeHoster_${safeId}">
              <input type="checkbox" class="clouddrop-bridge-hoster-checkbox" id="cloudDropBridgeHoster_${safeId}" data-bridge-hoster="${item.id}" ${isChecked ? 'checked' : ''} ${isActive ? '' : 'disabled'}>
              <span>${escapeHtml(item.label)}</span>
              <span class="clouddrop-bridge-hoster-note"${isActive ? ' hidden' : ''}>(kein Account)</span>
            </label>`;
            }).join('')}
          </div>
          <p class="clouddrop-bridge-hint">Änderungen werden sofort gespeichert und mit CloudDrop synchronisiert. Mindestens ein aktiver Hoster bleibt ausgewählt.</p>
        </div>
        <dl class="clouddrop-bridge-meta" aria-live="polite">
          <div><dt>Konto</dt><dd id="cloudDropBridgeAccount">-</dd></div>
          <div><dt>Client</dt><dd id="cloudDropBridgeClientName">-</dd></div>
          <div><dt>Zuletzt aktiv</dt><dd id="cloudDropBridgeLastSeen">-</dd></div>
          <div><dt>Letzter empfangener Batch</dt><dd id="cloudDropBridgeLastJob">Noch kein Batch empfangen</dd></div>
        </dl>
        <p class="clouddrop-bridge-feedback" id="cloudDropBridgeTestResult" role="status" aria-live="polite" hidden></p>
        <p class="clouddrop-bridge-error" id="cloudDropBridgeError" role="status" aria-live="polite" hidden></p>
      </div>

      <details class="settings-advanced-details" id="megaAdvancedDetails">
        <summary class="settings-advanced-summary" data-settings-search-section="Temp-Cache & Parallelität" data-settings-search-control="megaMaxDiskGbInput" data-settings-keywords="zwischenspeicher temp cache speicher routing real-debrid mega">
          <span class="settings-advanced-summary-copy">
            <span class="settings-advanced-title">Erweiterte Mega-Optionen (Zwischenspeicher, Routing & Real-Debrid)</span>
            <span class="settings-advanced-subtitle">Temp-Cache, parallele Downloads, VOE/BYSE-Routing und optionaler Real-Debrid API-Key</span>
          </span>
        </summary>
        <div class="settings-advanced-body">
          <div class="settings-section-label">Temp-Cache & Parallelität</div>
          <div class="settings-row" data-settings-keywords="zwischenspeicher temp limit speicher gb cache festplatte mega">
            <label for="megaMaxDiskGbInput">Temp-Limit (GB)</label>
            <input type="number" class="hs-input settings-autosave" id="megaMaxDiskGbInput" value="${megaCfg.maxDiskGb ?? 80}" min="5" max="250">
            <span class="hint">5 bis 250 GB maximaler Temp-Speicher (Standard: 80 GB)</span>
          </div>
          <div class="settings-row" data-settings-keywords="zwischenspeicher max gleichzeitige temp dateien parallel cache mega">
            <label for="megaMaxConcurrentFilesInput">Max. gleichzeitige Temp-Dateien</label>
            <input type="number" class="hs-input settings-autosave" id="megaMaxConcurrentFilesInput" value="${megaCfg.maxConcurrentFiles ?? 12}" min="1" max="100">
            <span class="hint">1 bis 100 Dateien gleichzeitig im Temp-Cache (Standard: 12)</span>
          </div>
          <div class="settings-row" data-settings-keywords="zwischenspeicher parallele mega downloads gleichzeitig temp cache">
            <label for="megaMaxActiveDownloadsInput">Parallele MEGA-Downloads</label>
            <input type="number" class="hs-input settings-autosave" id="megaMaxActiveDownloadsInput" value="${megaCfg.maxActiveMegaDownloads ?? 2}" min="1" max="24">
            <span class="hint">1 bis 24 gleichzeitige Downloads aus MEGA in den Temp-Cache (Standard: 2)</span>
          </div>
          <div class="settings-row" data-settings-keywords="direkt worker verbindungen mega parallel speed geschwindigkeit">
            <label for="megaDirectConcurrencyInput">Direkt-Verbindungen pro Datei</label>
            <input type="number" class="hs-input settings-autosave" id="megaDirectConcurrencyInput" value="${megaCfg.directConcurrency ?? 8}" min="1" max="16">
            <span class="hint">1 bis 16 parallele Verbindungen pro Direkt-Download (Standard: 8)</span>
          </div>
          <div class="settings-row" data-settings-keywords="chunk größe mib direkt download mega">
            <label for="megaDirectChunkSizeMbInput">Direkt-Chunk-Größe (MiB)</label>
            <input type="number" class="hs-input settings-autosave" id="megaDirectChunkSizeMbInput" value="${megaCfg.directChunkSizeMb ?? 16}" min="2" max="32">
            <span class="hint">2 bis 32 MiB pro Direkt-Chunk (Standard: 16 MiB)</span>
          </div>
          <div class="settings-section-label">Hoster-Routing & Qualität</div>
          <div class="settings-option" data-settings-keywords="voe direkt remote upload traffic 509 routing mega">
            <div class="settings-option-copy">
              <label for="megaPreferVoeNativeInput">VOE direkt per Mega Remote-Upload (0 Server-Traffic)</label>
              <span class="settings-option-description">Sendet Mega-Datei-Links direkt an VOE und fällt bei Mega-509 oder Fehlern automatisch auf den Temp-Cache zurück.</span>
            </div>
            <input type="checkbox" class="settings-autosave" id="megaPreferVoeNativeInput" ${megaCfg.preferVoeNative === true ? 'checked' : ''}>
          </div>
          <div class="settings-option" data-settings-keywords="byse voe kette chain remote upload encoding routing mega">
            <div class="settings-option-copy">
              <label for="megaByseViaVoeChainInput">BYSE über VOE-Kette (0 Traffic, doppeltes Encoding)</label>
              <span class="settings-option-description">Standard ist Aus für Originalqualität aus dem Temp-Cache. Aktiviert wartet BYSE auf den VOE-Abschluss und übernimmt die Datei per Remote-Upload.</span>
            </div>
            <input type="checkbox" class="settings-autosave" id="megaByseViaVoeChainInput" ${megaCfg.byseViaVoeChain === true ? 'checked' : ''}>
          </div>
          <div class="settings-section-label">Real-Debrid (optional)</div>
          <div class="settings-row" data-settings-keywords="real-debrid debrid api key token boost fallback beschleuniger mega">
            <label for="megaRealDebridApiKeyInput">Real-Debrid API-Key</label>
            <div class="mega-secret-row">
              <input type="password" class="key-input settings-autosave" id="megaRealDebridApiKeyInput" autocomplete="off" spellcheck="false" value="" placeholder="${hasRdKey ? 'Gespeichert (leer lassen zum Behalten)' : 'Optionalen Real-Debrid API-Key eingeben'}">
              <input type="hidden" class="settings-autosave" id="megaClearRealDebridFlag" value="0">
              ${hasRdKey ? '<button type="button" class="btn btn-xs btn-secondary" id="megaClearRealDebridBtn">Entfernen</button>' : ''}
            </div>
            <span class="hint">Optionaler lokaler Beschleuniger auf deiner Server-IP als Zusatz-Fallback bei Mega-Limits.</span>
          </div>
        </div>
      </details>
  `;

  const clearRdBtn = pages.mega.querySelector('#megaClearRealDebridBtn');
  if (clearRdBtn) {
    clearRdBtn.addEventListener('click', () => {
      const flag = document.getElementById('megaClearRealDebridFlag');
      const input = document.getElementById('megaRealDebridApiKeyInput');
      if (flag) flag.value = '1';
      if (input) {
        input.value = '';
        input.placeholder = 'Wird beim Speichern entfernt';
      }
      clearRdBtn.disabled = true;
      markSettingsDirty();
    });
  }
  const rdInput = pages.mega.querySelector('#megaRealDebridApiKeyInput');
  if (rdInput) {
    rdInput.addEventListener('input', () => {
      const flag = document.getElementById('megaClearRealDebridFlag');
      const btn = document.getElementById('megaClearRealDebridBtn');
      if (flag && rdInput.value.trim()) {
        flag.value = '0';
        const hasSaved = config?.globalSettings?.mega?.hasRealDebridApiKey === true;
        rdInput.placeholder = localizeUiText(hasSaved ? 'Gespeichert (leer lassen zum Behalten)' : 'Optionalen Real-Debrid API-Key eingeben');
        if (btn) btn.disabled = false;
      }
    });
  }
  bindCloudDropBridgeClearTokenButton(pages.mega.querySelector('#cloudDropBridgeClearTokenBtn'));
  const bridgeTokenInput = pages.mega.querySelector('#cloudDropBridgeTokenInput');
  if (bridgeTokenInput) {
    bridgeTokenInput.addEventListener('input', () => {
      const flag = document.getElementById('cloudDropBridgeClearTokenFlag');
      const btn = document.getElementById('cloudDropBridgeClearTokenBtn');
      if (flag && bridgeTokenInput.value.trim()) {
        flag.value = '0';
        const hasSaved = config?.globalSettings?.mega?.cloudDropBridge?.hasToken === true;
        bridgeTokenInput.placeholder = localizeUiText(hasSaved ? 'Gespeichert (leer lassen zum Behalten)' : 'cdmhu_…');
        if (btn) btn.disabled = false;
      }
    });
  }
  pages.mega.querySelector('#cloudDropBridgeTestBtn')?.addEventListener('click', testCloudDropBridgeConnection);
  pages.mega.querySelectorAll('.clouddrop-bridge-hoster-checkbox').forEach((checkbox) => {
    checkbox.addEventListener('change', () => {
      void handleCloudDropBridgeHosterCheckboxChange(checkbox);
    });
  });
  renderCloudDropBridgeStatus(cloudDropBridgeLastStatus);

  const megaModeSelect = pages.mega.querySelector('#megaDownloadMode');
  if (megaModeSelect) {
    megaModeSelect.addEventListener('change', () => {
      _syncMegaProxyCardState();
    });
  }
  const megaCustomProxiesInput = pages.mega.querySelector('#megaCustomProxiesInput');
  if (megaCustomProxiesInput) {
    megaCustomProxiesInput.addEventListener('input', () => {
      const flag = document.getElementById('megaCustomProxiesActionFlag');
      if (flag) {
        flag.value = megaCustomProxiesInput.value.trim().length > 0 ? 'replace' : 'keep';
      }
      _syncMegaProxyCardState();
    });
  }
  const megaClearProxiesBtn = pages.mega.querySelector('#megaClearCustomProxiesBtn');
  if (megaClearProxiesBtn) {
    megaClearProxiesBtn.addEventListener('click', () => {
      const flag = document.getElementById('megaCustomProxiesActionFlag');
      const input = document.getElementById('megaCustomProxiesInput');
      const savedCount = _getMegaCustomProxyCount(config?.globalSettings?.mega);
      if (input) input.value = '';
      if (flag) flag.value = savedCount > 0 ? 'clear' : 'keep';
      _setMegaProxyFeedback('', '');
      _syncMegaProxyCardState();
      markSettingsDirty();
    });
  }
  const megaCustomProxyUrlInput = pages.mega.querySelector('#megaCustomProxyUrlInput');
  if (megaCustomProxyUrlInput) {
    megaCustomProxyUrlInput.addEventListener('input', () => {
      const flag = document.getElementById('megaCustomProxyUrlActionFlag');
      if (flag) {
        flag.value = megaCustomProxyUrlInput.value.trim().length > 0 ? 'replace' : 'keep';
      }
      _syncMegaProxyCardState();
    });
  }
  const megaClearProxyUrlBtn = pages.mega.querySelector('#megaClearCustomProxyUrlBtn');
  if (megaClearProxyUrlBtn) {
    megaClearProxyUrlBtn.addEventListener('click', () => {
      const flag = document.getElementById('megaCustomProxyUrlActionFlag');
      const input = document.getElementById('megaCustomProxyUrlInput');
      if (input) input.value = '';
      if (flag) flag.value = 'clear';
      _syncMegaProxyCardState();
      markSettingsDirty();
    });
  }
  pages.mega.querySelector('#megaImportProxyFileBtn')?.addEventListener('click', handleImportMegaProxyFile);
  pages.mega.querySelector('#megaImportMddProxiesBtn')?.addEventListener('click', handleImportMddProxyList);
  pages.mega.querySelector('#megaTestProxiesBtn')?.addEventListener('click', runMegaProxyTest);
  pages.mega.querySelector('#megaCopyServerIpBtn')?.addEventListener('click', async () => {
    if (!megaProxyLastServerIp) return;
    try {
      await window.api.copyToClipboard(megaProxyLastServerIp);
      showCopyToast('IP kopiert');
    } catch {}
  });
  _syncMegaProxyCardState(megaCfg);
  if (megaProxyLastTestResult) renderMegaProxyTestResult(megaProxyLastTestResult);
  else if (megaProxyLastFeedback) _setMegaProxyFeedback(megaProxyLastFeedback.tone, megaProxyLastFeedback.text);

  pages.automatik.innerHTML = `
      ${pageHeader('Automatik', 'Überwachte Ordner und Wiederholungen für unbeaufsichtigte Uploads.')}
      <section class="automation-status-card" id="automationStatusCard" aria-live="polite">
        <div class="automation-status-header">
          <div class="automation-status-controls">
            <span class="automation-state-badge state-inactive" id="automationStateBadge"><span class="automation-state-dot" aria-hidden="true"></span><span class="automation-state-text">Inaktiv</span></span>
            <button class="btn btn-secondary" id="automationSettingsPauseResumeBtn" type="button">Automatik pausieren</button>
          </div>
          <div class="automation-queue-summary">
            <span class="automation-queue-label">Aktuelle Queue-Auslastung</span>
            <strong class="automation-status-value automation-queue-value" id="automationQueueMeter">0 / 15.000</strong>
            <div class="automation-queue-track" id="automationQueueMeterTrack" role="progressbar" aria-label="Aktuelle Queue-Auslastung" aria-valuemin="0" aria-valuenow="0" aria-valuemax="15000">
              <span class="automation-queue-bar" id="automationQueueMeterBar"></span>
            </div>
          </div>
        </div>
        <p class="automation-pause-notice" id="automationPauseNotice" hidden></p>
        <div class="automation-status-metrics">
          <div class="automation-status-metric"><span>Ordner erreichbar</span><strong class="automation-status-value" id="automationFolderReachable">-</strong></div>
          <div class="automation-status-metric"><span>Heute eingereiht</span><strong class="automation-status-value" id="automationQueuedToday">0</strong></div>
          <div class="automation-status-metric"><span>Letzte erkannte Datei</span><strong class="automation-status-value" id="automationLastDetectedFile">Keine Datei erkannt</strong></div>
        </div>
        <details class="settings-advanced-details settings-advanced-details-inline" id="automationTelemetryDetails">
          <summary class="settings-advanced-summary" data-settings-search-section="Automatik" data-settings-keywords="tageszähler abgleich statistik ordnerüberwachung automatik">
            <span class="settings-advanced-summary-copy">
              <span class="settings-advanced-title">Weitere Tageszähler & Abgleich-Details</span>
            </span>
          </summary>
          <div class="settings-advanced-body">
            <p class="hint">Die Tageszähler zählen Prüfungen und Aufnahmen. Wiederholte Abgleiche derselben Datei werden erneut gezählt.</p>
            <div class="automation-status-metrics">
              <div class="automation-status-metric"><span>Überwachung läuft seit</span><strong class="automation-status-value" id="automationMonitoringSince">Nie</strong></div>
              <div class="automation-status-metric"><span>Dateiprüfungen heute</span><strong class="automation-status-value" id="automationDetectedToday">0</strong></div>
              <div class="automation-status-metric"><span>Übersprungene Prüfungen heute</span><strong class="automation-status-value" id="automationSkippedToday">0</strong></div>
              <div class="automation-status-metric"><span>Zurückstellungen wegen Queue-Limit heute</span><strong class="automation-status-value" id="automationDeferredToday">0</strong></div>
              <div class="automation-status-metric"><span>Letzter Abgleich</span><strong class="automation-status-value" id="automationLastReconcile">Nie</strong></div>
              <div class="automation-status-metric"><span>Nächster Abgleich</span><strong class="automation-status-value" id="automationNextReconcile">Nie</strong></div>
            </div>
          </div>
        </details>
        <div class="automation-status-error" id="automationLastErrorRow" hidden>
          <span>Letzter Fehler</span>
          <strong id="automationLastError"></strong>
        </div>
      </section>
      <div class="automation-form-fields">
      <div class="settings-section-label">Ordnerüberwachung</div>
      <div class="settings-grid-mini automation-main-switch">
        <div class="settings-row checkbox-row folder-monitor-help-row" data-settings-keywords="ordnerüberwachung aktivieren ordner folder monitor überwachen watch">
          <label for="fmEnabledInput">Ordnerüberwachung aktivieren</label>
          <input type="checkbox" class="settings-autosave" id="fmEnabledInput" ${fm.enabled ? 'checked' : ''}>
          ${folderMonitorHelp('enabled', 'Startet die Überwachung nach dem Speichern, wenn ein Ordner ausgewählt ist.')}
        </div>
      </div>
      <div class="settings-row automation-field-row" data-settings-keywords="ordnerpfad ordner folder pfad wählen monitor">
        <label for="fmFolderPathInput">Ordnerpfad</label>
        <div class="automation-inline-controls automation-folder-controls">
        <input type="text" class="key-input settings-autosave" id="fmFolderPathInput" value="${escapeAttr(fm.folderPath || '')}" placeholder="Ordner wählen...">
        <button type="button" class="btn btn-xs btn-secondary" id="fmChooseFolderBtn">Wählen</button>
        </div>
      </div>
      <div class="settings-grid-mini">
        <div class="settings-row checkbox-row folder-monitor-help-row" data-settings-keywords="unterordner subfolders rekursiv ordner">
          <label for="fmRecursiveInput">Unterordner einbeziehen</label>
          <input type="checkbox" class="settings-autosave" id="fmRecursiveInput" ${fm.recursive ? 'checked' : ''}>
          ${folderMonitorHelp('recursive', 'Überwacht zusätzlich alle Unterordner des ausgewählten Ordners.')}
        </div>
        <div class="settings-row checkbox-row folder-monitor-help-row" data-settings-keywords="vorhandene dateien einlesen existing ordner">
          <label for="fmIncludeExistingInput">Vorhandene Dateien einmalig einlesen</label>
          <input type="checkbox" class="settings-autosave" id="fmIncludeExistingInput" ${fm.includeExisting ? 'checked' : ''}>
          ${folderMonitorHelp('existing', 'Bezieht beim Start bereits vorhandene Dateien ein. Bereits hochgeladene Dateien werden weiterhin übersprungen. Regelmäßige Abgleiche prüfen den gesamten Ordner erneut.')}
        </div>
      </div>
      <div class="settings-section-label">Hoster-Vorauswahl ${folderMonitorHelp('hosters', 'Legt die Upload-Ziele für Dateien aus der Ordnerüberwachung fest. Ohne Auswahl ist eine manuelle Bestätigung erforderlich.')}</div>
      <div id="fmHostersContainer">
      ${_buildFolderMonitorHostersHtml(configuredAccounts, fm.hosters || [])}
      </div>
      <div class="settings-section-label">Verhalten</div>
      <div class="settings-grid-mini">
        <div class="settings-row checkbox-row folder-monitor-help-row" data-settings-keywords="auto-upload starten autostart ordner automatisch">
          <label for="fmAutoStartInput">Auto-Upload starten</label>
          <input type="checkbox" class="settings-autosave" id="fmAutoStartInput" ${fm.autoStart !== false ? 'checked' : ''}>
          ${folderMonitorHelp('auto-start', 'Startet neu erkannte Dateien automatisch. Ohne diese Option werden sie nur zur Warteschlange hinzugefügt.')}
        </div>
        <div class="settings-row checkbox-row folder-monitor-help-row" data-settings-keywords="duplikate überspringen duplicates ordner">
          <label for="fmSkipDuplicatesInput">Duplikate überspringen</label>
          <input type="checkbox" class="settings-autosave" id="fmSkipDuplicatesInput" ${fm.skipDuplicates !== false ? 'checked' : ''}>
          ${folderMonitorHelp('duplicates', 'Ignoriert wiederholte Erkennungen desselben Dateipfads während der aktuellen Überwachung.')}
        </div>
      </div>
      <div class="settings-row automation-test-action-row" data-settings-search-entry data-settings-search-section="Verhalten" data-settings-search-label="Ordnerüberwachung testen" data-settings-search-control="automationTestBtn" data-settings-keywords="ordnerüberwachung testen test prüfen scan ordner">
        <div class="automation-test-action-copy">
          <strong>Ordnerüberwachung testen</strong>
          <span class="hint">Prüft den aktuellen Ordner schreibgeschützt mit denselben Regeln.</span>
        </div>
        <button class="btn btn-secondary" id="automationTestBtn" type="button">Ordnerüberwachung testen</button>
      </div>
      <details class="settings-advanced-details" id="automationAdvancedDetails">
        <summary class="settings-advanced-summary" data-settings-search-section="Ordnerüberwachung" data-settings-search-control="fmFilterModeInput" data-settings-keywords="ordner filter dateierweiterungen verzögerung abgleichintervall queue limit">
          <span class="settings-advanced-summary-copy">
            <span class="settings-advanced-title">Erweiterte Ordner-Optionen</span>
            <span class="settings-advanced-subtitle">Dateifilter, Verzögerung, Abgleichintervall und Warteschlangen-Limit</span>
          </span>
        </summary>
        <div class="settings-advanced-body">
          <div class="settings-row automation-field-row" data-settings-keywords="dateierweiterungen filter endungen extensions mp4 mkv avi ordner">
            <label for="fmFilterModeInput">Dateierweiterungen</label>
            <div class="automation-inline-controls automation-filter-controls">
            <span class="automation-select-control">
            <select class="hs-input settings-autosave" id="fmFilterModeInput">
              <option value="include" ${fm.filterMode === 'include' ? 'selected' : ''}>Nur diese</option>
              <option value="exclude" ${fm.filterMode === 'exclude' ? 'selected' : ''}>Alle außer</option>
            </select>
            </span>
            <input type="text" class="key-input settings-autosave" id="fmExtensionsInput" aria-label="Dateierweiterungen" value="${escapeAttr(fm.extensions || '')}" placeholder="mp4,mkv,avi">
            </div>
          </div>
          <div class="settings-row automation-field-row" data-settings-keywords="verzögerung delay sekunden warten ordner">
            <label for="fmDelaySecInput">Verzögerung (Sekunden)</label>
            <div class="automation-field-control">
            <input type="number" class="hs-input settings-autosave" id="fmDelaySecInput" value="${fm.delaySec ?? 3}" min="1" max="300">
            <span class="hint">Warten bis Datei fertig geschrieben</span>
            </div>
          </div>
          <div class="settings-row automation-interval-row automation-field-row" data-settings-keywords="abgleichintervall abgleich intervall minuten sync ordner">
            <label for="fmReconcileIntervalInput">Abgleichintervall</label>
            <span class="automation-select-control">
            <select class="hs-input settings-autosave" id="fmReconcileIntervalInput">
              ${[1, 5, 15, 30, 60].map(value => `<option value="${value}" ${normalizedFm.reconcileIntervalMinutes === value ? 'selected' : ''}>${value === 1 ? '1 Minute' : `${value} Minuten`}</option>`).join('')}
            </select>
            </span>
          </div>
          <div class="settings-row automation-capacity-row automation-field-row" data-settings-keywords="maximale automatische queue größe limit warteschlange ordner">
            <label for="fmQueueLimitInput">Maximale automatische Queue-Größe</label>
            <div class="automation-field-control">
            <input type="number" class="hs-input settings-autosave" id="fmQueueLimitInput" value="${Math.min(50000, normalizedFm.queueLimitJobs)}" min="0" max="50000" step="1">
            <span class="hint">0 = unbegrenzt</span>
            </div>
          </div>
        </div>
      </details>
      <div class="settings-section-label">Wiederholungen nach Fehlern</div>
      <div class="settings-row automation-retry-row automation-field-row" data-settings-keywords="automatische wiederholungsrunden retry wiederholen fehler runden">
        <label for="autoRetryRoundsInput">Automatische Wiederholungsrunden</label>
        <div class="automation-retry-control automation-field-control">
          <input type="number" class="hs-input settings-autosave" id="autoRetryRoundsInput" min="0" max="5" value="${Number(globalSettings.autoRetryRounds) || 0}">
          <span class="hint">0 = aus. Nach Abschluss eines Durchlaufs werden vorübergehende Fehler (z. B. Netzwerk- oder kurze Hoster-Ausfälle) automatisch bis zu N-mal wiederholt.</span>
        </div>
      </div>
      <div class="settings-row automation-retry-row automation-field-row" data-settings-keywords="wartezeit zwischen runden retry pause delay minuten">
        <label for="autoRetryDelayMinInput">Wartezeit zwischen Runden</label>
        <div class="automation-retry-control automation-field-control">
          <input type="number" class="hs-input settings-autosave" id="autoRetryDelayMinInput" min="1" max="120" value="${Number(globalSettings.autoRetryDelayMin) || 5}">
          <span class="hint">Minuten · jede weitere Runde wartet entsprechend länger</span>
        </div>
      </div>
      </div>
  `;

  pages.benachrichtigungen.innerHTML = `
      ${pageHeader('Benachrichtigungen', 'Meldungen nach einem abgeschlossenen Upload-Batch versenden.')}
      <div class="settings-section-label">Webhook</div>
      <div class="settings-row settings-row-wide" data-settings-keywords="webhook adresse discord url json meldung benachrichtigung test">
        <label for="webhookUrlInput">Webhook-Adresse</label>
        <input type="text" class="key-input settings-autosave" id="webhookUrlInput" value="${escapeAttr(globalSettings.webhookUrl || '')}" placeholder="https://discord.com/api/webhooks/… oder eigene URL">
        <button type="button" class="btn btn-xs btn-secondary" id="testWebhookBtn">Test senden</button>
        <span class="hint" id="webhookHint">Nach einem abgeschlossenen Upload-Durchlauf wird eine Zusammenfassung gesendet. Discord-Webhooks werden automatisch erkannt, andere Adressen erhalten JSON.</span>
      </div>
      <div class="settings-row settings-row-wide" data-settings-keywords="discord erwähnung ping mention webhook role here everyone">
        <label for="webhookMentionInput">Discord-Erwähnung</label>
        <input type="text" class="key-input settings-autosave" id="webhookMentionInput" value="${escapeAttr(globalSettings.webhookMention || '')}" placeholder="User-ID, role:ROLLEN-ID, @here oder @everyone">
        <span class="hint">Optional · leer lassen, wenn die Nachricht ohne Ping gesendet werden soll</span>
      </div>
  `;

  pages.logs.innerHTML = `
      ${pageHeader('Logs & Support', 'Protokollierung verwalten, Log-Dateien öffnen und ein bereinigtes Support-Paket erstellen.')}
      <div class="settings-section-label">Upload-Protokoll (Lokal)</div>
      <div class="log-config-fields">
      <div class="settings-row log-file-path-row log-config-row" data-settings-keywords="log datei pfad fileuploader ordner wählen öffnen protokoll">
        <label for="logFilePathInput">Log-Datei-Pfad</label>
        <div class="log-path-controls">
        <input type="text" class="key-input settings-autosave" id="logFilePathInput" value="${escapeAttr(globalSettings.logFilePath || '')}" placeholder="Standardpfad verwenden">
        <button type="button" class="btn btn-xs btn-secondary" id="chooseLogFilePathBtn">Ordner wählen</button>
        <button type="button" class="btn btn-xs btn-secondary" id="openLogFolderBtn" title="Log-Ordner im Explorer öffnen">Öffnen</button>
        </div>
      </div>
      <div class="settings-row log-config-row" data-settings-keywords="log datei modus single daily session pro tag protokoll">
        <label for="logModeInput">Log-Datei-Modus</label>
        <div class="log-mode-controls">
        <span class="settings-select-control">
        <select class="hs-input settings-autosave" id="logModeInput">
          <option value="single" ${(window.LogMode ? window.LogMode.normalizeLogMode(globalSettings) : (globalSettings.logMode || 'single')) === 'single' ? 'selected' : ''}>Eine Datei</option>
          <option value="daily" ${(window.LogMode ? window.LogMode.normalizeLogMode(globalSettings) : (globalSettings.logMode || 'single')) === 'daily' ? 'selected' : ''}>Pro Tag</option>
          <option value="session" ${(window.LogMode ? window.LogMode.normalizeLogMode(globalSettings) : (globalSettings.logMode || 'single')) === 'session' ? 'selected' : ''}>Pro Session</option>
        </select>
        </span>
        <span class="hint">Pro Session = neue Datei bei jedem App-Start; nach komplettem Schließen + erneutem Öffnen beginnt eine neue Session.</span>
        </div>
      </div>
      </div>
      <div class="settings-section-label">Clouddrop-Log-Synchronisierung</div>
      <div class="cloud-log-settings">
        <div class="cloud-log-heading" aria-live="polite">
          <div><span class="cloud-log-heading-label">Status</span><strong class="cloud-log-phase" id="cloudLogPhase" data-phase="disabled">Inaktiv</strong></div>
          <span class="cloud-log-key-state" id="cloudLogKeyState" data-saved="false">Kein API-Key gespeichert</span>
        </div>
        <p class="hint">Erfolgreiche Uploads automatisch als TXT in einem Clouddrop-Ordner mit der öffentlichen IP-Adresse dieses Geräts speichern. Die Übertragung beginnt mit der Aktivierung und folgt dem gewählten Log-Datei-Modus.</p>
        <div class="cloud-log-key-row" data-settings-search-entry data-settings-search-section="Clouddrop-Log-Synchronisierung" data-settings-search-label="Clouddrop-API-Key" data-settings-search-control="cloudLogKeyInput" data-settings-keywords="clouddrop api key token log synchronisierung sync aktivieren ip">
          <label for="cloudLogKeyInput">Clouddrop-API-Key</label>
          <input type="password" class="key-input" id="cloudLogKeyInput" autocomplete="off" spellcheck="false" placeholder="API-Key eingeben">
          <div class="cloud-log-key-actions">
          <button class="btn btn-secondary" type="button" id="cloudLogActivateBtn">Prüfen und aktivieren</button>
          <button class="btn btn-secondary" type="button" id="cloudLogDisableBtn">Deaktivieren</button>
          </div>
        </div>
        <p class="hint">API-Key ohne Zielordner-Bindung verwenden. Bei der Prüfung wird eine leere Testdatei im IP-Ordner erstellt. Die öffentliche IP wird über ipify ermittelt.</p>
        <dl class="cloud-log-status" aria-live="polite">
          <div><dt>IP-Ordner</dt><dd id="cloudLogIp">-</dd></div>
          <div><dt>Zuletzt synchronisiert</dt><dd id="cloudLogLastSync">-</dd></div>
          <div><dt>Ausstehende Log-Dateien</dt><dd id="cloudLogPending">0</dd></div>
        </dl>
        <div class="cloud-log-backfill" data-settings-search-entry data-settings-search-section="Clouddrop-Log-Synchronisierung" data-settings-search-label="Vorhandene Upload-Logs nachsynchronisieren" data-settings-search-control="cloudLogBackfillBtn" data-settings-keywords="vorhandene upload logs nachsynchronisieren backfill sync clouddrop">
          <div><strong>Vorhandene Upload-Logs</strong><p class="hint">Überträgt fehlende Einträge aus der aktuellen lokalen Log-Datei. Bereits übernommene Einträge werden übersprungen; laufende Uploads bleiben aktiv.</p></div>
          <button class="btn btn-secondary" type="button" id="cloudLogBackfillBtn" disabled>Vorhandenes Log nachsynchronisieren</button>
          <p class="hint" id="cloudLogBackfillResult" role="status" hidden></p>
        </div>
        <p class="hint" id="cloudLogError" role="status" hidden></p>
      </div>
      <div class="settings-section-label">Support & Diagnose</div>
      <div class="settings-diagnostics-card">
        <div class="settings-row support-bundle-row" data-settings-search-entry data-settings-search-section="Support & Diagnose" data-settings-search-label="Support-Paket" data-settings-search-control="createSupportBundleBtn" data-settings-keywords="support paket diagnose bundle exportieren log txt">
          <label>Support-Paket</label>
          <button type="button" class="btn btn-xs btn-secondary" id="createSupportBundleBtn" title="Sammelt alle Logs + sanitierte Config (Credentials maskiert) + App-Versionen in eine einzelne .txt-Datei zum Teilen.">Diagnose-Paket exportieren</button>
          <span class="hint" id="supportBundleHint">Eine .txt-Datei mit Logs und bereinigten Einstellungen. Passwörter und API-Keys werden vor dem Speichern unkenntlich gemacht.</span>
        </div>
        <div class="settings-option verbose-logging-option" data-settings-keywords="verbose logging debug protokoll log fehleranalyse">
          <div class="settings-option-copy">
            <label for="logVerboseInput">Ausführliches Debug-Protokoll (Verbose Logging)</label>
            <span class="settings-option-description">Schreibt zusätzliche Fehlerdetails in debug.log. Nur bei Fehlersuche aktivieren.</span>
          </div>
          <input type="checkbox" class="settings-autosave" id="logVerboseInput" ${globalSettings.logVerbose ? 'checked' : ''}>
        </div>
        <div class="settings-row" id="logPathsBlock" data-settings-keywords="log dateien pfade explorer debug audit">
          <label>Log-Dateien</label>
          <div class="log-paths-list" id="logPathsList">
            <span class="hint">Wird geladen…</span>
          </div>
        </div>
      </div>
  `;

  pages.remote.innerHTML = `
      ${pageHeader('MCP-Fernzugriff', 'App-Funktionen über einen freigegebenen MCP-Client steuern.')}
      ${window.renderMcpSettings ? window.renderMcpSettings() : ''}
  `;

  pages.backup.innerHTML = `
      ${pageHeader('Backup & Übertragen', 'Accounts und Einstellungen sichern oder auf ein anderes Gerät übernehmen.')}
      <p class="hint" style="margin:0 0 10px">Der Upload-Verlauf wird nicht übertragen und bleibt auf diesem Gerät.</p>
      <section class="online-backup-panel" aria-labelledby="onlineBackupHeading">
        <div>
          <h3 id="onlineBackupHeading">Verschlüsseltes Online-Backup</h3>
          <p>Die Verschlüsselung findet ausschließlich auf diesem Gerät statt. Der Server speichert nur verschlüsselte Daten.</p>
        </div>
        <section class="online-backup-module" aria-labelledby="onlineBackupCreateHeading">
          <h4 id="onlineBackupCreateHeading">Schlüssel erstellen</h4>
        <footer class="online-backup-footer" data-settings-search-entry data-settings-search-section="Online-Backup" data-settings-search-label="Neuen Schlüssel erzeugen" data-settings-keywords="online backup schlüssel key erstellen erzeugen gültigkeit sichern">
          <div class="online-backup-retention-field">
            <label for="onlineBackupRetentionSelect">Gültigkeitsdauer</label>
            <span class="online-backup-retention-select">
              <select id="onlineBackupRetentionSelect">
                <option value="1d">24 Stunden</option>
                <option value="3d">3 Tage</option>
                <option value="7d">7 Tage</option>
                <option value="31d">31 Tage</option>
                <option value="forever" selected>Unbegrenzt (Standard)</option>
              </select>
            </span>
          </div>
          <button class="btn btn-primary" id="createOnlineBackupBtn">Neuen Schlüssel erzeugen</button>
        </footer>
        </section>
        <section class="online-backup-module" aria-labelledby="onlineBackupImportHeading">
          <h4 id="onlineBackupImportHeading">Schlüssel importieren</h4>
          <div class="online-backup-key-row" data-settings-search-entry data-settings-search-section="Online-Backup" data-settings-search-label="Schlüssel importieren" data-settings-keywords="online backup schlüssel key importieren wiederherstellen">
            <label for="onlineBackupKeyInput">Online-Schlüssel</label>
            <input type="password" class="key-input" id="onlineBackupKeyInput" maxlength="75" pattern="MHU2-[A-Za-z0-9_-]{70}" spellcheck="false" autocomplete="off" placeholder="MHU2-…">
            <button class="btn btn-secondary" id="restoreOnlineBackupBtn" disabled>Importieren</button>
          </div>
        </section>
        <p class="online-backup-warning">Behandle den Schlüssel wie ein Passwort. Wer ihn besitzt, kann die verschlüsselten Einstellungen entschlüsseln.</p>
        <div class="online-backup-status" id="onlineBackupStatus" role="status" aria-live="polite"></div>
        <section class="online-backup-module online-backup-managed" aria-labelledby="managedOnlineBackupHeading" data-settings-search-entry data-settings-search-section="Online-Backup" data-settings-search-label="Online-Backups verwalten" data-settings-search-control="managedOnlineBackupHeading" data-settings-keywords="online backup verwalten löschen gerät liste">
          <h4 id="managedOnlineBackupHeading" tabindex="-1">Auf diesem Gerät erstellt</h4>
          <div class="online-backup-managed-list" id="managedOnlineBackupList"></div>
          <div class="online-backup-refresh-status" id="managedOnlineBackupRefreshStatus" role="status" hidden>
            <span id="managedOnlineBackupRefreshMessage"></span>
            <button class="btn btn-secondary" id="reloadManagedOnlineBackupsBtn" type="button">Erneut laden</button>
          </div>
        </section>
      </section>
      <div class="settings-section-label">Lokales Datei-Backup</div>
      <section class="online-backup-module local-backup-module" aria-label="Lokales Datei-Backup">
        <label class="local-backup-toggle" for="protectLocalBackupInput" data-settings-search-entry data-settings-search-section="Lokales Datei-Backup" data-settings-search-label="Mit eigenem Passwort schützen" data-settings-search-control="protectLocalBackupInput" data-settings-keywords="passwort password schützen verschlüsseln backup lokal datei export">
          <span class="local-backup-toggle-copy">
            <span class="local-backup-toggle-title">Mit eigenem Passwort schützen</span>
            <span class="local-backup-toggle-hint">Gilt für den Export. Ohne dieses Passwort kann das Backup nicht importiert werden; beim Import wird es automatisch abgefragt.</span>
          </span>
          <input type="checkbox" id="protectLocalBackupInput">
        </label>
        <div class="local-backup-password-collapse" id="localBackupPasswordFields" aria-hidden="true" inert>
        <div class="local-backup-password-fields">
          <label class="local-backup-field" for="localBackupPasswordInput">
            <span>Passwort</span>
            <input type="password" class="key-input" id="localBackupPasswordInput" minlength="8" maxlength="1024" autocomplete="new-password" placeholder="Mindestens 8 Zeichen">
          </label>
          <label class="local-backup-field" for="localBackupPasswordConfirmInput">
            <span>Passwort wiederholen</span>
            <input type="password" class="key-input" id="localBackupPasswordConfirmInput" minlength="8" maxlength="1024" autocomplete="new-password" placeholder="Passwort erneut eingeben">
          </label>
        </div>
        </div>
        <footer class="online-backup-footer backup-file-actions">
          <button class="btn btn-secondary" id="importBackupBtn" data-settings-search-entry data-settings-search-section="Lokales Datei-Backup" data-settings-search-label="Datei importieren" data-settings-keywords="backup datei importieren mhu json wiederherstellen laden">Datei importieren</button>
          <button class="btn btn-primary" id="exportBackupBtn" data-settings-search-entry data-settings-search-section="Lokales Datei-Backup" data-settings-search-label="Datei exportieren" data-settings-keywords="backup datei exportieren sichern mhu speichern">Datei exportieren</button>
        </footer>
      </section>
  `;

  const activateSettingsPage = (target, focus = false) => {
    const activeButton = navigation.querySelector(`[data-settings-page="${target}"]`);
    if (!activeButton || activeButton.hidden) return;
    const indicator = navigation.querySelector('.settings-nav-indicator');
    if (indicator) indicator.hidden = false;
    navigation.querySelectorAll('.settings-nav-button').forEach((button) => {
      const active = button === activeButton;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
    });
    Object.values(pages).forEach((page) => {
      page.classList.toggle('active', page.dataset.subpage === target);
    });
    _syncSidebarIndicator(activeButton);
    if (focus) activeButton.focus();
    content.scrollTop = 0;
    if (target === 'backup') loadManagedOnlineBackups();
    syncSettingsSaveState();
  };

  const normalizeSettingsSearchText = (value) => String(value || '')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase(getUiLocale())
    .replace(/ß/gu, 'ss')
    .replace(/ae/gu, 'a')
    .replace(/oe/gu, 'o')
    .replace(/ue/gu, 'u');
  const stableSettingsSectionLabel = (element) => {
    const clone = element.cloneNode(true);
    clone.querySelectorAll('.panel-status').forEach(status => status.remove());
    return clone.textContent.trim();
  };
  const SETTINGS_SEARCH_ENTRY_SELECTOR = '.settings-row, .settings-option, .mega-proxy-field-row, .mega-proxy-list-block, .mega-proxy-test-bar, .clouddrop-bridge-field-row, .clouddrop-bridge-hosters, .local-backup-toggle, .cloud-log-key-row, .cloud-log-backfill, .settings-advanced-summary, [data-settings-search-entry]';
  const splitSearchWords = (value) => String(value || '').split(/[^a-z0-9]+/u).filter(Boolean);
  const uniqueNormalized = (values) => [...new Set(values.map(normalizeSettingsSearchText).filter(Boolean))];
  const searchEntries = [];
  const pageSearchFallbacks = [];
  pageDefinitions.forEach((definition) => {
    const page = pages[definition.id];
    let section = definition.label;
    let entryIndex = 0;
    const englishPage = window.I18n.translateText(definition.label, 'en');
    const englishPageDesc = window.I18n.translateText(definition.description, 'en');
    const pageHeaderEl = page.querySelector('.settings-page-header') || page;
    const pageVariants = uniqueNormalized([definition.label, englishPage]);
    const pageWords = pageVariants.map(splitSearchWords);
    const fallbackTitleVariants = uniqueNormalized([definition.description, englishPageDesc]);
    pageSearchFallbacks.push({
      pageId: definition.id,
      pageLabel: definition.label,
      section: definition.label,
      title: definition.description,
      targetElement: pageHeaderEl,
      targetControl: null,
      isFallback: true,
      order: pageSearchFallbacks.length,
      titleVariants: fallbackTitleVariants,
      titleWords: fallbackTitleVariants.map(splitSearchWords),
      sectionVariants: pageVariants,
      sectionWords: pageWords,
      pageVariants,
      pageWords,
      keywordTokens: splitSearchWords(normalizeSettingsSearchText(definition.search || '')),
      descriptionVariants: [],
      descriptionWords: [],
      searchText: normalizeSettingsSearchText([
        definition.label,
        definition.description,
        definition.search || '',
        englishPage,
        englishPageDesc
      ].join(' '))
    });
    page.querySelectorAll(`.settings-section-label, ${SETTINGS_SEARCH_ENTRY_SELECTOR}`).forEach((element) => {
      if (element.classList.contains('settings-section-label')) {
        section = stableSettingsSectionLabel(element);
        return;
      }
      const explicitEntry = element.hasAttribute('data-settings-search-entry');
      if (!explicitEntry && element.parentElement?.closest(SETTINGS_SEARCH_ENTRY_SELECTOR)) return;
      const label = element.querySelector('label');
      const sourceTitle = element.dataset.settingsSearchLabel
        || element.querySelector('.settings-advanced-title')?.textContent.trim()
        || label?.textContent.trim()
        || element.textContent.trim();
      if (!sourceTitle) return;
      const sourceDescription = element.querySelector('.settings-option-description, .hint, .mega-proxy-hint, .clouddrop-bridge-hint, .local-backup-toggle-hint, .mcp-permission-description, .settings-advanced-subtitle')?.textContent.trim() || '';
      const sourceSection = element.dataset.settingsSearchSection || section;
      const sourceKeywords = `${element.dataset.settingsKeywords || ''} ${element.dataset.settingsSearchKeywords || ''}`.trim();
      const englishTitle = window.I18n.translateText(sourceTitle, 'en');
      const englishDescription = window.I18n.translateText(sourceDescription, 'en');
      const englishSection = window.I18n.translateText(sourceSection, 'en');
      const targetControl = element.dataset.settingsSearchControl
        ? document.getElementById(element.dataset.settingsSearchControl)
        : (label?.htmlFor
          ? document.getElementById(label.htmlFor)
          : (element.matches('input, select, textarea, button, summary') ? element : element.querySelector('input, select, textarea, button')));
      if (!element.id) element.id = `settings-search-target-${definition.id}-${entryIndex++}`;
      const titleVariants = uniqueNormalized([sourceTitle, englishTitle]);
      const sectionVariants = uniqueNormalized([sourceSection, englishSection]);
      const descriptionVariants = uniqueNormalized([sourceDescription, englishDescription]);
      searchEntries.push({
        pageId: definition.id,
        pageLabel: definition.label,
        section: sourceSection,
        title: sourceTitle,
        targetElement: element,
        targetControl,
        isFallback: false,
        order: searchEntries.length,
        titleVariants,
        titleWords: titleVariants.map(splitSearchWords),
        sectionVariants,
        sectionWords: sectionVariants.map(splitSearchWords),
        pageVariants,
        pageWords,
        keywordTokens: splitSearchWords(normalizeSettingsSearchText(sourceKeywords)),
        descriptionVariants,
        descriptionWords: descriptionVariants.map(splitSearchWords),
        searchText: normalizeSettingsSearchText([
          definition.label,
          sourceSection,
          sourceTitle,
          sourceDescription,
          sourceKeywords,
          englishPage,
          englishSection,
          englishTitle,
          englishDescription
        ].join(' '))
      });
    });
  });

  const scoreFieldMatch = (variants, wordLists, term, weights) => {
    let best = 0;
    for (let i = 0; i < variants.length; i++) {
      const text = variants[i];
      if (!text.includes(term)) continue;
      const words = wordLists[i];
      if (text === term && weights.exact > best) best = weights.exact;
      else if (text.startsWith(term) && weights.prefix > best) best = weights.prefix;
      if (words.includes(term)) {
        if (weights.wordExact > best) best = weights.wordExact;
      } else if (words.some(word => word.startsWith(term))) {
        if (weights.wordPrefix > best) best = weights.wordPrefix;
      } else if (weights.substring > best) {
        best = weights.substring;
      }
    }
    return best;
  };

  const scoreSettingsSearchEntry = (entry, normalizedTerms, fullNormalizedQuery) => {
    let score = 0;
    if (fullNormalizedQuery) {
      score += scoreFieldMatch(entry.titleVariants, entry.titleWords, fullNormalizedQuery, {
        exact: 600,
        prefix: 350,
        wordExact: 260,
        wordPrefix: 180,
        substring: 90
      });
    }
    for (const term of normalizedTerms) {
      score += scoreFieldMatch(entry.titleVariants, entry.titleWords, term, {
        exact: 450,
        prefix: 360,
        wordExact: 320,
        wordPrefix: 240,
        substring: 110
      });
      score += scoreFieldMatch(entry.sectionVariants, entry.sectionWords, term, {
        exact: 130,
        prefix: 110,
        wordExact: 95,
        wordPrefix: 75,
        substring: 30
      });
      score += scoreFieldMatch(entry.pageVariants, entry.pageWords, term, {
        exact: 80,
        prefix: 65,
        wordExact: 55,
        wordPrefix: 40,
        substring: 15
      });
      let keywordBest = 0;
      for (const kw of entry.keywordTokens) {
        if (kw === term) {
          keywordBest = 70;
          break;
        }
        if (kw.startsWith(term) && keywordBest < 45) keywordBest = 45;
        else if (kw.includes(term) && keywordBest < 18) keywordBest = 18;
      }
      score += keywordBest;
      score += scoreFieldMatch(entry.descriptionVariants, entry.descriptionWords, term, {
        exact: 35,
        prefix: 28,
        wordExact: 25,
        wordPrefix: 15,
        substring: 5
      });
    }
    if (entry.targetControl && (entry.targetControl.disabled || entry.targetControl.closest('[inert]'))) {
      score -= 30;
    }
    if (entry.isFallback) score -= 60;
    return score;
  };

  const appendSettingsSearchHighlight = (container, text, tokens) => {
    const source = String(text || '');
    const normalizedTokens = tokens.map(normalizeSettingsSearchText).filter(Boolean);
    if (normalizedTokens.length === 0) {
      container.append(source);
      return;
    }
    let normalizedSource = '';
    const sourceRanges = [];
    for (let offset = 0; offset < source.length;) {
      const character = String.fromCodePoint(source.codePointAt(offset));
      const end = offset + character.length;
      const normalizedCharacter = normalizeSettingsSearchText(character);
      normalizedSource += normalizedCharacter;
      for (let index = 0; index < normalizedCharacter.length; index++) sourceRanges.push({ start: offset, end });
      offset = end;
    }
    const matches = [];
    for (const token of normalizedTokens) {
      let start = 0;
      while (start < normalizedSource.length) {
        const index = normalizedSource.indexOf(token, start);
        if (index < 0) break;
        const first = sourceRanges[index];
        const last = sourceRanges[index + token.length - 1];
        if (first && last) matches.push({ start: first.start, end: last.end });
        start = index + Math.max(1, token.length);
      }
    }
    matches.sort((left, right) => left.start - right.start || left.end - right.end);
    const merged = [];
    for (const match of matches) {
      const previous = merged.at(-1);
      if (previous && match.start <= previous.end) previous.end = Math.max(previous.end, match.end);
      else merged.push({ ...match });
    }
    let cursor = 0;
    for (const match of merged) {
      if (match.start > cursor) container.append(source.slice(cursor, match.start));
      if (match.end > match.start) {
        const mark = document.createElement('mark');
        mark.textContent = source.slice(match.start, match.end);
        container.appendChild(mark);
      }
      cursor = Math.max(cursor, match.end);
    }
    if (cursor < source.length) container.append(source.slice(cursor));
  };

  const showSettingsNavigation = () => {
    navigation.hidden = false;
    layout.querySelector('#settingsSearchResults').hidden = true;
    layout.querySelector('#settingsSearchEmpty').hidden = true;
    _syncSidebarIndicator(navigation.querySelector('.settings-nav-button.active'), true);
  };

  let currentSearchMatches = [];
  let activeSearchResultIndex = -1;

  const syncActiveSearchResult = (nextIndex, focusButton = false) => {
    const results = layout.querySelector('#settingsSearchResults');
    const buttons = [...results.querySelectorAll('.settings-search-result')];
    if (buttons.length === 0) {
      activeSearchResultIndex = -1;
      return;
    }
    const clamped = ((nextIndex % buttons.length) + buttons.length) % buttons.length;
    activeSearchResultIndex = clamped;
    buttons.forEach((button, index) => {
      const active = index === clamped;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    const activeButton = buttons[clamped];
    activeButton.scrollIntoView({ block: 'nearest' });
    if (focusButton) activeButton.focus();
  };

  let activeSearchHighlightTimer = null;
  const isFocusableSettingsControl = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.disabled || el.hidden) return false;
    if (el.closest('[inert]') || el.closest('[hidden]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  const resolveSettingsFocusTarget = (entry) => {
    if (isFocusableSettingsControl(entry.targetControl)) return entry.targetControl;
    const focusSelector = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])';
    const scopes = [
      entry.targetElement,
      entry.targetElement?.closest('.mcp-card, .mega-proxy-card, .clouddrop-bridge-card, .online-backup-module, .settings-diagnostics-card, .automation-status-card, details, section'),
      pages[entry.pageId]
    ];
    for (const scope of scopes) {
      if (!scope) continue;
      const candidates = scope.querySelectorAll(focusSelector);
      for (const candidate of candidates) {
        if (isFocusableSettingsControl(candidate)) return candidate;
      }
    }
    if (entry.targetElement instanceof HTMLElement) {
      if (!entry.targetElement.hasAttribute('tabindex')) entry.targetElement.setAttribute('tabindex', '-1');
      return entry.targetElement;
    }
    return null;
  };

  const openSettingsSearchEntry = (entry) => {
    if (!entry) return;
    searchInput.value = '';
    currentSearchMatches = [];
    activeSearchResultIndex = -1;
    showSettingsNavigation();
    activateSettingsPage(entry.pageId);
    let ancestor = entry.targetElement?.parentElement;
    while (ancestor && ancestor !== content) {
      if (ancestor.tagName === 'DETAILS') ancestor.open = true;
      ancestor = ancestor.parentElement;
    }
    if (entry.targetElement?.tagName === 'DETAILS') entry.targetElement.open = true;
    requestAnimationFrame(() => {
      if (activeSearchHighlightTimer) {
        clearTimeout(activeSearchHighlightTimer);
        activeSearchHighlightTimer = null;
      }
      content.querySelectorAll('.settings-search-target-highlight, .settings-search-hit-highlight').forEach(el => {
        el.classList.remove('settings-search-target-highlight', 'settings-search-hit-highlight');
      });
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
      entry.targetElement.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
      void entry.targetElement.offsetWidth;
      entry.targetElement.classList.add('settings-search-target-highlight', 'settings-search-hit-highlight');
      const focusTarget = resolveSettingsFocusTarget(entry);
      if (focusTarget) focusTarget.focus({ preventScroll: true });
      activeSearchHighlightTimer = setTimeout(() => {
        entry.targetElement.classList.remove('settings-search-target-highlight', 'settings-search-hit-highlight');
        activeSearchHighlightTimer = null;
      }, 1800);
    });
  };

  const renderSettingsSearchResults = (query) => {
    const results = layout.querySelector('#settingsSearchResults');
    const empty = layout.querySelector('#settingsSearchEmpty');
    const status = layout.querySelector('#settingsSearchStatus');
    const rawTokens = query.trim().split(/\s+/u).filter(Boolean);
    const normalizedTokens = rawTokens.map(normalizeSettingsSearchText);
    if (normalizedTokens.length === 0) {
      currentSearchMatches = [];
      activeSearchResultIndex = -1;
      results.replaceChildren();
      status.textContent = '';
      showSettingsNavigation();
      return;
    }
    const fullNormalizedQuery = normalizeSettingsSearchText(query.trim());
    const matches = searchEntries.filter(entry => normalizedTokens.every(token => entry.searchText.includes(token)));
    const matchedPages = new Set(matches.map(entry => entry.pageId));
    for (const fallback of pageSearchFallbacks) {
      if (!matchedPages.has(fallback.pageId) && normalizedTokens.every(token => fallback.searchText.includes(token))) {
        matches.push(fallback);
      }
    }
    const scored = matches.map(entry => ({
      entry,
      score: scoreSettingsSearchEntry(entry, normalizedTokens, fullNormalizedQuery)
    }));
    scored.sort((left, right) => right.score - left.score || Number(left.entry.isFallback) - Number(right.entry.isFallback) || left.entry.order - right.entry.order);
    const orderedMatches = scored.map(item => item.entry);
    currentSearchMatches = orderedMatches;
    navigation.hidden = true;
    results.hidden = orderedMatches.length === 0;
    empty.hidden = orderedMatches.length > 0;
    status.textContent = `${localizeUiText('Suchergebnisse:')} ${_formatUiInteger(orderedMatches.length)}`;
    results.replaceChildren();
    orderedMatches.forEach((entry, matchIndex) => {
      const item = document.createElement('div');
      item.className = 'settings-search-result-item';
      item.setAttribute('role', 'listitem');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'settings-search-result';
      button.setAttribute('aria-selected', matchIndex === 0 ? 'true' : 'false');
      if (matchIndex === 0) button.classList.add('active');
      const path = document.createElement('span');
      path.className = 'settings-search-result-path';
      const segments = [entry.pageLabel, entry.section, entry.title].filter((segment, idx, arr) => segment && (idx === 0 || segment !== arr[idx - 1])).map(localizeUiText);
      segments.forEach((segment, index) => {
        if (index > 0) {
          const separator = document.createElement('span');
          separator.className = 'settings-search-result-separator';
          separator.textContent = ' → ';
          separator.setAttribute('aria-hidden', 'true');
          path.appendChild(separator);
        }
        appendSettingsSearchHighlight(path, segment, rawTokens);
      });
      button.appendChild(path);
      button.addEventListener('click', () => openSettingsSearchEntry(entry));
      button.addEventListener('mouseenter', () => syncActiveSearchResult(matchIndex, false));
      item.appendChild(button);
      results.appendChild(item);
    });
    activeSearchResultIndex = orderedMatches.length > 0 ? 0 : -1;
  };

  navigation.addEventListener('click', (event) => {
    const button = event.target.closest('[data-settings-page]');
    if (button) activateSettingsPage(button.dataset.settingsPage);
  });

  navigation.addEventListener('keydown', (event) => {
    const button = event.target.closest('[data-settings-page]');
    if (!button || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const visibleButtons = [...navigation.querySelectorAll('.settings-nav-button')].filter((item) => !item.hidden);
    const currentIndex = visibleButtons.indexOf(button);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % visibleButtons.length;
    if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + visibleButtons.length) % visibleButtons.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = visibleButtons.length - 1;
    event.preventDefault();
    activateSettingsPage(visibleButtons[nextIndex].dataset.settingsPage, true);
  });

  const searchInput = layout.querySelector('#settingsSearchInput');
  const searchResults = layout.querySelector('#settingsSearchResults');
  searchInput.addEventListener('input', () => {
    renderSettingsSearchResults(searchInput.value);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (searchInput.value) {
        event.preventDefault();
        event.stopPropagation();
        searchInput.value = '';
        renderSettingsSearchResults('');
      }
      return;
    }
    if (currentSearchMatches.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      syncActiveSearchResult(activeSearchResultIndex < 0 ? 0 : activeSearchResultIndex + 1, false);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      syncActiveSearchResult(activeSearchResultIndex <= 0 ? currentSearchMatches.length - 1 : activeSearchResultIndex - 1, false);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      openSettingsSearchEntry(currentSearchMatches[Math.max(0, activeSearchResultIndex)]);
    }
  });
  searchResults.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      searchInput.value = '';
      renderSettingsSearchResults('');
      searchInput.focus();
      return;
    }
    if (currentSearchMatches.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      syncActiveSearchResult(activeSearchResultIndex + 1, true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (activeSearchResultIndex <= 0) {
        searchInput.focus();
      } else {
        syncActiveSearchResult(activeSearchResultIndex - 1, true);
      }
    }
  });

  _renderLogPathsList(document.getElementById('logPathsList'));
  void refreshCloudLogStatus();
  void refreshCloudDropBridgeStatus();
  void window.bindMcpSettings?.();
  document.getElementById('cloudLogActivateBtn')?.addEventListener('click', () => configureCloudLog(true));
  document.getElementById('cloudLogDisableBtn')?.addEventListener('click', () => configureCloudLog(false));
  document.getElementById('cloudLogBackfillBtn')?.addEventListener('click', backfillCloudLog);
  const testWebhookBtn = document.getElementById('testWebhookBtn');
  if (testWebhookBtn) {
    testWebhookBtn.addEventListener('click', async () => {
      const url = (document.getElementById('webhookUrlInput')?.value || '').trim();
      const mention = (document.getElementById('webhookMentionInput')?.value || '').trim();
      const hint = document.getElementById('webhookHint');
      if (!url) { if (hint) hint.textContent = 'Keine URL eingetragen.'; return; }
      testWebhookBtn.disabled = true;
      const prev = testWebhookBtn.textContent;
      testWebhookBtn.textContent = 'Sende…';
      try {
        const res = await window.api.testWebhook({ url, mention });
        if (hint) hint.textContent = res && res.ok
          ? `Test erfolgreich gesendet (HTTP ${res.status}).`
          : `Test fehlgeschlagen: ${(res && (res.error || 'HTTP ' + res.status)) || 'unbekannt'}`;
      } catch (err) {
        if (hint) hint.textContent = `Test fehlgeschlagen: ${err.message || err}`;
      } finally {
        testWebhookBtn.disabled = false;
        testWebhookBtn.textContent = prev;
      }
    });
  }
  const verboseInput = document.getElementById('logVerboseInput');
  if (verboseInput) {
    verboseInput.addEventListener('change', () => {
      if (window.api && window.api.setLogVerbose) window.api.setLogVerbose(verboseInput.checked).catch(() => {});
    });
  }
  const sbBtn = document.getElementById('createSupportBundleBtn');
  if (sbBtn) {
    sbBtn.addEventListener('click', async () => {
      const hint = document.getElementById('supportBundleHint');
      sbBtn.disabled = true;
      const prevText = sbBtn.textContent;
      sbBtn.textContent = 'Exportiere…';
      try {
        const res = await window.api.createSupportBundle();
        if (res && res.ok) {
          if (hint) hint.textContent = `Gespeichert: ${res.path} (${(res.bytes/1024).toFixed(1)} KB)`;
        } else if (res && res.canceled) {
          if (hint) hint.textContent = 'Abgebrochen.';
        } else {
          if (hint) hint.textContent = `Fehler: ${(res && res.error) || 'unbekannt'}`;
        }
      } catch (err) {
        if (hint) hint.textContent = `Fehler: ${err.message || err}`;
      } finally {
        sbBtn.disabled = false;
        sbBtn.textContent = prevText;
      }
    });
  }

  document.getElementById('fmChooseFolderBtn')?.addEventListener('click', async () => {
    const folder = await window.api.folderMonitorSelectFolder();
    if (folder) {
      document.getElementById('fmFolderPathInput').value = folder;
      scheduleSettingsSave();
    }
  });
  document.getElementById('automationTestBtn')?.addEventListener('click', runAutomationTestOverlay);
  document.getElementById('automationSettingsPauseResumeBtn')?.addEventListener('click', toggleAutomationPauseResume);
  ensureAutomationTestOverlay();
  refreshAutomationControlCenter();


  document.getElementById('exportBackupBtn').addEventListener('click', () => doBackupExport());
  document.getElementById('importBackupBtn').addEventListener('click', () => doBackupImport());
  document.getElementById('protectLocalBackupInput').addEventListener('change', (event) => {
    const fields = document.getElementById('localBackupPasswordFields');
    if (!fields) return;
    const open = event.target.checked;
    fields.classList.toggle('is-open', open);
    fields.setAttribute('aria-hidden', open ? 'false' : 'true');
    fields.inert = !open;
    if (open) document.getElementById('localBackupPasswordInput')?.focus();
  });
  document.getElementById('createOnlineBackupBtn').addEventListener('click', () => doOnlineBackupCreate());
  renderManagedOnlineBackups();
  renderManagedOnlineBackupRefreshIssue();
  document.getElementById('onlineBackupKeyInput').addEventListener('input', (event) => {
    const valid = /^MHU2-[A-Za-z0-9_-]{70}$/.test(event.target.value.trim());
    document.getElementById('restoreOnlineBackupBtn').disabled = document.getElementById('restoreOnlineBackupBtn').dataset.busy === 'true' || !valid;
    if (event.target.value && !valid) setOnlineBackupStatus('Der Schlüssel muss exakt 75 Zeichen lang sein.', '');
    else setOnlineBackupStatus('', '');
  });
  document.getElementById('restoreOnlineBackupBtn').addEventListener('click', () => doOnlineBackupRestore());

  document.getElementById('chooseLogFilePathBtn')?.addEventListener('click', chooseLogFilePath);
  document.getElementById('openLogFolderBtn')?.addEventListener('click', () => window.api.openLogFolder());
  document.getElementById('manualUpdateCheckBtn')?.addEventListener('click', requestUpdateCheck);
  _syncHeaderUpdateState();
  container.querySelectorAll('.settings-autosave').forEach((input) => {
    const eventName = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
    input.addEventListener(eventName, async () => {
      if (input.id === 'languageInput') {
        setUiLanguage(input.value);
        syncLanguagePicker(input.value);
      }
      if (input.id === 'deleteSourceAfterSuccessfulUploadInput' && input.checked) {
        const confirmed = await showAppConfirm({
          title: 'Quelldateien dauerhaft löschen?',
          message: 'Nach einem vollständigen Upload zu allen ausgewählten Hostern wird die Originaldatei ohne Papierkorb endgültig von diesem PC gelöscht.',
          confirmText: 'Dauerhaftes Löschen aktivieren',
          danger: true
        });
        if (!confirmed) input.checked = false;
      }
      markSettingsDirty();
    });
  });
  container.querySelectorAll('.language-option').forEach(button => {
    button.addEventListener('click', () => {
      const input = document.getElementById('languageInput');
      if (!input || input.value === button.dataset.language) return;
      input.value = button.dataset.language;
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
  });
  syncLanguagePicker(globalSettings.language);
  establishSettingsBaseline();
  window.requestAnimationFrame(() => {
    if (layout.isConnected) _syncSidebarIndicator(navigation.querySelector('.settings-nav-button.active'), true);
  });
}

function syncLanguagePicker(value) {
  const language = window.I18n.normalizeLanguage(value);
  const picker = document.getElementById('languagePicker');
  if (!picker) return;
  picker.dataset.language = language;
  picker.querySelectorAll('.language-option').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.language === language));
  });
}

async function chooseLogFilePath() {
  const folder = await window.api.folderMonitorSelectFolder();
  if (!folder) return;
  const normalized = folder.replace(/[\\\/]+$/, '');
  document.getElementById('logFilePathInput').value = `${normalized}\\fileuploader.log`;
  markSettingsDirty();
}

function _buildFolderMonitorHostersHtml(configuredAccounts, selectedHosters) {
  const selectedSet = new Set(Array.isArray(selectedHosters) ? selectedHosters : []);
  const grid = configuredAccounts.map(({ name }) => {
    const safeId = `fmHoster_${name.replace(/[^a-z0-9]/gi, '_')}`;
    return `
        <div class="settings-row checkbox-row" data-settings-keywords="hoster vorauswahl ziel ordner ${escapeAttr(name)} ${escapeAttr(getHosterLabel(name))}">
          <label for="${safeId}">${escapeHtml(getHosterLabel(name))}</label>
          <input type="checkbox" class="settings-autosave fm-hoster-checkbox" id="${safeId}" data-fm-hoster="${name}" ${selectedSet.has(name) ? 'checked' : ''}>
        </div>`;
  }).join('');
  const hint = configuredAccounts.length === 0
    ? '<p class="hint" style="margin:0">Erst Accounts anlegen, dann hier auswählen.</p>'
    : '<p class="hint" style="margin:2px 0 0">Keine Vorauswahl = manuelle Hoster-Auswahl für neu erkannte Dateien.</p>';
  return `<div class="settings-grid-mini">${grid}</div>${hint}`;
}

function refreshFolderMonitorHostersDom() {
  const container = document.getElementById('fmHostersContainer');
  if (!container) return;
  const savedHosters = Array.isArray(config?.globalSettings?.folderMonitor?.hosters)
    ? config.globalSettings.folderMonitor.hosters
    : [];
  const currentDomChecked = new Map();
  container.querySelectorAll('.fm-hoster-checkbox').forEach(cb => {
    if (cb.dataset.fmHoster) currentDomChecked.set(cb.dataset.fmHoster, cb.checked);
  });
  const configuredAccounts = getAvailableHosters();
  const nextSelected = configuredAccounts
    .map(({ name }) => name)
    .filter(name => (currentDomChecked.has(name) ? currentDomChecked.get(name) : savedHosters.includes(name)));
  container.innerHTML = _buildFolderMonitorHostersHtml(configuredAccounts, nextSelected);
  container.querySelectorAll('.fm-hoster-checkbox').forEach(input => {
    input.addEventListener('change', () => markSettingsDirty());
  });
  if (settingsBaseline) {
    try {
      const prevMap = new Map(JSON.parse(settingsBaseline));
      const controls = Array.from(document.querySelectorAll('#settings-view .settings-autosave'));
      settingsBaseline = JSON.stringify(controls.map(control => {
        const id = control.id || control.name || '';
        if (prevMap.has(id)) return [id, prevMap.get(id)];
        return [id, control.type === 'checkbox' ? control.checked : control.value];
      }));
    } catch {}
  }
  markSettingsDirty();
}

function _patchSettingsBaselineControl(controlId, nextValue) {
  if (!settingsBaseline || !controlId) return;
  try {
    const entries = JSON.parse(settingsBaseline);
    if (!Array.isArray(entries)) return;
    let changed = false;
    for (const entry of entries) {
      if (Array.isArray(entry) && entry[0] === controlId) {
        entry[1] = nextValue;
        changed = true;
      }
    }
    if (changed) {
      settingsBaseline = JSON.stringify(entries);
      markSettingsDirty();
    }
  } catch {}
}

function captureSettingsState() {
  const controls = Array.from(document.querySelectorAll('#settings-view .settings-autosave'));
  return JSON.stringify(controls.map(control => [
    control.id || control.name || '',
    control.type === 'checkbox' ? control.checked : control.value
  ]));
}

function syncSettingsSaveState(message) {
  const button = document.getElementById('saveSettingsBtn');
  const feedback = document.getElementById('saveFeedback');
  if (button) {
    button.disabled = settingsSaving || !settingsDirty;
    button.textContent = 'Speichern';
    button.classList.remove('btn-primary');
    button.classList.toggle('btn-success', settingsDirty && !settingsSaving);
    button.classList.toggle('btn-secondary', button.disabled);
  }
  if (feedback) {
    if (message) feedback.dataset.settingsMessage = message;
    const mcp = window.getMcpSettingsSaveState?.();
    const hasError = typeof feedback.dataset.settingsMessage === 'string' && feedback.dataset.settingsMessage.startsWith('Speichern fehlgeschlagen:');
    feedback.dataset.tone = hasError ? 'error' : '';
    feedback.textContent = settingsSaving ? (feedback.dataset.settingsMessage || 'Speichert…')
      : hasError ? feedback.dataset.settingsMessage
        : settingsDirty ? (feedback.dataset.settingsMessage || 'Ungespeicherte Änderungen')
          : mcp?.saving ? 'MCP-Einstellungen werden gespeichert…'
            : mcp?.dirty ? 'MCP-Änderungen noch nicht gespeichert'
              : feedback.dataset.settingsMessage || 'Keine ungespeicherten Änderungen';
  }
}

function establishSettingsBaseline(message = 'Keine ungespeicherten Änderungen') {
  settingsBaseline = captureSettingsState();
  settingsDirty = false;
  syncSettingsSaveState(message);
}

function markSettingsDirty() {
  settingsDirty = captureSettingsState() !== settingsBaseline;
  syncSettingsSaveState(settingsDirty ? 'Ungespeicherte Änderungen' : 'Keine ungespeicherten Änderungen');
}

function scheduleSettingsSave() {
  markSettingsDirty();
}

function saveSettings(options = {}) {
  const requestedState = captureSettingsState();
  settingsSaving = true;
  syncSettingsSaveState('Speichert…');
  return settingsSaveCoordinator.run(options).then(result => {
    if (result && result.ok === false) {
      const errMsg = typeof result.error === 'string' && result.error.trim()
        ? result.error.trim()
        : 'Ungültige Einstellungen';
      settingsSaving = false;
      settingsDirty = captureSettingsState() !== settingsBaseline;
      syncSettingsSaveState(`Speichern fehlgeschlagen: ${errMsg}`);
      return result;
    }
    const savedMessage = options.feedbackText || 'Gespeichert!';
    settingsBaseline = result?.rebaseline ? captureSettingsState() : requestedState;
    settingsDirty = captureSettingsState() !== settingsBaseline;
    syncSettingsSaveState(settingsDirty ? 'Ungespeicherte Änderungen' : savedMessage);
    setTimeout(() => {
      const feedback = document.getElementById('saveFeedback');
      if (!settingsDirty && feedback?.textContent === savedMessage) syncSettingsSaveState('Keine ungespeicherten Änderungen');
    }, 1800);
    return result;
  }, error => {
    settingsSaving = false;
    settingsDirty = captureSettingsState() !== settingsBaseline;
    const errMsg = String(error?.message || error || 'Unbekannter Fehler').trim();
    if (/proxy/i.test(errMsg)) {
      _setMegaProxyFeedback('error', errMsg);
      _restoreSavedMegaProxyMeta(config?.globalSettings?.mega);
    }
    syncSettingsSaveState(`Speichern fehlgeschlagen: ${errMsg}`);
    throw error;
  }).finally(() => {
    settingsSaving = false;
    syncSettingsSaveState();
  });
}

function _restoreSavedMegaProxyMeta(megaCfg) {
  const savedMetaEl = document.getElementById('megaProxySavedMeta');
  if (!savedMetaEl) return;
  const savedCount = _getMegaCustomProxyCount(megaCfg);
  if (savedCount > 0) {
    savedMetaEl.dataset.saved = 'true';
    savedMetaEl.textContent = `Gespeichert (${_formatUiInteger(savedCount)} ${savedCount === 1 ? 'Proxy' : 'Proxys'})`;
  } else {
    savedMetaEl.dataset.saved = 'false';
    savedMetaEl.textContent = 'Keine eigene Liste gespeichert';
  }
}

async function performSaveSettings(options = {}) {
  const { feedbackText = 'Gespeichert!' } = options;
  const newHosterSettings = { ...(config.hosterSettings || {}) };
  const cur = config.globalSettings || {};
  const curFm = cur.folderMonitor || {};
  const elTxt = (id, fb) => { const el = document.getElementById(id); return el ? el.value : fb; };
  const elChk = (id, fb) => { const el = document.getElementById(id); return el ? Boolean(el.checked) : fb; };
  const elInt = (id, curVal, dflt, lo, hi) => {
    const el = document.getElementById(id);
    if (!el) return curVal;
    const raw = String(el.value ?? '').trim();
    if (raw === '') return Math.max(lo, Math.min(hi, dflt));
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : Math.max(lo, Math.min(hi, dflt));
  };
  const normalizedAutomationInputs = window.AutomationControl.normalizeAutomationSettings({
    ...curFm,
    queueLimitJobs: document.getElementById('fmQueueLimitInput')?.value ?? curFm.queueLimitJobs,
    reconcileIntervalMinutes: Number(document.getElementById('fmReconcileIntervalInput')?.value ?? curFm.reconcileIntervalMinutes)
  });
  const cappedQueueLimitJobs = Math.max(0, Math.min(50000, normalizedAutomationInputs.queueLimitJobs));
  const nextAlwaysOnTop = elChk('alwaysOnTopInput', Boolean(cur.alwaysOnTop ?? alwaysOnTopState));

  const globalSettings = {
    ...cur,
    alwaysOnTop: nextAlwaysOnTop,
    language: (() => {
      const el = document.getElementById('languageInput');
      return window.I18n.normalizeLanguage(el ? el.value : cur.language);
    })(),
    logFilePath: elTxt('logFilePathInput', cur.logFilePath || '').trim(),
    logMode: (() => {
      const el = document.getElementById('logModeInput');
      if (!el) return cur.logMode || 'single';
      const v = el.value;
      return (v === 'single' || v === 'daily' || v === 'session') ? v : 'single';
    })(),
    resumeQueueOnLaunch: elChk('resumeQueueOnLaunchInput', cur.resumeQueueOnLaunch !== false),
    autoStartRestoredQueue: elChk('autoStartRestoredQueueInput', Boolean(cur.autoStartRestoredQueue)),
    parallelUploadCount: elInt('parallelUploadCountInput', cur.parallelUploadCount ?? 0, 0, 0, 100),
    scaleParallelUploads: elChk('scaleParallelUploadsInput', Boolean(cur.scaleParallelUploads)),
    removeFromQueueOnDone: elChk('removeFromQueueOnDoneInput', Boolean(cur.removeFromQueueOnDone)),
    deleteSourceAfterSuccessfulUpload: elChk('deleteSourceAfterSuccessfulUploadInput', Boolean(cur.deleteSourceAfterSuccessfulUpload)),
    showDropTarget: elChk('showDropTargetInput', Boolean(cur.showDropTarget)),
    globalMaxSpeedKbs: (() => {
      const el = document.getElementById('globalMaxSpeedMbsInput');
      if (!el) return cur.globalMaxSpeedKbs ?? 0;
      const clampedMbs = Math.max(0, Math.min(100000, _parseDecimalInput(el.value)));
      return Math.round(clampedMbs * 1000);
    })(),
    logVerbose: elChk('logVerboseInput', Boolean(cur.logVerbose)),
    webhookUrl: elTxt('webhookUrlInput', cur.webhookUrl || '').trim(),
    webhookMention: elTxt('webhookMentionInput', cur.webhookMention || '').trim(),
    autoRetryRounds: elInt('autoRetryRoundsInput', cur.autoRetryRounds ?? 0, 0, 0, 5),
    autoRetryDelayMin: elInt('autoRetryDelayMinInput', cur.autoRetryDelayMin ?? 5, 5, 1, 120),
    folderMonitor: {
      ...curFm,
      enabled: elChk('fmEnabledInput', Boolean(curFm.enabled)),
      folderPath: elTxt('fmFolderPathInput', curFm.folderPath || '').trim(),
      recursive: elChk('fmRecursiveInput', Boolean(curFm.recursive)),
      includeExisting: elChk('fmIncludeExistingInput', Boolean(curFm.includeExisting)),
      filterMode: (() => { const el = document.getElementById('fmFilterModeInput'); return el ? (el.value || 'include') : (curFm.filterMode || 'include'); })(),
      extensions: elTxt('fmExtensionsInput', curFm.extensions || '').trim(),
      skipDuplicates: elChk('fmSkipDuplicatesInput', curFm.skipDuplicates !== false),
      delaySec: elInt('fmDelaySecInput', curFm.delaySec ?? 3, 3, 1, 300),
      autoStart: elChk('fmAutoStartInput', curFm.autoStart !== false),
      queueLimitJobs: cappedQueueLimitJobs,
      reconcileIntervalMinutes: normalizedAutomationInputs.reconcileIntervalMinutes,
      hosters: document.querySelector('.fm-hoster-checkbox')
        ? Array.from(document.querySelectorAll('.fm-hoster-checkbox:checked')).map(el => el.dataset.fmHoster)
        : (curFm.hosters || [])
    },
    mega: (() => {
      const curMega = cur.mega || {};
      const modeEl = document.getElementById('megaDownloadMode');
      const downloadMode = _normalizeMegaDownloadMode(
        modeEl ? modeEl.value : curMega.downloadMode,
        curMega.smartProxyEnabled
      );
      const proxyMaxParallelSlots = elInt(
        'megaProxyMaxParallelSlots',
        curMega.proxyMaxParallelSlots ?? curMega.proxyConcurrency ?? 32,
        32,
        4,
        64
      );
      const proxyUrlRefreshMinutes = elInt(
        'megaProxyUrlRefreshMinutesInput',
        curMega.proxyUrlRefreshMinutes ?? 15,
        15,
        5,
        1440
      );
      const usePublicProxyFallback = elChk('megaUsePublicProxyFallback', curMega.usePublicProxyFallback !== false);
      const rawProxiesInput = elTxt('megaCustomProxiesInput', '');
      const rawProxiesAction = elTxt('megaCustomProxiesActionFlag', 'keep');
      const customProxiesAction = downloadMode === 'direct-only'
        ? 'keep'
        : (rawProxiesAction === 'clear'
          ? 'clear'
          : (rawProxiesInput.trim().length > 0 ? 'replace' : 'keep'));
      const rawProxyUrlInput = elTxt('megaCustomProxyUrlInput', '').trim();
      const rawProxyUrlAction = elTxt('megaCustomProxyUrlActionFlag', 'keep');
      const customProxyUrlAction = downloadMode === 'direct-only'
        ? 'keep'
        : (rawProxyUrlAction === 'clear'
          ? 'clear'
          : (rawProxyUrlInput.length > 0 ? 'replace' : 'keep'));
      const bridgeBase = { ...(curMega.cloudDropBridge || {}) };
      delete bridgeBase.hosters;
      delete bridgeBase.hostersUpdatedAt;
      return {
        ...curMega,
        maxConcurrentFiles: elInt('megaMaxConcurrentFilesInput', curMega.maxConcurrentFiles ?? 12, 12, 1, 100),
        maxActiveMegaDownloads: elInt('megaMaxActiveDownloadsInput', curMega.maxActiveMegaDownloads ?? 2, 2, 1, 24),
        maxDiskGb: elInt('megaMaxDiskGbInput', curMega.maxDiskGb ?? 80, 80, 5, 250),
        directConcurrency: elInt('megaDirectConcurrencyInput', curMega.directConcurrency ?? 8, 8, 1, 16),
        directChunkSizeMb: elInt('megaDirectChunkSizeMbInput', curMega.directChunkSizeMb ?? 16, 16, 2, 32),
        downloadMode,
        proxyMaxParallelSlots,
        proxyConcurrency: proxyMaxParallelSlots,
        proxyUrlRefreshMinutes,
        usePublicProxyFallback,
        smartProxyEnabled: downloadMode !== 'direct-only',
        customProxiesAction,
        customProxiesInput: customProxiesAction === 'replace' ? rawProxiesInput : '',
        clearCustomProxies: customProxiesAction === 'clear',
        customProxyUrlAction,
        customProxyUrlInput: customProxyUrlAction === 'replace' ? rawProxyUrlInput : '',
        clearCustomProxyUrl: customProxyUrlAction === 'clear',
        preferVoeNative: elChk('megaPreferVoeNativeInput', curMega.preferVoeNative === true),
        byseViaVoeChain: elChk('megaByseViaVoeChainInput', curMega.byseViaVoeChain === true),
        realDebridApiKey: elTxt('megaRealDebridApiKeyInput', '').trim(),
        clearRealDebridApiKey: elTxt('megaClearRealDebridFlag', '0') === '1',
        clearCloudDropBridgeToken: elTxt('cloudDropBridgeClearTokenFlag', '0') === '1',
        cloudDropBridge: {
          ...bridgeBase,
          enabled: elChk('cloudDropBridgeEnabledInput', curMega.cloudDropBridge?.enabled === true),
          token: elTxt('cloudDropBridgeTokenInput', '').trim(),
          clearToken: elTxt('cloudDropBridgeClearTokenFlag', '0') === '1',
          baseUrl: elTxt('cloudDropBridgeBaseUrlInput', curMega.cloudDropBridge?.baseUrl || 'https://clouddrop.cc').trim() || 'https://clouddrop.cc',
          clientName: elTxt('cloudDropBridgeClientNameInput', curMega.cloudDropBridge?.clientName || '').trim(),
          autoStart: elChk('cloudDropBridgeAutoStartInput', curMega.cloudDropBridge?.autoStart !== false),
          skipDuplicates: elChk('cloudDropBridgeSkipDuplicatesInput', curMega.cloudDropBridge?.skipDuplicates === true)
        }
      };
    })()
  };

  for (const name of HOSTERS) {
    const inputs = document.querySelectorAll(`.hs-input[data-hoster="${name}"]`);
    newHosterSettings[name] = _readHosterSettingsFromInputs(inputs, hosterSettings[name], true);
  }

  const globalSaveResult = await saveGlobalSettingsTracked(globalSettings);
  if (globalSaveResult && typeof globalSaveResult === 'object' && globalSaveResult.ok === false) {
    const errMsg = typeof globalSaveResult.error === 'string' && globalSaveResult.error.trim()
      ? globalSaveResult.error.trim()
      : 'Ungültige Einstellungen';
    const isProxyError = globalSaveResult.code === 'INVALID_PROXY_LIST'
      || globalSaveResult.field === 'megaCustomProxies'
      || globalSaveResult.field === 'proxy'
      || /proxy/i.test(errMsg)
      || (globalSettings.mega?.customProxiesAction === 'replace' && /einträge/i.test(errMsg));
    if (isProxyError) {
      _setMegaProxyFeedback('error', errMsg);
      _restoreSavedMegaProxyMeta(cur.mega);
    }
    return { ok: false, error: errMsg };
  }

  await saveHosterSettingsTracked(newHosterSettings);

  const aotCheckbox = document.getElementById('alwaysOnTopInput');
  if (aotCheckbox) {
    const newAot = Boolean(aotCheckbox.checked);
    if (newAot !== alwaysOnTopState) {
      alwaysOnTopState = newAot;
      await setAlwaysOnTopTracked(newAot);
    }
  }

  const dtCheckbox = document.getElementById('showDropTargetInput');
  if (dtCheckbox) {
    if (dtCheckbox.checked) await window.api.showDropTarget();
    else await window.api.hideDropTarget();
  }

  if (megaProxyLastFeedback?.tone === 'error') {
    _setMegaProxyFeedback('', '');
  }

  const prevBridgeHosters = Array.isArray(cur.mega?.cloudDropBridge?.hosters) ? cur.mega.cloudDropBridge.hosters.slice() : undefined;
  const prevBridgeHostersUpdatedAt = cur.mega?.cloudDropBridge?.hostersUpdatedAt;
  config.hosterSettings = newHosterSettings;
  config.globalSettings = {
    ...globalSettings,
    mega: {
      ...globalSettings.mega,
      cloudDropBridge: {
        ...globalSettings.mega.cloudDropBridge,
        ...(prevBridgeHosters !== undefined ? { hosters: prevBridgeHosters } : {}),
        ...(prevBridgeHostersUpdatedAt !== undefined ? { hostersUpdatedAt: prevBridgeHostersUpdatedAt } : {})
      }
    }
  };
  let rebaselineSecrets = false;
  if (window.api && typeof window.api.getMegaSettings === 'function') {
    try {
      const refreshedMega = await window.api.getMegaSettings();
      if (refreshedMega) {
        config.globalSettings.mega = refreshedMega;
        const rdInput = document.getElementById('megaRealDebridApiKeyInput');
        const clearFlag = document.getElementById('megaClearRealDebridFlag');
        const secretRow = rdInput?.closest('.mega-secret-row');
        if (rdInput && (rdInput.value.trim() !== '' || clearFlag?.value === '1')) rebaselineSecrets = true;
        if (rdInput) {
          rdInput.value = '';
          rdInput.placeholder = refreshedMega.hasRealDebridApiKey
            ? 'Gespeichert (leer lassen zum Behalten)'
            : 'Optionalen Real-Debrid API-Key eingeben';
        }
        if (clearFlag) clearFlag.value = '0';
        let clearBtn = document.getElementById('megaClearRealDebridBtn');
        if (refreshedMega.hasRealDebridApiKey) {
          if (!clearBtn && secretRow) {
            clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'btn btn-xs btn-secondary';
            clearBtn.id = 'megaClearRealDebridBtn';
            clearBtn.textContent = 'Entfernen';
            clearBtn.addEventListener('click', () => {
              const flag = document.getElementById('megaClearRealDebridFlag');
              const input = document.getElementById('megaRealDebridApiKeyInput');
              if (flag) flag.value = '1';
              if (input) {
                input.value = '';
                input.placeholder = 'Wird beim Speichern entfernt';
              }
              clearBtn.disabled = true;
              markSettingsDirty();
            });
            secretRow.appendChild(clearBtn);
          } else if (clearBtn) {
            clearBtn.disabled = false;
            clearBtn.hidden = false;
          }
        } else if (clearBtn) {
          clearBtn.remove();
        }

        const refreshedBridge = refreshedMega.cloudDropBridge && typeof refreshedMega.cloudDropBridge === 'object'
          ? refreshedMega.cloudDropBridge
          : {};
        const bridgeTokenInput = document.getElementById('cloudDropBridgeTokenInput');
        const bridgeClearFlag = document.getElementById('cloudDropBridgeClearTokenFlag');
        const bridgeBaseUrlInput = document.getElementById('cloudDropBridgeBaseUrlInput');
        const bridgeTokenControls = bridgeTokenInput?.closest('.clouddrop-bridge-token-controls');
        if (bridgeTokenInput && (bridgeTokenInput.value.trim() !== '' || bridgeClearFlag?.value === '1')) rebaselineSecrets = true;
        if (bridgeBaseUrlInput && refreshedBridge.baseUrl && bridgeBaseUrlInput.value.trim() !== refreshedBridge.baseUrl) {
          bridgeBaseUrlInput.value = refreshedBridge.baseUrl;
          rebaselineSecrets = true;
        }
        if (bridgeTokenInput) {
          bridgeTokenInput.value = '';
          bridgeTokenInput.placeholder = refreshedBridge.hasToken
            ? 'Gespeichert (leer lassen zum Behalten)'
            : 'cdmhu_…';
        }
        if (bridgeClearFlag) bridgeClearFlag.value = '0';
        let bridgeClearBtn = document.getElementById('cloudDropBridgeClearTokenBtn');
        if (refreshedBridge.hasToken) {
          if (!bridgeClearBtn && bridgeTokenControls) {
            bridgeClearBtn = document.createElement('button');
            bridgeClearBtn.type = 'button';
            bridgeClearBtn.className = 'btn btn-xs btn-secondary';
            bridgeClearBtn.id = 'cloudDropBridgeClearTokenBtn';
            bridgeClearBtn.textContent = 'Token entfernen';
            bindCloudDropBridgeClearTokenButton(bridgeClearBtn);
            bridgeTokenControls.appendChild(bridgeClearBtn);
          } else if (bridgeClearBtn) {
            bridgeClearBtn.disabled = false;
            bridgeClearBtn.hidden = false;
          }
        } else if (bridgeClearBtn) {
          bridgeClearBtn.remove();
        }

        const customProxiesInput = document.getElementById('megaCustomProxiesInput');
        const customProxiesFlag = document.getElementById('megaCustomProxiesActionFlag');
        if (customProxiesInput && (customProxiesInput.value.trim() !== '' || (customProxiesFlag && customProxiesFlag.value !== 'keep'))) {
          rebaselineSecrets = true;
          customProxiesInput.value = '';
        }
        if (customProxiesFlag) customProxiesFlag.value = 'keep';

        const customProxyUrlInput = document.getElementById('megaCustomProxyUrlInput');
        const customProxyUrlFlag = document.getElementById('megaCustomProxyUrlActionFlag');
        if (customProxyUrlInput && (customProxyUrlInput.value.trim() !== '' || (customProxyUrlFlag && customProxyUrlFlag.value !== 'keep'))) {
          rebaselineSecrets = true;
          customProxyUrlInput.value = '';
        }
        if (customProxyUrlFlag) customProxyUrlFlag.value = 'keep';

        const downloadModeEl = document.getElementById('megaDownloadMode');
        const normalizedSavedMode = _normalizeMegaDownloadMode(refreshedMega.downloadMode, refreshedMega.smartProxyEnabled);
        if (downloadModeEl && downloadModeEl.value !== normalizedSavedMode) {
          downloadModeEl.value = normalizedSavedMode;
          rebaselineSecrets = true;
        }
        const publicFallbackEl = document.getElementById('megaUsePublicProxyFallback');
        const savedPublicFallback = refreshedMega.usePublicProxyFallback !== false;
        if (publicFallbackEl && publicFallbackEl.checked !== savedPublicFallback) {
          publicFallbackEl.checked = savedPublicFallback;
          rebaselineSecrets = true;
        }
        _syncMegaProxyCardState(refreshedMega);
      }
    } catch {}
  }

  const syncNumericInput = (id, value) => {
    const el = document.getElementById(id);
    const nextValue = String(value);
    if (el && el.value !== nextValue) {
      el.value = nextValue;
      rebaselineSecrets = true;
    }
  };
  const savedMega = config.globalSettings.mega || globalSettings.mega || {};
  syncNumericInput('parallelUploadCountInput', globalSettings.parallelUploadCount);
  syncNumericInput('globalMaxSpeedMbsInput', _formatSpeedMbsValue(globalSettings.globalMaxSpeedKbs));
  syncNumericInput('megaProxyMaxParallelSlots', Math.max(4, Math.min(64, Number(savedMega.proxyMaxParallelSlots ?? savedMega.proxyConcurrency ?? 32) || 32)));
  syncNumericInput('megaProxyUrlRefreshMinutesInput', Math.max(5, Math.min(1440, Number(savedMega.proxyUrlRefreshMinutes ?? 15) || 15)));
  syncNumericInput('megaMaxDiskGbInput', savedMega.maxDiskGb ?? globalSettings.mega.maxDiskGb);
  syncNumericInput('megaMaxConcurrentFilesInput', savedMega.maxConcurrentFiles ?? globalSettings.mega.maxConcurrentFiles);
  syncNumericInput('megaMaxActiveDownloadsInput', savedMega.maxActiveMegaDownloads ?? globalSettings.mega.maxActiveMegaDownloads);
  syncNumericInput('megaDirectConcurrencyInput', savedMega.directConcurrency ?? globalSettings.mega.directConcurrency);
  syncNumericInput('megaDirectChunkSizeMbInput', savedMega.directChunkSizeMb ?? globalSettings.mega.directChunkSizeMb);
  syncNumericInput('fmDelaySecInput', globalSettings.folderMonitor.delaySec);
  syncNumericInput('fmQueueLimitInput', globalSettings.folderMonitor.queueLimitJobs);
  syncNumericInput('autoRetryRoundsInput', globalSettings.autoRetryRounds);
  syncNumericInput('autoRetryDelayMinInput', globalSettings.autoRetryDelayMin);
  _syncMenuSettings();

  void refreshCloudDropBridgeStatus();
  hosterSettings = newHosterSettings;
  const startupUrl = new URL(window.location.href);
  startupUrl.searchParams.set('language', globalSettings.language);
  window.history.replaceState(null, '', startupUrl.href);
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;

  const fmSettings = globalSettings.folderMonitor;
  if (fmSettings && fmSettings.enabled && fmSettings.folderPath) {
    if (fmSettings.paused !== true) {
      try {
        const folderStart = await window.api.folderMonitorStart(fmSettings);
        if (folderStart?.includesExisting) {
          fmSettings.includeExisting = false;
          globalSettings.folderMonitor.includeExisting = false;
          config.globalSettings.folderMonitor.includeExisting = false;
          const includeExistingInput = document.getElementById('fmIncludeExistingInput');
          if (includeExistingInput) {
            includeExistingInput.checked = false;
            rebaselineSecrets = true;
          }
        }
      } catch {
        applyAutomationRuntimeStatus({ ...automationRuntimeStatus, error: 'Ordnerüberwachung fehlgeschlagen' });
      }
    }
  } else {
    await window.api.folderMonitorStop();
  }
  try { await refreshAutomationRuntimeStatus(); } catch {}
  refreshAutomationControlCenter();

  const feedback = document.getElementById('saveFeedback');
  if (feedback) feedback.textContent = feedbackText;
  return { ok: true, rebaseline: rebaselineSecrets };
}

// --- Accounts ---


function _buildAccountCardHtml(name, account, idx) {
  const isDisabled = account.enabled === false;
  const st = accountStatuses[account.id] || { status: 'unchecked', message: '' };
  const statusPresentation = window.AccountStatus.getAccountStatusPresentation(isDisabled ? 'disabled' : st.status);
  const statusLabel = statusPresentation.label;
  const statusClass = statusPresentation.statusClass;
  const isApi = account.authType === 'api' || (!account.authType && account.apiKey && !account.username);
  const login = isApi ? maskCredential(account.apiKey) : account.username;
  const userLabel = String(account.label || '').trim();
  const checkedDate = st.checkedAt ? new Date(st.checkedAt) : null;
  const checkedText = checkedDate && !Number.isNaN(checkedDate.getTime())
    ? ` - ${localizeUiText('geprüft')} ${checkedDate.toLocaleTimeString(getUiLocale(), { hour: '2-digit', minute: '2-digit' })}`
    : '';
  const toggleLabel = isDisabled ? 'Aktivieren' : 'Deaktivieren';
  const priorityLabel = idx === 0 ? 'Primär' : `Fallback #${idx}`;
  const checkLabel = statusPresentation.requiresOtp ? 'Neuen Code anfordern' : 'Prüfen';
  const storageText = (name === 'voe.sx' || name === 'byse.sx') ? window.AccountStatus.formatAccountStorage(st.storage, getUiLocale()) : null;
  const storageHtml = storageText
    ? `<div class="account-card-storage"><svg class="account-storage-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 4h14l3 11v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-4L5 4Z"/><path d="M2 15h20M6 18h.01M10 18h.01"/></svg><span>${escapeHtml(localizeUiText('Speicher'))}: ${escapeHtml(storageText)}</span></div>`
    : '';

  const sessionPauseKey = `${name}:${account.id}`;
  const sessionPause = _sessionFailedAccountStates.get(sessionPauseKey)
    || (_sessionFailedKeys.has(sessionPauseKey) ? { key: sessionPauseKey, mode: 'manual', pausedUntil: null } : null);
  const isSessionPaused = Boolean(sessionPause);
  const safeAccountId = escapeAttr(account.id);
  const safeHosterName = escapeAttr(name);
  const sessionPausedBadge = isSessionPaused
    ? `<span class="account-session-paused" title="Account wurde diese Session als fehlerhaft markiert. Klick = Wieder als aktiv markieren."><span class="account-session-pause-text" data-account-pause-key="${escapeAttr(sessionPauseKey)}">${escapeHtml(_accountPauseText(sessionPause))}</span> <button class="account-session-reactivate" data-account-reactivate="${safeAccountId}" data-account-reactivate-hoster="${safeHosterName}" title="Wieder aktivieren">↻</button></span>`
    : '';
  const message = statusPresentation.requiresOtp
    ? 'Code unter „Bearbeiten“ eingeben'
    : !isDisabled && st.message ? st.message : statusLabel;

  return `
    <div class="account-card${isDisabled ? ' account-disabled' : ''}${isSessionPaused ? ' account-session-paused-card' : ''}" data-account-id="${safeAccountId}" data-account-hoster="${safeHosterName}" draggable="true">
      <div class="account-card-drag-handle" role="button" tabindex="0" aria-label="Priorität ändern. Alt und Pfeil nach oben oder unten verwenden" title="Ziehen oder Alt und Pfeiltasten zum Sortieren">&#9776;</div>
      <div class="account-card-info">
        <div class="account-card-title">${escapeHtml(getAccountDisplayName(name, account))} <span class="account-priority-badge">${priorityLabel}</span> ${sessionPausedBadge}</div>
        <dl class="account-card-details">
          <dt>Label:</dt><dd data-i18n-ignore="1">${escapeHtml(userLabel || '-')}</dd>
          <dt>Login:</dt><dd data-i18n-ignore="1">${escapeHtml(login || '-')}</dd>
          <dt>Status:</dt><dd>${escapeHtml(localizeUiText(message))}${escapeHtml(checkedText)}</dd>
        </dl>
        ${storageHtml}
      </div>
      <span class="account-status status-${statusClass}">
        <span class="account-status-dot"></span>
        ${statusLabel}
      </span>
      <div class="account-card-actions">
        <button class="btn btn-xs btn-secondary" data-account-toggle="${safeAccountId}">${toggleLabel}</button>
        <button class="btn btn-xs btn-secondary" data-account-check="${safeAccountId}" ${isDisabled ? 'disabled' : ''}>${checkLabel}</button>
        <button class="btn btn-xs ${statusPresentation.requiresOtp ? 'btn-primary' : 'btn-secondary'}" data-account-edit="${safeAccountId}">Bearbeiten</button>
        <button class="btn btn-xs btn-danger" data-account-delete="${safeAccountId}">Löschen</button>
      </div>
    </div>`;
}

function updateAccountCard(accountId) {
  const container = document.getElementById('accountsList');
  if (!container) return;
  const found = findAccountById(accountId);
  if (!found) return;
  const card = container.querySelector(`.account-card[data-account-id="${window.CSS.escape(accountId)}"]`);
  if (!card) return;
  const accounts = config.hosters[found.name] || [];
  const idx = accounts.findIndex(a => a.id === accountId);
  if (idx < 0) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = _buildAccountCardHtml(found.name, found.account, idx);
  card.replaceWith(tmp.firstElementChild);
  _refreshHosterGroupHeader(found.name);
  updateAccountSidebarSummary();
  _applyAccountSidebarFilter();
}

function _refreshHosterGroupHeader(name) {
  const container = document.getElementById('accountsList');
  if (!container) return;
  const group = container.querySelector(`.account-hoster-group[data-hoster-group="${window.CSS.escape(name)}"]`);
  if (!group) return;
  const accounts = config.hosters[name] || [];
  const summary = _summarizeHosterGroup(accounts);
  const dot = window.AccountStatus.getAccountGroupStatus(summary);
  const dotEl = group.querySelector('.account-hoster-group-header .account-status-dot');
  if (dotEl) dotEl.className = `account-status-dot status-${dot}`;
  const countEl = group.querySelector('.account-hoster-group-count');
  if (countEl) countEl.textContent = `${_formatUiInteger(summary.ok)}/${_formatUiInteger(summary.total)}`;
  group.querySelectorAll('.account-hoster-group-meta').forEach(el => el.remove());
  const header = group.querySelector('.account-hoster-group-header');
  if (header) {
    if (summary.disabled) {
      const meta = document.createElement('span');
      meta.className = 'account-hoster-group-meta';
      meta.textContent = `${_formatUiInteger(summary.disabled)} deaktiviert`;
      header.appendChild(meta);
    }
    if (summary.error) {
      const meta = document.createElement('span');
      meta.className = 'account-hoster-group-meta error';
      meta.textContent = `${_formatUiInteger(summary.error)} Fehler`;
      header.appendChild(meta);
    }
  }
}

let _accountListenersBound = false;

function renderAccounts() {
  const container = document.getElementById('accountsList');
  if (!container) return;
  ensureAccountStatusEntries();
  _invalidateEnabledAccountCount();
  _queueRenderEpoch++;

  const allAccounts = getAllAccountsFlat();
  updateAccountSidebarSummary(allAccounts);
  const runCheckBtn = document.getElementById('accountsRunHealthCheckBtn');
  if (runCheckBtn) runCheckBtn.disabled = healthCheckRunning;

  const footer = document.getElementById('accountsListFooter');

  if (allAccounts.length === 0) {
    container.innerHTML = `
      <div class="accounts-empty">
        <div class="accounts-empty-icon" aria-hidden="true">+</div>
        <h3>Noch keine Accounts</h3>
        <p>Füge deinen ersten Hoster-Account hinzu. Die Zugangsdaten werden vor dem Speichern geprüft.</p>
      </div>`;
    if (footer) footer.style.display = 'none';
    if (!_accountListenersBound) bindAccountListeners(container);
    _applyAccountSidebarFilter();
    return;
  }

  const byHoster = {};
  for (const { name, account } of allAccounts) {
    if (!byHoster[name]) byHoster[name] = [];
    byHoster[name].push(account);
  }

  let html = '';
  for (const name of HOSTERS) {
    const accounts = byHoster[name];
    if (!accounts || accounts.length === 0) continue;
    html += _buildAccountHosterGroupHtml(name, accounts);
  }
  container.innerHTML = html;

  if (footer) footer.style.display = '';
  _updateToggleAllAccountsBtn();

  if (!_accountListenersBound) bindAccountListeners(container);
  _applyAccountSidebarFilter();
}

function _summarizeHosterGroup(accounts) {
  let ok = 0, warn = 0, error = 0, checking = 0, unchecked = 0, disabled = 0;
  for (const a of accounts) {
    if (a.enabled === false) { disabled++; continue; }
    const s = (accountStatuses[a.id] && accountStatuses[a.id].status) || 'unchecked';
    if (s === 'ok') ok++;
    else if (s === 'warn' || s === 'otp_required') warn++;
    else if (s === 'error') error++;
    else if (s === 'checking') checking++;
    else unchecked++;
  }
  return { ok, warn, error, checking, unchecked, disabled, total: accounts.length };
}

function _hosterGroupOpenState(name, summary) {
  const prev = _hosterGroupOpenMemory.get(name);
  if (prev && typeof prev === 'object') {
    if (summary.error > (prev.errorsAtClose || 0)) {
      _hosterGroupOpenMemory.delete(name);
      return true;
    }
    return prev.state === 'open';
  }
  return summary.error > 0;
}

const _hosterGroupOpenMemory = new Map();

let _hosterSettingsSaveTimer = null;
const hosterSettingsSaveCoordinator = window.SerializedRunner.createSerializedRunner(performHosterSettingsSave);
function scheduleHosterSettingsSave() {
  if (closePreparationState !== 'open') return;
  clearTimeout(_hosterSettingsSaveTimer);
  _hosterSettingsSaveTimer = setTimeout(() => {
    _hosterSettingsSaveTimer = null;
    saveHosterSettingsFromDom().catch(() => {});
  }, 350);
}

function saveHosterSettingsFromDom() {
  return hosterSettingsSaveCoordinator.run();
}

function _clampHosterNumericField(field, rawValue) {
  if (field === 'retries') {
    const n = parseInt(String(rawValue ?? '').trim(), 10);
    return Number.isFinite(n) ? Math.max(0, Math.min(500, n)) : 3;
  }
  if (field === 'parallelCount') {
    const n = parseInt(String(rawValue ?? '').trim(), 10);
    return Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 2;
  }
  if (field === 'maxSpeedMbs') {
    const mbs = _parseDecimalInput(rawValue);
    const clampedMbs = Number.isFinite(mbs) ? Math.max(0, Math.min(100000, mbs)) : 0;
    return Math.max(0, Math.min(100000000, Math.round(clampedMbs * 1000)));
  }
  if (field === 'restartBelowKbs') {
    const n = parseInt(String(rawValue ?? '').trim(), 10);
    return Number.isFinite(n) ? Math.max(0, Math.min(100000000, n)) : 0;
  }
  if (field === 'timeIntervalSec') {
    const n = parseInt(String(rawValue ?? '').trim(), 10);
    return Number.isFinite(n) ? Math.max(0, Math.min(86400, n)) : 0;
  }
  if (field === 'maxSizeGb') {
    const gb = _parseDecimalInput(rawValue);
    const clampedGb = Number.isFinite(gb) ? Math.max(0, Math.min(10240, gb)) : 0;
    return Math.max(0, Math.min(10485760, +(clampedGb * 1024).toFixed(4)));
  }
  const fallback = parseInt(String(rawValue ?? '').trim(), 10);
  return Number.isFinite(fallback) ? Math.max(0, fallback) : 0;
}

function _syncHosterInputDisplay(input, field, clampedValue) {
  if (!input || input.type === 'checkbox') return;
  let display;
  if (field === 'maxSpeedMbs') display = _formatSpeedMbsValue(clampedValue);
  else if (field === 'maxSizeGb') display = String(Math.max(0, +(clampedValue / 1024).toFixed(4)));
  else display = String(clampedValue);
  if (input.value !== display) input.value = display;
}

function _readHosterSettingsFromInputs(inputs, baseSettings, syncDom = false) {
  const hs = { ...(baseSettings || {}) };
  inputs.forEach(input => {
    const field = input.dataset.hs;
    if (!field) return;
    if (input.type === 'checkbox') {
      hs[field] = input.checked;
      return;
    }
    const val = _clampHosterNumericField(field, input.value);
    if (field === 'maxSpeedMbs') hs.maxSpeedKbs = val;
    else if (field === 'maxSizeGb') hs.maxSizeMb = val;
    else hs[field] = val;
    if (syncDom) _syncHosterInputDisplay(input, field, val);
  });
  return hs;
}

async function performHosterSettingsSave() {
  const newHosterSettings = { ...(config.hosterSettings || {}) };
  for (const name of HOSTERS) {
    const inputs = document.querySelectorAll(`.account-hoster-settings-body .hs-input[data-hoster="${name}"]`);
    if (!inputs.length) continue;
    newHosterSettings[name] = _readHosterSettingsFromInputs(inputs, newHosterSettings[name], true);
  }
  await saveHosterSettingsTracked(newHosterSettings);
  config.hosterSettings = newHosterSettings;
  hosterSettings = newHosterSettings;
}

async function recoverSerializedSave(coordinator, retry) {
  try {
    await coordinator.flush();
    return false;
  } catch {
    await flushConfigWrites();
    await retry();
    return true;
  }
}

async function flushPendingSettingsSaves(options = {}) {
  const skipDirtySettings = options && options.skipDirtySettings === true;
  const flushSettings = !skipDirtySettings && (settingsDirty || settingsSaveTimer !== null);
  const flushHosters = !skipDirtySettings && _hosterSettingsSaveTimer !== null;
  clearTimeout(settingsSaveTimer);
  clearTimeout(_hosterSettingsSaveTimer);
  settingsSaveTimer = null;
  _hosterSettingsSaveTimer = null;
  queuePersistThrottle.flushSync();
  const settingsRecovered = await recoverSerializedSave(
    settingsSaveCoordinator,
    () => saveSettings({ feedbackText: 'Automatisch gespeichert' })
  );
  const hostersRecovered = await recoverSerializedSave(
    hosterSettingsSaveCoordinator,
    saveHosterSettingsFromDom
  );
  if (flushSettings && !settingsRecovered) {
    const saveResult = await saveSettings({ feedbackText: 'Automatisch gespeichert' });
    if (saveResult && saveResult.ok === false) {
      throw new Error(saveResult.error || 'Ungültige Einstellungen');
    }
  }
  if (flushHosters && !hostersRecovered) await saveHosterSettingsFromDom();
  await Promise.all([settingsSaveCoordinator.flush(), hosterSettingsSaveCoordinator.flush()]);
  await flushConfigWrites();
  const persistedConfig = await window.api.getConfig();
  config = persistedConfig;
  hosterSettings = config.hosterSettings || {};
  alwaysOnTopState = !!(config.globalSettings && config.globalSettings.alwaysOnTop);
}

function infoTipHtml(text) {
  return `<button type="button" class="info-tip" data-tooltip="${escapeAttr(text)}" aria-label="${escapeAttr(text)}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"></circle><path d="M12 11v6"></path><path d="M12 7.5h.01"></path></svg></button>`;
}

function _buildHosterSettingsHtml(name) {
  const hs = (config.hosterSettings && config.hosterSettings[name]) || {};
  const maxSpeedMbs = hs.maxSpeedKbs > 0 ? String(+(hs.maxSpeedKbs / 1000).toFixed(2)) : '0';
  const fieldPrefix = `hoster-${name.replace(/[^a-z0-9]/gi, '-')}`;
  const row = (id, label, control, info = '') => `<div class="hoster-setting-row">
          <div class="hoster-setting-label"><label for="${fieldPrefix}-${id}">${label}</label>${info ? infoTipHtml(info) : ''}</div>
          ${control}
        </div>`;
  const number = (id, key, value, attributes) => `<input id="${fieldPrefix}-${id}" type="number" class="hs-input" data-hoster="${name}" data-hs="${key}" value="${value}" ${attributes}>`;
  const checkbox = (id, key, checked) => `<input id="${fieldPrefix}-${id}" type="checkbox" class="hs-input" data-hoster="${name}" data-hs="${key}" ${checked ? 'checked' : ''}>`;
  return `<div class="account-hoster-settings">
    <div class="account-hoster-settings-header" data-hoster-settings-toggle="${name}" role="button" tabindex="0" aria-expanded="false">
      <span class="panel-arrow">&#9654;</span>
      <span>Upload-Einstellungen</span>
    </div>
    <div class="account-hoster-settings-body account-collapse" aria-hidden="true" inert>
      <div class="account-collapse-content">
        <div class="account-hoster-settings-body-inner hoster-settings-grid">
        ${row('retries', 'Wiederholungen', number('retries', 'retries', hs.retries ?? 3, 'min="0" max="500"'), 'Anzahl weiterer Versuche pro Datei, bevor der Upload als fehlgeschlagen gilt.')}
        ${row('max-speed', 'Maximale Geschwindigkeit (MB/s)', number('max-speed', 'maxSpeedMbs', maxSpeedMbs, 'min="0" step="0.1"'), '0 = unbegrenzt')}
        ${row('parallel', 'Parallele Uploads', number('parallel', 'parallelCount', hs.parallelCount ?? 2, 'min="1" max="100"'), 'Anzahl gleichzeitiger Uploads zu diesem Hoster.')}
        ${row('restart', 'Neustart unter (kB/s)', number('restart', 'restartBelowKbs', hs.restartBelowKbs ?? 0, 'min="0"'), '0 = aus. Startet einen Upload neu, wenn die Geschwindigkeit dauerhaft unter diesen Wert fällt.')}
        ${row('interval', 'Intervall (s)', number('interval', 'timeIntervalSec', hs.timeIntervalSec ?? 0, 'min="0"'), '0 = aus. Mindestwartezeit zwischen zwei Uploads zu diesem Hoster.')}
        ${row('max-size', 'Dateigrößenlimit (GB)', number('max-size', 'maxSizeGb', Math.max(0, (Number(hs.maxSizeMb) || 0) / 1024), 'min="0" step="any"'), '0 = unbegrenzt. 1 GB = 1024 MB. Größere Dateien werden für diesen Hoster übersprungen.')}
        ${row('log', 'Links in Log schreiben', checkbox('log', 'logToFile', hs.logToFile !== false), 'Erfolgreiche Links in fileuploader.log.')}
        ${row('rotate', 'Accounts rotieren', checkbox('rotate', 'rotateAccounts', hs.rotateAccounts === true), 'Verteilt die Dateien reihum auf alle aktiven Accounts dieses Hosters (Datei 1 → Account 1, Datei 2 → Account 2 …). Hält z. B. byse-Accounts aktiv. Nur ein Account = kein Effekt.')}
        ${row('size-memo', 'Größen-Limit merken', checkbox('size-memo', 'sizeMemoEnabled', hs.sizeMemoEnabled !== false), 'Überspringt nach zwei verdächtigen Ablehnungen auf einem Account größere Dateien dort vorab ("Bekanntes Größen-Limit"). Abschalten = jede Datei wird immer wirklich versucht.')}
        </div>
      </div>
    </div>
  </div>`;
}

function _buildAccountHosterGroupHtml(name, accounts) {
  const summary = _summarizeHosterGroup(accounts);
  const isOpen = _hosterGroupOpenState(name, summary);
  const dot = window.AccountStatus.getAccountGroupStatus(summary);
  const countLabel = `${_formatUiInteger(summary.ok)}/${_formatUiInteger(summary.total)}`;
  let cardsHtml = '';
  accounts.forEach((account, idx) => { cardsHtml += _buildAccountCardHtml(name, account, idx); });
  const lifeStat = _hosterLifetimeStat(name);
  const hasLifeRate = Boolean(lifeStat && lifeStat.total > 0 && lifeStat.rate !== null && Number.isFinite(lifeStat.rate));
  const lifeTotalFormatted = hasLifeRate ? _formatUiInteger(lifeStat.total) : '';
  const lifeMeta = hasLifeRate
    ? `<span class="account-hoster-group-meta account-hoster-lifetime-meta" data-hoster-lifetime="${escapeAttr(name)}" title="${escapeAttr(localizeUiText(`Erfolgsrate aus den letzten ${lifeTotalFormatted} Uploads dieses Hosters`))}">${Math.round(lifeStat.rate * 100)}% ok (${lifeTotalFormatted})</span>`
    : `<span class="account-hoster-group-meta account-hoster-lifetime-meta" data-hoster-lifetime="${escapeAttr(name)}" hidden></span>`;
  return `<div class="account-hoster-group" data-hoster-group="${escapeAttr(name)}">
    <div class="account-hoster-group-header" data-hoster-toggle="${escapeAttr(name)}" role="button" tabindex="0" aria-expanded="${isOpen}">
      <span class="panel-arrow">&#9654;</span>
      <span class="account-status-dot status-${dot}"></span>
      <span class="account-hoster-group-title">${escapeHtml(getHosterLabel(name))}</span>
      <span class="account-hoster-group-count">${countLabel}</span>
      ${summary.disabled ? `<span class="account-hoster-group-meta">${_formatUiInteger(summary.disabled)} deaktiviert</span>` : ''}
      ${summary.error ? `<span class="account-hoster-group-meta error">${_formatUiInteger(summary.error)} Fehler</span>` : ''}
      ${lifeMeta}
    </div>
    <div class="account-hoster-group-body account-collapse${isOpen ? ' is-open' : ''}" aria-hidden="${!isOpen}" ${isOpen ? '' : 'inert'}>
      <div class="account-collapse-content"><div class="account-hoster-group-body-inner">${cardsHtml}</div></div>
    </div>
    ${_buildHosterSettingsHtml(name)}
  </div>`;
}

let _hosterLifetimeCache = null;
function _hosterLifetimeStat(name) {
  if (!_hosterLifetimeCache && window.Stats && Array.isArray(window._historyForStats)) {
    _hosterLifetimeCache = window.Stats.summarizePerHoster(window._historyForStats, { lastNBatches: 50 });
  }
  return _hosterLifetimeCache ? _hosterLifetimeCache[name] : null;
}
function _invalidateHosterLifetimeCache() { _hosterLifetimeCache = null; }

function _refreshAccountHosterLifetimeStats() {
  document.querySelectorAll('[data-hoster-lifetime]').forEach(meta => {
    const name = meta.dataset.hosterLifetime;
    const lifeStat = _hosterLifetimeStat(name);
    if (!lifeStat || lifeStat.total <= 0 || lifeStat.rate === null || !Number.isFinite(lifeStat.rate)) {
      meta.hidden = true;
      meta.textContent = '';
      meta.removeAttribute('title');
      return;
    }
    const formattedTotal = _formatUiInteger(lifeStat.total);
    meta.hidden = false;
    meta.textContent = `${Math.round(lifeStat.rate * 100)}% ok (${formattedTotal})`;
    meta.title = localizeUiText(`Erfolgsrate aus den letzten ${formattedTotal} Uploads dieses Hosters`);
  });
}

function _allAccountGroupsOpen() {
  const bodies = document.querySelectorAll('#accountsList .account-hoster-group-body');
  if (!bodies.length) return false;
  for (const body of bodies) if (!body.classList.contains('is-open')) return false;
  return true;
}

function _setAccountCollapseOpen(trigger, body, open) {
  if (!body) return;
  body.classList.toggle('is-open', open);
  body.setAttribute('aria-hidden', String(!open));
  body.toggleAttribute('inert', !open);
  if (trigger) trigger.setAttribute('aria-expanded', String(open));
}

function _setAllAccountGroupsOpen(open) {
  const groups = document.querySelectorAll('#accountsList .account-hoster-group');
  groups.forEach(group => {
    const name = group.dataset.hosterGroup;
    const body = group.querySelector('.account-hoster-group-body');
    const header = group.querySelector('[data-hoster-toggle]');
    _setAccountCollapseOpen(header, body, open);
    if (name) {
      const summary = _summarizeHosterGroup(config.hosters[name] || []);
      _hosterGroupOpenMemory.set(name, { state: open ? 'open' : 'closed', errorsAtClose: summary.error });
    }
  });
  _updateToggleAllAccountsBtn();
}

function _updateToggleAllAccountsBtn() {
  const btn = document.getElementById('toggleAllAccountsBtn');
  if (!btn) return;
  btn.textContent = _allAccountGroupsOpen() ? 'Alle einklappen' : 'Alle ausklappen';
}

function moveAccountPriority(hosterName, accountId, direction) {
  const accounts = config.hosters[hosterName];
  if (!Array.isArray(accounts)) return false;
  const fromIndex = accounts.findIndex(account => account.id === accountId);
  const toIndex = Math.max(0, Math.min(accounts.length - 1, fromIndex + direction));
  if (fromIndex < 0 || fromIndex === toIndex) return false;
  const [account] = accounts.splice(fromIndex, 1);
  accounts.splice(toIndex, 0, account);
  renderAccounts();
  requestAnimationFrame(() => {
    document.querySelector(`.account-card[data-account-id="${window.CSS.escape(accountId)}"] .account-card-drag-handle`)?.focus();
  });
  saveConfigTracked({ hosters: config.hosters }).catch(() => {});
  return true;
}

// Single set of delegated listeners on the accounts container. Bound once on
// the first render and reused for every subsequent in-place update / card
// swap. Previously we rebound 4 × N button listeners + 5 × N drag listeners
// every enable/disable click.
function bindAccountListeners(container) {
  _accountListenersBound = true;
  container.addEventListener('keydown', (e) => {
    const priorityHandle = e.target.closest('.account-card-drag-handle');
    if (priorityHandle && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const card = priorityHandle.closest('.account-card');
      if (!card) return;
      e.preventDefault();
      moveAccountPriority(card.dataset.accountHoster, card.dataset.accountId, e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (!['Enter', ' '].includes(e.key)) return;
    const header = e.target.closest('[data-hoster-toggle]');
    const settingsHeader = e.target.closest('[data-hoster-settings-toggle]');
    if (!header && !settingsHeader) return;
    e.preventDefault();
    e.target.click();
  });
  container.addEventListener('click', (e) => {
    const header = e.target.closest('[data-hoster-toggle]');
    if (header && !e.target.closest('button')) {
      const name = header.dataset.hosterToggle;
      const group = header.closest('.account-hoster-group');
      const body = group && group.querySelector('.account-hoster-group-body');
      if (body) {
        const willOpen = !body.classList.contains('is-open');
        _setAccountCollapseOpen(header, body, willOpen);
        const summary = _summarizeHosterGroup(config.hosters[name] || []);
        _hosterGroupOpenMemory.set(name, { state: willOpen ? 'open' : 'closed', errorsAtClose: summary.error });
      }
      return;
    }
    const settingsHeader = e.target.closest('[data-hoster-settings-toggle]');
    if (settingsHeader) {
      const body = settingsHeader.nextElementSibling;
      if (body) {
        const willOpen = !body.classList.contains('is-open');
        _setAccountCollapseOpen(settingsHeader, body, willOpen);
      }
      return;
    }
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.hasAttribute('data-account-empty-add')) return openAccountModal(null);
    if (btn.dataset.accountToggle) return toggleAccount(btn.dataset.accountToggle);
    if (btn.dataset.accountEdit) return openAccountModal(btn.dataset.accountEdit);
    if (btn.dataset.accountDelete) return openDeleteAccountModal(btn.dataset.accountDelete);
    if (btn.dataset.accountCheck) return checkSingleAccount(btn.dataset.accountCheck);

    if (btn.dataset.accountReactivate) {
      const accountId = btn.dataset.accountReactivate;
      const hoster = btn.dataset.accountReactivateHoster;
      if (!hoster || !accountId) return;
      e.stopPropagation();
      window.api.resetSessionFailedAccount({ hoster, accountId }).then((result) => {
        if (!result?.ok) return;
        _refreshSessionFailedSnapshot();
        showCopyToast(`${getHosterLabel(hoster)} ${localizeUiText('Account wieder aktiv - nächste Batch verwendet ihn')}`);
      }).catch(() => {});
      return;
    }
  });

  const onHosterSettingInput = (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('hs-input')) scheduleHosterSettingsSave();
  };
  container.addEventListener('input', onHosterSettingInput);
  container.addEventListener('change', onHosterSettingInput);
  container.addEventListener('focusout', (e) => {
    const input = e.target;
    if (!input || !input.classList || !input.classList.contains('hs-input') || input.type === 'checkbox') return;
    const field = input.dataset.hs;
    if (!field) return;
    _syncHosterInputDisplay(input, field, _clampHosterNumericField(field, input.value));
  });

  let draggedCard = null;
  container.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.account-card[draggable]');
    if (!card) return;
    draggedCard = card;
    card.classList.add('dragging');
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  container.addEventListener('dragend', () => {
    if (draggedCard) draggedCard.classList.remove('dragging');
    draggedCard = null;
    container.querySelectorAll('.drag-over-above, .drag-over-below').forEach(c => c.classList.remove('drag-over-above', 'drag-over-below'));
  });
  container.addEventListener('dragover', (e) => {
    const card = e.target.closest('.account-card[draggable]');
    if (!card || !draggedCard || draggedCard === card) return;
    if (draggedCard.dataset.accountHoster !== card.dataset.accountHoster) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const rect = card.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    card.classList.toggle('drag-over-above', e.clientY < midY);
    card.classList.toggle('drag-over-below', e.clientY >= midY);
  });
  container.addEventListener('dragleave', (e) => {
    const card = e.target.closest('.account-card[draggable]');
    if (card) card.classList.remove('drag-over-above', 'drag-over-below');
  });
  container.addEventListener('drop', (e) => {
    const card = e.target.closest('.account-card[draggable]');
    if (!card || !draggedCard || draggedCard === card) return;
    e.preventDefault();
    card.classList.remove('drag-over-above', 'drag-over-below');
    const hosterName = card.dataset.accountHoster;
    if (draggedCard.dataset.accountHoster !== hosterName) return;

    const draggedId = draggedCard.dataset.accountId;
    const targetId = card.dataset.accountId;
    const accounts = config.hosters[hosterName];
    if (!Array.isArray(accounts)) return;

    const fromIdx = accounts.findIndex(a => a.id === draggedId);
    if (fromIdx < 0) return;
    const [moved] = accounts.splice(fromIdx, 1);
    const rect = card.getBoundingClientRect();
    const insertBefore = e.clientY < rect.top + rect.height / 2;
    const newToIdx = accounts.findIndex(a => a.id === targetId);
    accounts.splice(insertBefore ? newToIdx : newToIdx + 1, 0, moved);

    if (insertBefore) card.before(draggedCard); else card.after(draggedCard);

    // The Primär / Fallback #N badges just changed for the whole group.
    for (let i = 0; i < accounts.length; i++) updateAccountCard(accounts[i].id);

    // Persist in the background. saveConfig is idempotent; we don't need to
    saveConfigTracked({ hosters: config.hosters }).catch(() => {});
  });
}

async function toggleAccount(accountId) {
  const found = findAccountById(accountId);
  if (!found) return;
  found.account.enabled = !found.account.enabled;
  syncSelectedUploadHosters();
  updateAccountCard(accountId);
  renderHosterSummary();
  refreshFolderMonitorHostersDom();
  saveConfigTracked({ hosters: config.hosters }).catch(() => {});
}

async function checkSingleAccount(accountId) {
  if (!accountId || healthCheckRunning) return;
  const found = findAccountById(accountId);
  if (!found) return;
  const requestNewOtp = accountStatuses[accountId]?.status === 'otp_required';
  const generation = _nextAccountStatusGeneration(accountId);
  healthCheckRunning = true;
  accountStatuses[accountId] = { ...(accountStatuses[accountId] || {}), status: 'checking', message: '' };
  updateAccountCard(accountId);
  let nextStatus = null;
  try {
    const result = await window.api.runHealthCheck({ hosters: [{ hoster: found.name, accountId, requestNewOtp }] });
    const rows = result && Array.isArray(result.results) ? result.results : [];
    const row = rows.find(r => r.accountId === accountId);
    const checkedAt = result?.checkedAt || new Date().toISOString();
    nextStatus = row
      ? { status: row.status || 'error', message: row.message || '', storage: row.storage || null, checkedAt: row.checkedAt || checkedAt }
      : { status: 'error', message: 'Keine Antwort vom Hoster erhalten', checkedAt };
  } catch (err) {
    nextStatus = { status: 'error', message: err.message || 'Prüfung fehlgeschlagen', checkedAt: new Date().toISOString() };
  } finally {
    healthCheckRunning = false;
  }
  if (!_isCurrentAccountStatusGeneration(accountId, generation) || !findAccountById(accountId)) return;
  if (nextStatus) accountStatuses[accountId] = nextStatus;
  updateAccountCard(accountId);
  _finishAccountStatusGeneration(accountId, generation);
}



// generic "Username / E-Mail" label sent users down a confusing rabbit hole
// (login fails → upload fetches login redirect → "CSRF token nicht gefunden").
// Other hosters that genuinely accept either keep the generic wording.
const LOGIN_FIELD_LABELS = {
  'voe.sx': { label: 'E-Mail', placeholder: 'E-Mail-Adresse', inputType: 'email' }
};

function getCredsFieldsHtml(authType, account, hoster) {
  account = account || {};
  if (authType === 'login') {
    const fld = (hoster && LOGIN_FIELD_LABELS[hoster]) || {
      label: 'Username / E-Mail', placeholder: 'Username oder E-Mail', inputType: 'text'
    };
    return `
      <div class="settings-row">
        <label for="accField_username">${escapeHtml(fld.label)}</label>
        <input type="${fld.inputType}" class="key-input" id="accField_username" name="username" autocomplete="username" spellcheck="false" value="${escapeAttr(account.username || '')}" placeholder="${escapeAttr(fld.placeholder)}">
      </div>
      <div class="settings-row">
        <label for="accField_password">Passwort</label>
        <input type="password" class="key-input" id="accField_password" name="password" autocomplete="current-password" value="${escapeAttr(account.password || '')}" placeholder="Passwort">
        <button class="toggle-vis" type="button" title="Passwort anzeigen" aria-label="Passwort anzeigen" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12Q12 -2 22 12Q12 26 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>
      </div>`;
  }
  // API key
  return `
    <div class="settings-row">
      <label for="accField_apiKey">API-Key</label>
      <input type="password" class="key-input" id="accField_apiKey" name="apiKey" autocomplete="off" spellcheck="false" value="${escapeAttr(account.apiKey || '')}" placeholder="API-Key">
      <button class="toggle-vis" type="button" title="API-Key anzeigen" aria-label="API-Key anzeigen" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12Q12 -2 22 12Q12 26 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>
    </div>`;
}

function wireCredentialVisibilityButtons(container) {
  container.querySelectorAll('.toggle-vis').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = btn.previousElementSibling;
      const visible = input.type === 'password';
      const fieldName = input.id === 'accField_apiKey' ? 'API-Key' : 'Passwort';
      input.type = visible ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(visible));
      btn.setAttribute('aria-label', `${fieldName} ${visible ? 'verbergen' : 'anzeigen'}`);
      btn.title = `${fieldName} ${visible ? 'verbergen' : 'anzeigen'}`;
    });
  });
}

let accountOption = HOSTER_ADD_OPTIONS[0];
const accountMethodFields = new Map();

function setupAccountPicker() {
  const logos = {
    'doodstream.com': 'doodstream.ico',
    'voe.sx': 'voe.png',
    'vidmoly.me': 'vidmoly.png',
    'byse.sx': 'byse.svg',
    'clouddrop.cc': 'clouddrop.svg'
  };
  const list = document.getElementById('accountHosterList');
  const search = document.getElementById('accountHosterSearch');
  const methods = document.getElementById('accountMethods');
  for (const hoster of new Set(HOSTER_ADD_OPTIONS.map(opt => opt.hoster))) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.hoster = hoster;
    const types = HOSTER_ADD_OPTIONS.filter(opt => opt.hoster === hoster).map(getAccountAuthLabel);
    button.innerHTML = `<img src="hoster-icons/${logos[hoster]}" width="18" height="18" alt=""><span>${escapeHtml(getHosterLabel(hoster))}</span><small>${types.join(' · ')}</small>`;
    button.addEventListener('click', () => {
      if (!editingAccountId && accountOption.hoster !== hoster) chooseAccountOption(HOSTER_ADD_OPTIONS.find(opt => opt.hoster === hoster));
    });
    list.append(button);
  }
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    for (const button of list.children) {
      button.hidden = editingAccountId ? button.dataset.hoster !== accountOption.hoster : !button.dataset.hoster.includes(query);
      button.disabled = Boolean(editingAccountId);
    }
    document.getElementById('accountHosterEmpty').hidden = Boolean(list.querySelector('button:not([hidden])'));
  });
  methods.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.value === accountOption.value) return;
    chooseAccountOption(HOSTER_ADD_OPTIONS.find(opt => opt.value === button.value));
  });
}

function chooseAccountOption(opt, account = null) {
  const switching = accountOption.hoster === opt.hoster && accountOption.authType !== opt.authType
    && document.getElementById('accountModal').getAttribute('aria-hidden') === 'false';
  accountOption = opt;
  _invalidateAccountSubmit();
  for (const button of document.getElementById('accountHosterList').children) {
    button.setAttribute('aria-pressed', String(button.dataset.hoster === opt.hoster));
  }
  document.getElementById('accountHosterTitle').textContent = getHosterLabel(opt.hoster);
  const methods = document.getElementById('accountMethods');
  methods.classList.toggle('switching', switching);
  if (methods.dataset.hoster !== opt.hoster) {
    methods.dataset.hoster = opt.hoster;
    const options = HOSTER_ADD_OPTIONS.filter(item => item.hoster === opt.hoster);
    methods.replaceChildren(...options.map(item => {
      const button = document.createElement('button');
      button.type = 'button';
      button.value = item.value;
      button.textContent = getAccountAuthLabel(item);
      button.disabled = options.length === 1;
      return button;
    }));
  }
  for (const button of methods.children) button.setAttribute('aria-pressed', String(button.value === opt.value));
  const fields = document.getElementById('accountCredsFields');
  if (switching) {
    fields.dataset.enter = opt.authType;
  } else {
    delete fields.dataset.enter;
    accountMethodFields.clear();
  }
  let form = accountMethodFields.get(opt.authType);
  if (!form) {
    form = document.createElement('div');
    form.innerHTML = getCredsFieldsHtml(opt.authType, account, opt.hoster);
    wireCredentialVisibilityButtons(form);
    accountMethodFields.set(opt.authType, form);
  }
  fields.replaceChildren(form);
  _wireCredFieldInvalidation();
}

function openAccountModal(editAccountId) {
  const found = editAccountId ? findAccountById(editAccountId) : null;
  if (editAccountId && !found) return;
  const opt = found
    ? HOSTER_ADD_OPTIONS.find(item => item.hoster === found.name && item.authType === found.account.authType)
      || HOSTER_ADD_OPTIONS.find(item => item.hoster === found.name)
    : HOSTER_ADD_OPTIONS[0];
  if (!opt) return;
  editingAccountId = editAccountId || null;
  _resetAccountModalState();
  const modal = document.getElementById('accountModal');
  const search = document.getElementById('accountHosterSearch');
  const label = document.getElementById('accField_label');
  modal.classList.toggle('account-edit', Boolean(found));
  document.getElementById('accountModalTitle').textContent = found ? 'Account bearbeiten' : 'Account hinzufügen';
  document.getElementById('accountModalSubtitle').textContent = found
    ? 'Ändere die Anmeldemethode oder deine Zugangsdaten.'
    : 'Wähle einen Hoster und gib deine Zugangsdaten ein.';
  label.value = found?.account.label || '';
  chooseAccountOption(opt, found?.account);
  search.closest('.account-search').hidden = Boolean(found);
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  const needsCode = found && opt.authType === 'login' && accountStatuses[editingAccountId]?.status === 'otp_required';
  if (needsCode) _showOtpField();
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  modal.querySelector('.modal-body').scrollTop = 0;
  _pushModalFocus(modal, {
    initialFocus: () => document.getElementById('accField_otp') || (found ? label : search),
    fallbackFocusId: 'addAccountBtn',
    syncFocus: true
  });
}

function closeAccountModal() {
  const modal = document.getElementById('accountModal');
  if (modal) {
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
  }
  accountMethodFields.clear();
  document.getElementById('accountCredsFields').replaceChildren();
  document.getElementById('accField_label').value = '';
  editingAccountId = null;
  _resetAccountModalState();
  _popModalFocus(modal);
}

function openDeleteAccountModal(accountId) {
  const found = findAccountById(accountId);
  if (!found) return;
  const modal = document.getElementById('deleteAccountModal');
  const msg = document.getElementById('deleteAccountMessage');
  msg.textContent = `Account "${getAccountDisplayName(found.name, found.account)}" wirklich löschen?`;
  modal.dataset.accountId = accountId;
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  _pushModalFocus(modal, {
    initialFocus: document.getElementById('cancelDeleteBtn'),
    fallbackFocusId: 'addAccountBtn',
    syncFocus: true
  });
}

function closeDeleteModal() {
  const modal = document.getElementById('deleteAccountModal');
  if (modal) {
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    _popModalFocus(modal);
  }
}

async function deleteAccount(accountId) {
  const found = findAccountById(accountId);
  if (!found) return;
  const accounts = config.hosters[found.name];
  if (Array.isArray(accounts)) {
    config.hosters[found.name] = accounts.filter(a => a.id !== accountId);
  }
  _invalidateAccountStatusGeneration(accountId);
  delete accountStatuses[accountId];
  closeDeleteModal();
  ensureAccountStatusEntries();
  syncSelectedUploadHosters();
  if (getAllAccountsFlat().length === 0) renderHealthCheckResults([]);
  renderAccounts();
  renderHosterSummary();
  refreshFolderMonitorHostersDom();
  saveConfigTracked({ hosters: config.hosters }).catch((err) => {
    if (window.api && window.api.debugLog) window.api.debugLog(`deleteAccount saveConfig failed: ${err && err.message ? err.message : err}`);
    showCopyToast('Account-Löschung konnte nicht persistiert werden - bitte erneut versuchen.', 6000, 'error');
  });
}

function readAccountCredsFromModal(authType) {
  const label = (document.getElementById('accField_label')?.value || '').trim();
  if (authType === 'login') {
    const username = (document.getElementById('accField_username')?.value || '').trim();
    const password = document.getElementById('accField_password')?.value || '';
    return { enabled: !!(username && password.length > 0), authType: 'login', username, password, label };
  }
  const apiKey = (document.getElementById('accField_apiKey')?.value || '').trim();
  return { enabled: !!apiKey, authType: 'api', apiKey, label };
}

const _accountSubmitter = window.AccountSubmit.createAccountSubmitter();
let _accountModalCommitLocked = false;
let _accountOtpRequestPending = false;
let _autoCloseTimer = null;
let _accountModalSession = 0;

function _resetAccountModalState() {
  _accountModalSession++;
  _accountModalCommitLocked = false;
  _accountOtpRequestPending = false;
  if (_autoCloseTimer) { clearTimeout(_autoCloseTimer); _autoCloseTimer = null; }
  _syncAccountSubmitButton();
}

function _credsSnapshotKey(authType, creds) {
  if (authType === 'login') return `login:${creds.username || ''}:${creds.password || ''}:${creds.label || ''}`;
  return `api:${creds.apiKey || ''}:${creds.label || ''}`;
}

function _defaultAccountSubmitButtonText(ctx) {
  return window.AccountSubmit.getAccountSubmitLabel({ isEdit: !!(ctx && ctx.isEdit) });
}

function _syncAccountSubmitButton() {
  const busy = _accountSubmitter.isBusy() || _accountOtpRequestPending || _accountModalCommitLocked;
  const saveBtn = document.getElementById('saveAccountBtn');
  if (saveBtn) {
    saveBtn.textContent = _defaultAccountSubmitButtonText(_determineHosterContext());
    saveBtn.disabled = busy;
  }
  const resendBtn = document.getElementById('requestNewOtpBtn');
  if (resendBtn) resendBtn.disabled = busy;
  const otpInput = document.getElementById('accField_otp');
  if (otpInput) otpInput.disabled = busy;
}

function _invalidateAccountSubmit(event) {
  if (event && event.target.id !== 'accField_label') _hideOtpField();
  _accountModalSession++;
  _accountOtpRequestPending = false;
  const statusEl = document.getElementById('accountModalStatus');
  if (statusEl) {
    statusEl.textContent = '';
    statusEl.className = 'account-modal-status';
  }
  _syncAccountSubmitButton();
}

function _wireCredFieldInvalidation() {
  const ids = ['accField_label', 'accField_username', 'accField_password', 'accField_apiKey'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el || el.dataset.invalidateBound === '1') continue;
    el.addEventListener('input', _invalidateAccountSubmit);
    el.dataset.invalidateBound = '1';
  }
}

function _determineHosterContext() {
  const { hoster, authType } = accountOption;
  if (editingAccountId && findAccountById(editingAccountId)?.name !== hoster) return null;
  return { hosterName: hoster, authType, accountId: editingAccountId, isEdit: Boolean(editingAccountId) };
}

function _isAccountSubmitCurrent(session, ctx, snapshotKey) {
  if (session !== _accountModalSession) return false;
  const currentCtx = _determineHosterContext();
  if (!currentCtx) return false;
  if (currentCtx.hosterName !== ctx.hosterName || currentCtx.authType !== ctx.authType) return false;
  if (currentCtx.accountId !== ctx.accountId || currentCtx.isEdit !== ctx.isEdit) return false;
  const currentCreds = readAccountCredsFromModal(currentCtx.authType);
  return _credsSnapshotKey(currentCtx.authType, currentCreds) === snapshotKey;
}

function _findDuplicateAccount(ctx, creds) {
  const existing = Array.isArray(config.hosters?.[ctx.hosterName]) ? config.hosters[ctx.hosterName] : [];
  const targetAuth = ctx.authType === 'api' ? 'api' : 'login';
  const targetKey = targetAuth === 'api'
    ? String(creds.apiKey || '').trim()
    : String(creds.username || '').trim().toLowerCase();
  if (!targetKey) return null;
  return existing.find(account => {
    if (!account) return false;
    if (ctx.isEdit && account.id === ctx.accountId) return false;
    const accAuth = account.authType === 'api'
      ? 'api'
      : (account.authType === 'login' ? 'login' : (account.apiKey && !account.username ? 'api' : 'login'));
    if (accAuth !== targetAuth) return false;
    const accKey = accAuth === 'api'
      ? String(account.apiKey || '').trim()
      : String(account.username || '').trim().toLowerCase();
    return accKey === targetKey;
  }) || null;
}

async function saveAccount() {
  if (_accountSubmitter.isBusy() || _accountOtpRequestPending || _accountModalCommitLocked) return;

  const ctx = _determineHosterContext();
  if (!ctx) return;
  const creds = readAccountCredsFromModal(ctx.authType);
  const statusEl = document.getElementById('accountModalStatus');
  const saveBtn = document.getElementById('saveAccountBtn');
  if (!creds.enabled) {
    statusEl.textContent = 'Bitte Zugangsdaten eingeben.';
    statusEl.className = 'account-modal-status error';
    return;
  }
  if (_findDuplicateAccount(ctx, creds)) {
    statusEl.textContent = localizeUiText('Dieser Account ist bereits vorhanden.');
    statusEl.className = 'account-modal-status error';
    return;
  }

  const snapshotKey = _credsSnapshotKey(ctx.authType, creds);
  const mySession = _accountModalSession;
  const otpInput = document.getElementById('accField_otp');
  const otp = otpInput ? otpInput.value.trim() : '';
  if (otpInput && !otp) {
    statusEl.textContent = 'Bitte den Code aus der E-Mail eingeben.';
    statusEl.className = 'account-modal-status error';
    otpInput.focus();
    return;
  }
  const payload = {
    hoster: ctx.hosterName,
    authType: ctx.authType,
    username: creds.username || '',
    password: creds.password || '',
    apiKey: creds.apiKey || '',
    otp
  };

  const submission = _accountSubmitter.submit({
    validate: () => window.api.validateCredentials(payload),
    commit: () => _persistAccount(ctx, creds),
    afterCommit: (persisted, validation) => _applyCommittedAccount(persisted, validation),
    isCurrent: () => _isAccountSubmitCurrent(mySession, ctx, snapshotKey)
  });
  if (!submission) return;
  _syncAccountSubmitButton();
  statusEl.textContent = 'Prüfe Zugangsdaten…';
  statusEl.className = 'account-modal-status checking';

  let result;
  try {
    result = await submission;
  } catch (error) {
    result = { status: 'error', error };
  }

  const current = _isAccountSubmitCurrent(mySession, ctx, snapshotKey);
  if (result.status === 'committed' && current) {
    _accountModalCommitLocked = true;
    const validation = result.validation || {};
    statusEl.textContent = validation.status === 'warn'
      ? validation.message || 'Account wurde mit Warnung geprüft und gespeichert.'
      : validation.message || 'Account wurde erfolgreich geprüft und gespeichert.';
    statusEl.className = 'account-modal-status ok';
    _hideOtpField();
    saveBtn.textContent = _defaultAccountSubmitButtonText(ctx);
    saveBtn.disabled = true;
    if (_autoCloseTimer) clearTimeout(_autoCloseTimer);
    _autoCloseTimer = setTimeout(() => {
      _autoCloseTimer = null;
      closeAccountModal();
    }, 600);
    return;
  }

  _syncAccountSubmitButton();
  if (!current) return;

  if (result.status === 'otp_required') {
    const validation = result.validation || {};
    statusEl.textContent = otp && validation.message ? validation.message : 'Bitte den Code aus der E-Mail eingeben.';
    statusEl.className = otp ? 'account-modal-status error' : 'account-modal-status';
    _showOtpField();
    saveBtn.textContent = _defaultAccountSubmitButtonText(ctx);
    return;
  }

  const validation = result.validation || {};
  const msg = result.status === 'error'
    ? (result.error && result.error.message) || 'Prüfung oder Speichern fehlgeschlagen'
    : validation.message || 'Login fehlgeschlagen';
  statusEl.textContent = msg;
  statusEl.className = 'account-modal-status error';
}

function _copyHosterTree(hosters) {
  const candidate = {};
  for (const [name, accounts] of Object.entries(hosters || {})) {
    candidate[name] = Array.isArray(accounts) ? accounts.map(account => ({ ...account })) : accounts;
  }
  return candidate;
}

async function _persistAccount(ctx, creds) {
  const candidateHosters = _copyHosterTree(config.hosters);
  if (!Array.isArray(candidateHosters[ctx.hosterName])) candidateHosters[ctx.hosterName] = [];
  let accountId = ctx.accountId;
  if (ctx.isEdit) {
    const idx = candidateHosters[ctx.hosterName].findIndex(account => account.id === accountId);
    if (idx < 0) throw new Error('Account nicht mehr in der Config - wurde extern gelöscht. Modal schließen und neu anlegen.');
    const account = candidateHosters[ctx.hosterName][idx];
    Object.assign(account, creds, { enabled: account.enabled });
    if (ctx.authType === 'api') {
      delete account.username;
      delete account.password;
    } else {
      delete account.apiKey;
    }
  } else {
    accountId = `${ctx.hosterName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    candidateHosters[ctx.hosterName].push({ id: accountId, ...creds });
  }
  await saveConfigTracked({ hosters: candidateHosters });
  return { accountId, candidateHosters, isEdit: ctx.isEdit };
}

function _applyCommittedAccount(persisted, validation) {
  const { accountId, candidateHosters, isEdit } = persisted;
  config.hosters = candidateHosters;
  _invalidateAccountStatusGeneration(accountId);
  accountStatuses[accountId] = { status: validation.status, message: validation.message || '', storage: validation.storage || null, checkedAt: validation.checkedAt || new Date().toISOString() };
  ensureAccountStatusEntries();
  syncSelectedUploadHosters();
  if (isEdit) {
    updateAccountCard(accountId);
  } else {
    renderAccounts();
  }
  renderHosterSummary();
  refreshFolderMonitorHostersDom();
}

async function requestAccountModalOtp() {
  if (_accountSubmitter.isBusy() || _accountOtpRequestPending || _accountModalCommitLocked) return;
  const ctx = _determineHosterContext();
  if (!ctx) return;
  const creds = readAccountCredsFromModal(ctx.authType);
  const statusEl = document.getElementById('accountModalStatus');
  if (!creds.enabled) {
    statusEl.textContent = localizeUiText('Bitte Zugangsdaten eingeben.');
    statusEl.className = 'account-modal-status error';
    return;
  }
  if (_findDuplicateAccount(ctx, creds)) {
    statusEl.textContent = localizeUiText('Dieser Account ist bereits vorhanden.');
    statusEl.className = 'account-modal-status error';
    return;
  }

  const snapshotKey = _credsSnapshotKey(ctx.authType, creds);
  const mySession = _accountModalSession;
  _accountOtpRequestPending = true;
  _syncAccountSubmitButton();
  statusEl.textContent = localizeUiText('Fordere neuen Code an…');
  statusEl.className = 'account-modal-status checking';

  let validation;
  let requestError = null;
  try {
    validation = await window.api.validateCredentials({
      hoster: ctx.hosterName,
      authType: ctx.authType,
      username: creds.username || '',
      password: creds.password || '',
      apiKey: creds.apiKey || '',
      otp: '',
      requestNewOtp: true
    });
  } catch (error) {
    requestError = error;
  } finally {
    if (mySession === _accountModalSession) {
      _accountOtpRequestPending = false;
    }
  }

  const current = _isAccountSubmitCurrent(mySession, ctx, snapshotKey);
  _syncAccountSubmitButton();
  if (!current) return;

  if (requestError) {
    statusEl.textContent = requestError.message || localizeUiText('Neuen Code anfordern fehlgeschlagen');
    statusEl.className = 'account-modal-status error';
    return;
  }

  const status = validation?.status;
  if (status === 'otp_required') {
    if (ctx.isEdit && ctx.accountId) {
      accountStatuses[ctx.accountId] = {
        ...(accountStatuses[ctx.accountId] || {}),
        status: 'otp_required',
        message: validation.message || '',
        checkedAt: new Date().toISOString()
      };
      updateAccountCard(ctx.accountId);
    }
    _showOtpField();
    const otpInput = document.getElementById('accField_otp');
    if (otpInput) {
      otpInput.value = '';
      otpInput.focus();
    }
    statusEl.textContent = validation.message || localizeUiText('Neuer Code wurde an deine E-Mail gesendet.');
    statusEl.className = 'account-modal-status ok';
    return;
  }

  if (status === 'ok' || status === 'warn') {
    _hideOtpField();
    statusEl.textContent = validation.message || localizeUiText('Login erfolgreich');
    statusEl.className = 'account-modal-status ok';
    return;
  }

  statusEl.textContent = validation?.message || localizeUiText('Neuen Code anfordern fehlgeschlagen');
  statusEl.className = 'account-modal-status error';
}

function _showOtpField() {
  let input = document.getElementById('accField_otp');
  if (!input) {
    document.getElementById('accountCredsFields').firstElementChild.insertAdjacentHTML('beforeend', `
      <div class="settings-row" id="otpFieldRow">
        <label for="accField_otp">${escapeHtml(localizeUiText('Code aus E-Mail'))}</label>
        <input type="text" class="key-input" id="accField_otp" autocomplete="one-time-code" inputmode="numeric" maxlength="10" aria-describedby="accountModalStatus">
        <button type="button" class="btn btn-secondary account-otp-resend-btn" id="requestNewOtpBtn">${escapeHtml(localizeUiText('Neuen Code anfordern'))}</button>
      </div>`);
    input = document.getElementById('accField_otp');
    document.getElementById('requestNewOtpBtn')?.addEventListener('click', requestAccountModalOtp);
  }
  _syncAccountSubmitButton();
  input.focus();
  input.select();
}

function _hideOtpField() {
  const row = document.getElementById('otpFieldRow');
  if (row) row.remove();
}

// --- History ---
let historyRetentionMenuToken = 0;
let _historyRetentionMenuOpen = false;

function syncHistoryRetentionPicker() {
  const select = document.getElementById('historyRetentionSelect');
  const value = document.getElementById('historyRetentionValue');
  const menu = document.getElementById('historyRetentionMenu');
  if (!select || !value || !menu) return;
  const labels = {
    all: 'Alles behalten',
    '7d': 'Letzte 7 Tage',
    '14d': 'Letzte 14 Tage',
    '30d': 'Letzte 30 Tage',
    '90d': 'Letzte 90 Tage',
    '1000': 'Letzte 1.000 Uploads',
    '100': 'Letzte 100 Uploads'
  };
  value.textContent = labels[select.value] || labels.all;
  menu.querySelectorAll('[data-history-retention]').forEach(option => {
    const selected = option.dataset.historyRetention === select.value;
    option.setAttribute('aria-selected', String(selected));
    option.tabIndex = selected ? 0 : -1;
  });
  if (_historyRetentionMenuOpen && menu.style.display !== 'none') positionHistoryRetentionMenu();
}

function positionHistoryRetentionMenu() {
  if (!_historyRetentionMenuOpen) return;
  const trigger = document.getElementById('historyRetentionTrigger');
  const menu = document.getElementById('historyRetentionMenu');
  if (!trigger || !menu || menu.style.display === 'none' || window.getComputedStyle(menu).display === 'none') return;
  const anchor = trigger.getBoundingClientRect();
  if (anchor.width === 0 || anchor.height === 0) {
    menu.style.display = 'none';
    closeHistoryRetentionMenu();
    return;
  }
  const padding = 12;
  const gap = 6;
  menu.style.minWidth = `${Math.min(window.innerWidth - padding * 2, Math.max(210, anchor.width))}px`;
  menu.style.maxHeight = `${window.innerHeight - padding * 2}px`;
  const naturalHeight = menu.scrollHeight + 2;
  const below = Math.max(0, window.innerHeight - padding - anchor.bottom - gap);
  const above = Math.max(0, anchor.top - padding - gap);
  const opensUp = below < naturalHeight && above > below;
  menu.style.maxHeight = `${Math.max(0, opensUp ? above : below)}px`;
  const left = Math.max(padding, Math.min(anchor.left, window.innerWidth - padding - menu.offsetWidth));
  const top = opensUp ? anchor.top - gap - menu.offsetHeight : anchor.bottom + gap;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(Math.max(padding, Math.min(top, window.innerHeight - padding - menu.offsetHeight)))}px`;
  menu.style.setProperty('--menu-entry-offset', opensUp ? '6px' : '-6px');
}

function openHistoryRetentionMenu(focusOption = false) {
  const trigger = document.getElementById('historyRetentionTrigger');
  const menu = document.getElementById('historyRetentionMenu');
  if (!trigger || !menu) return;
  const token = ++historyRetentionMenuToken;
  _historyRetentionMenuOpen = true;
  menu.classList.remove('menu-closing', 'menu-opening');
  menu.style.display = 'block';
  positionHistoryRetentionMenu();
  if (!_historyRetentionMenuOpen) return;
  void menu.offsetHeight;
  menu.classList.add('menu-opening');
  trigger.setAttribute('aria-expanded', 'true');
  if (focusOption) {
    window.requestAnimationFrame(() => {
      if (historyRetentionMenuToken !== token || trigger.getAttribute('aria-expanded') !== 'true') return;
      const option = menu.querySelector('[aria-selected="true"]');
      option?.focus({ preventScroll: true });
      if (option) menu.scrollTop = Math.max(0, option.offsetTop - (menu.clientHeight - option.offsetHeight) / 2);
    });
  }
}

function closeHistoryRetentionMenu(returnFocus = false) {
  const trigger = document.getElementById('historyRetentionTrigger');
  const menu = document.getElementById('historyRetentionMenu');
  if (!trigger || !menu) return;
  const wasOpen = _historyRetentionMenuOpen || menu.style.display !== 'none';
  _historyRetentionMenuOpen = false;
  menu.classList.remove('menu-opening');
  trigger.setAttribute('aria-expanded', 'false');
  if (!wasOpen) return;
  if (returnFocus) trigger.focus();
  if (menu.style.display === 'none') {
    menu.classList.remove('menu-closing');
    return;
  }
  const token = ++historyRetentionMenuToken;
  menu.classList.remove('menu-closing');
  void menu.offsetHeight;
  menu.classList.add('menu-closing');
  let finished = false;
  const finish = (event) => {
    if (event && event.target !== menu) return;
    if (finished || !Object.is(historyRetentionMenuToken, token)) return;
    finished = true;
    menu.style.display = 'none';
    menu.classList.remove('menu-closing');
  };
  menu.addEventListener('animationend', finish, { once: true });
  window.setTimeout(finish, 220);
}

function selectHistoryRetentionOption(value) {
  const select = document.getElementById('historyRetentionSelect');
  if (!select || !select.querySelector(`option[value="${value}"]`)) return;
  select.value = value;
  syncHistoryRetentionPicker();
  closeHistoryRetentionMenu(true);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function syncHistoryClearAction() {
  const button = document.getElementById('clearHistoryBtn');
  if (button) button.disabled = historyRowsData.length === 0;
  syncDataActionState();
}

function closeHistoryClearModal() {
  const modal = document.getElementById('historyClearModal');
  if (!modal) return;
  modal.style.display = 'none';
  modal.setAttribute('aria-hidden', 'true');
  _popModalFocus(modal);
}

function openHistoryClearModal() {
  const button = document.getElementById('clearHistoryBtn');
  const modal = document.getElementById('historyClearModal');
  if (!modal || !button || button.disabled) return;
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  _pushModalFocus(modal, {
    initialFocus: document.getElementById('cancelHistoryClearBtn'),
    fallbackFocusId: 'clearHistoryBtn',
    syncFocus: true
  });
}

async function confirmHistoryClear() {
  const confirmButton = document.getElementById('confirmHistoryClearBtn');
  const cancelButton = document.getElementById('cancelHistoryClearBtn');
  if (!confirmButton || confirmButton.disabled) return;
  confirmButton.disabled = true;
  cancelButton.disabled = true;
  try {
    await runConfigWrite(() => window.api.clearHistory());
    sessionAutomationCompletions.clear();
    invalidateAutomationEvidenceSnapshot();
    await loadHistory();
    closeHistoryClearModal();
  } catch (error) {
    showCopyToast(error.message || String(error), 6000, 'error');
  } finally {
    confirmButton.disabled = false;
    cancelButton.disabled = false;
  }
}

function _renderHistoryErrorState(container, error) {
  _historyLoadError = true;
  historyRowsData = [];
  _historyWorking = [];
  historySidebarCounts = { total: 0, success: 0, error: 0, skipped: 0 };
  const capNotice = document.getElementById('historyCapNotice');
  if (capNotice) capNotice.style.display = 'none';
  updateHistorySidebarSummary();
  syncHistoryClearAction();
  if (!container) return;
  container.innerHTML = `<div class="empty-state history-error-state" role="alert"><strong>${escapeHtml(localizeUiText('Verlauf konnte nicht geladen werden.'))}</strong><span>${escapeHtml(error?.message || String(error))}</span><div class="history-error-actions"><button class="btn btn-secondary" type="button" data-retry-history>${escapeHtml(localizeUiText('Erneut versuchen'))}</button><button class="btn btn-danger" type="button" data-reset-corrupt-history>${escapeHtml(localizeUiText('Verlauf zurücksetzen'))}</button></div></div>`;
  container.querySelector('[data-retry-history]')?.addEventListener('click', loadHistory);
  container.querySelector('[data-reset-corrupt-history]')?.addEventListener('click', async () => {
    const confirmed = await showAppConfirm({
      title: 'Beschädigten Verlauf zurücksetzen?',
      message: 'Die beschädigte Verlaufsdatei wird zurückgesetzt. Dieser Vorgang kann nicht rückgängig gemacht werden.',
      confirmText: 'Verlauf zurücksetzen',
      danger: true
    });
    if (!confirmed) return;
    try {
      await runConfigWrite(() => window.api.clearHistory(), { kind: 'clear-history' });
      sessionAutomationCompletions.clear();
      invalidateAutomationEvidenceSnapshot();
      await loadHistory();
    } catch (resetErr) {
      showCopyToast(resetErr?.message || String(resetErr), 6000, 'error');
    }
  });
}

let _historyLoadGeneration = 0;
let _historyLocale = '';
async function loadHistory() {
  const generation = ++_historyLoadGeneration;
  _historyLoadInFlight = true;
  _historyLoadError = false;
  const container = document.getElementById('historyContainer');
  const loader = container && !container.childElementCount ? setTimeout(() => {
    if (generation !== _historyLoadGeneration || container.childElementCount) return;
    const message = document.createElement('p');
    message.className = 'empty-state history-loading-state';
    message.textContent = localizeUiText('Wird geladen…');
    container.appendChild(message);
  }, 350) : null;
  let history;
  try {
    history = await readRendererHistory();
  } catch (error) {
    if (generation !== _historyLoadGeneration) return;
    _renderHistoryErrorState(container, error);
    return;
  } finally {
    if (loader) clearTimeout(loader);
    if (generation === _historyLoadGeneration) _historyLoadInFlight = false;
  }
  if (generation !== _historyLoadGeneration) return;
  try {
    const historyList = Array.isArray(history) ? history : [];
    const preserveRows = _historyEverLoaded && window._historyForStats === historyList && _historyLocale === getUiLocale()
      && container?.querySelector('#historyBody');
    _historyLocale = getUiLocale();
    window._historyForStats = historyList;
    _historyEverLoaded = true;
    _historyDirty = false;
    _invalidateHosterLifetimeCache();
    _refreshAccountHosterLifetimeStats();
    const retSel = document.getElementById('historyRetentionSelect');
    if (retSel) {
      retSel.value = (config.globalSettings && config.globalSettings.historyRetention) || 'all';
      syncHistoryRetentionPicker();
    }
    if (preserveRows) return;
    if (historyList.length === 0) {
      historyRowsData = [];
      _historyWorking = [];
      historySidebarCounts = { total: 0, success: 0, error: 0, skipped: 0 };
      const capNotice = document.getElementById('historyCapNotice');
      if (capNotice) capNotice.style.display = 'none';
      updateHistorySidebarSummary();
      syncHistoryClearAction();
      if (container) container.innerHTML = '<p class="empty-state">Noch keine Uploads.</p>';
      return;
    }

    historyRowsData = [];
    historySidebarCounts = { total: 0, success: 0, error: 0, skipped: 0 };
    let order = 0;

    for (const batch of historyList) {
      if (!batch || typeof batch !== 'object') continue;
      const dt = formatDateTime(batch.timestamp);
      const files = Array.isArray(batch.files) ? batch.files : [];
      for (const file of files) {
        if (!file || typeof file !== 'object') continue;
        const results = Array.isArray(file.results) ? file.results : [];
        for (const result of results) {
          if (!result || typeof result !== 'object') continue;
          historySidebarCounts.total++;
          const category = window.HistoryStatus.classifyHistoryStatus(result.status);
          historySidebarCounts[category]++;
          const detail = window.HistoryStatus.historyDetail(result);
          historyRowsData.push({
            date: dt.text, dateTs: dt.ts, rawTimestamp: batch.timestamp,
            filename: file.name || '', host: result.hoster || '',
            link: detail,
            status: result.status || '', category,
            isError: category === 'error', order: order++
          });
        }
      }
    }

    updateHistorySidebarSummary();
    syncHistoryClearAction();
    renderHistoryTable(container);
  } catch (error) {
    if (generation !== _historyLoadGeneration) return;
    _renderHistoryErrorState(container, error);
  }
}

async function exportHistory() {
  let history = null;
  try {
    history = await readRendererHistory();
  } catch (err) {
    await showAppAlert(`Export fehlgeschlagen: ${err?.message || err}`, 'Export fehlgeschlagen');
    return;
  }
  if (!history || history.length === 0) {
    await showAppAlert('Kein Verlauf zum Exportieren vorhanden.');
    return;
  }

  const choice = await showAppChoice({ title: 'Verlauf exportieren', message: 'Wähle das Dateiformat für den Export.', confirmText: 'CSV exportieren', alternateText: 'JSON exportieren' });
  if (!choice) return;
  const format = choice === true ? 'csv' : 'json';
  let result = null;
  try {
    result = await window.api.exportHistory(format);
  } catch (err) {
    await showAppAlert(`Export fehlgeschlagen: ${err?.message || err}`, 'Export fehlgeschlagen');
    return;
  }

  if (!result || result.canceled) return;
  if (!result.ok) {
    await showAppAlert(result.error || 'Export fehlgeschlagen.', 'Export fehlgeschlagen');
    return;
  }

  showCopyToast(`Verlauf exportiert (${_formatUiInteger(result.totalRows || 0)} Zeilen)`);
}

// Memoize sort result: invalidated only when data length changes or sort state changes.
// the panel has thousands of rows and the sort is stable.
let _recentSortCache = { sig: '', result: [] };

function sortRecentFiles(data) {
  const { key, direction } = recentSortState;
  const sig = `${key}|${direction}|${data.length}|${_recentDataVersion}`;
  if (_recentSortCache.sig === sig) return _recentSortCache.result;

  const sorted = data.slice();
  const dir = direction === 'asc' ? 1 : -1;
  sorted.sort((a, b) => {
    if (key === 'date') return dir * ((a.dateTs - b.dateTs) || (a.order - b.order));
    if (key === 'filename') return dir * _collatorDE.compare(a.filename, b.filename);
    if (key === 'host') return dir * _collatorDE.compare(a.host, b.host);
    if (key === 'link') return dir * _collatorDE.compare(a.link, b.link);
    return 0;
  });
  _recentSortCache = { sig, result: sorted };
  return sorted;
}

function updateRecentSortHeaders() {
  const head = document.getElementById('recentFilesHead');
  if (!head) return;
  head.querySelectorAll('th[data-recent-sort]').forEach(th => {
    const key = th.dataset.recentSort;
    const active = recentSortState.key === key;
    const arrow = active ? (recentSortState.direction === 'asc' ? '▲' : '▼') : '↕';
    th.classList.toggle('active', active);
    th.setAttribute('aria-sort', active ? (recentSortState.direction === 'asc' ? 'ascending' : 'descending') : 'none');
    const indicator = th.querySelector('.sort-indicator');
    if (indicator) indicator.textContent = arrow;
  });
}

let _recentListenersBound = false;

function _buildRecentRowHtml(row) {
  const cls = `recent-file-row${row.isError ? ' error' : ''}${selectedRecentIds.has(row.order) ? ' selected' : ''}`;
  return `<tr class="${cls}" data-order="${row.order}" data-link="${escapeAttr(row.link)}" tabindex="0" aria-selected="${selectedRecentIds.has(row.order)}">`
    + `<td>${escapeHtml(row.date)}</td>`
    + `<td title="${escapeAttr(row.filename)}">${escapeHtml(row.filename)}</td>`
    + `<td>${escapeHtml(row.host)}</td>`
    + `<td><div class="history-link-cell"><span class="history-link-text" title="${escapeAttr(row.link)}">${escapeHtml(row.link)}</span><button class="history-copy-link recent-copy-link" type="button" data-copy-recent-link aria-label="Link kopieren" title="Link kopieren">⧉</button></div></td>`
    + `</tr>`;
}

// Tracks the last rendered dataset so we can append-only when the user is just
// accumulating new uploads (the default case: sort=date desc, rows only grow).
let _recentLastRenderedSig = '';
let _recentLastRenderedLen = 0;
let _recentPendingAppends = 0;
let _recentWorking = [];
let _recentLastRange = { start: -1, end: -1 };
let _recentScrollQueued = false;

function _onRecentScroll() {
  if (_recentScrollQueued) return;
  _recentScrollQueued = true;
  requestAnimationFrame(() => { _recentScrollQueued = false; _renderRecentVirtualRows(); });
}

function _renderRecentVirtualRows() {
  const wrap = document.querySelector('.recent-files-table-wrap');
  const tbody = document.getElementById('recentFilesBody');
  if (!wrap || !tbody) return;
  const total = _recentWorking.length;
  if (!total) return;
  const scrollTop = wrap.scrollTop;
  const viewportHeight = Math.max(wrap.clientHeight, 400);
  const startIdx = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - HISTORY_OVERSCAN);
  const endIdx = Math.min(total, Math.ceil((scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT) + HISTORY_OVERSCAN);
  if (startIdx === _recentLastRange.start && endIdx === _recentLastRange.end) return;
  _recentLastRange = { start: startIdx, end: endIdx };
  const topPad = startIdx * VIRTUAL_ROW_HEIGHT;
  const bottomPad = Math.max(0, (total - endIdx) * VIRTUAL_ROW_HEIGHT);
  const parts = [];
  if (topPad > 0) parts.push(`<tr class="virtual-spacer" style="height:${topPad}px"><td colspan="4"></td></tr>`);
  for (let i = startIdx; i < endIdx; i++) parts.push(_buildRecentRowHtml(_recentWorking[i]));
  if (bottomPad > 0) parts.push(`<tr class="virtual-spacer" style="height:${bottomPad}px"><td colspan="4"></td></tr>`);
  tbody.innerHTML = parts.join('');
}

function renderRecentUploadsPanel(_appendOnly = false) {
  const tbody = document.getElementById('recentFilesBody');
  if (!tbody) return;
  const pendingAppends = _recentPendingAppends;
  _recentPendingAppends = 0;
  const wrap = tbody.closest('.recent-files-table-wrap');

  if (!sessionFilesData.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-state">Noch keine Uploads in dieser Session.</td></tr>';
    _recentWorking = [];
    _recentLastRange = { start: -1, end: -1 };
  } else {
    const prevLen = _recentWorking.length;
    _recentWorking = sortRecentFiles(sessionFilesData);
    _recentLastRange = { start: -1, end: -1 };
    const sig = `${recentSortState.key}|${recentSortState.direction}`;
    if (wrap) {
      const added = Math.max(_recentWorking.length - prevLen, pendingAppends);
      if (sig === 'date|desc' && wrap.scrollTop <= 48) wrap.scrollTop = 0;
      else if (sig === 'date|desc' && added > 0) wrap.scrollTop += added * VIRTUAL_ROW_HEIGHT;
    }
    _renderRecentVirtualRows();
  }

  // Event delegation – bind once, not per-row
  if (!_recentListenersBound) {
    _recentListenersBound = true;
    if (wrap) {
      wrap.addEventListener('scroll', _onRecentScroll, { passive: true });
      if (typeof window.ResizeObserver !== 'undefined') new window.ResizeObserver(_onRecentScroll).observe(wrap);
    }
    tbody.addEventListener('click', (e) => {
      const tr = e.target.closest('.recent-file-row');
      if (!tr) return;
      const copyButton = e.target.closest('[data-copy-recent-link]');
      if (copyButton) {
        const link = tr.dataset.link;
        if (link) void _copyTextWithToast(link, 'Link kopiert');
        e.stopPropagation();
        return;
      }
      if (selectedJobIds.size > 0) { selectedJobIds.clear(); selectionAnchorJobId = null; applyQueueSelectionClasses(); updateQueueActionButtons(); }
      const id = parseInt(tr.dataset.order, 10);
      if (e.ctrlKey || e.metaKey) {
        if (selectedRecentIds.has(id)) selectedRecentIds.delete(id);
        else selectedRecentIds.add(id);
      } else if (e.shiftKey && selectedRecentIds.size > 0) {
        // Reuse the already-sorted array from the sort cache instead of
        // querying every .recent-file-row in the DOM (O(visible) vs O(N)
        // on large panels).
        const sortedOrders = (_recentSortCache.result || sortRecentFiles(sessionFilesData))
          .map(r => r.order);
        const lastIdx = sortedOrders.findIndex(o => selectedRecentIds.has(o));
        const curIdx = sortedOrders.indexOf(id);
        if (lastIdx >= 0 && curIdx >= 0) {
          const from = Math.min(lastIdx, curIdx);
          const to = Math.max(lastIdx, curIdx);
          for (let i = from; i <= to; i++) selectedRecentIds.add(sortedOrders[i]);
        }
      } else {
        selectedRecentIds.clear();
        selectedRecentIds.add(id);
      }
      applyRecentSelectionClasses();
    });

    tbody.addEventListener('keydown', (e) => {
      const tr = e.target.closest('.recent-file-row');
      if (!tr || e.target.closest('button')) return;
      if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
        e.preventDefault();
        const rect = tr.getBoundingClientRect();
        showRecentContextMenu(tr, rect.left + 24, rect.top + 20);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        tr.click();
      }
    });

    tbody.addEventListener('dblclick', (e) => {
      const tr = e.target.closest('.recent-file-row');
      if (!tr || tr.classList.contains('error')) return;
      const link = tr.dataset.link;
      if (link) void _copyTextWithToast(link, 'Link kopiert');
    });
  }

  updateRecentSortHeaders();
  syncDataActionState();
}

function activateRecentSortHeader(th) {
  const key = th.dataset.recentSort;
  if (recentSortState.key === key) {
    recentSortState.direction = recentSortState.direction === 'desc' ? 'asc' : 'desc';
  } else {
    recentSortState.key = key;
    recentSortState.direction = key === 'date' ? 'desc' : 'asc';
  }
  _recentLastRenderedSig = '';
  renderRecentUploadsPanel();
}

const HISTORY_RENDER_CAP = 2000;
let _historyWorking = [];
let _historyLastRange = { start: -1, end: -1 };
let _historyListenersBound = false;
function _onHistoryScroll() {
  _renderHistoryVirtualRows();
}

function _renderHistoryVirtualRows() {
  const container = document.getElementById('historyContainer');
  const tbody = document.getElementById('historyBody');
  if (!container || !tbody) return;
  const total = _historyWorking.length;
  const viewportHeight = Math.max(container.clientHeight, 600);
  const scrollTop = Math.max(0, Math.min(container.scrollTop, total * VIRTUAL_ROW_HEIGHT - viewportHeight));
  const first = Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT);
  const last = Math.min(total, Math.ceil((scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT));
  if (_historyLastRange.start >= 0
    && (_historyLastRange.start === 0 || first >= _historyLastRange.start + HISTORY_REWINDOW_MARGIN)
    && (_historyLastRange.end === total || last <= _historyLastRange.end - HISTORY_REWINDOW_MARGIN)) return;
  const startIdx = Math.max(0, first - HISTORY_OVERSCAN);
  const endIdx = Math.min(total, last + HISTORY_OVERSCAN);
  _historyLastRange = { start: startIdx, end: endIdx };
  const topPad = startIdx * VIRTUAL_ROW_HEIGHT;
  const bottomPad = Math.max(0, (total - endIdx) * VIRTUAL_ROW_HEIGHT);
  const parts = [];
  if (topPad > 0) parts.push(`<tr class="virtual-spacer" style="height:${topPad}px"><td colspan="4"></td></tr>`);
  for (let i = startIdx; i < endIdx; i++) {
    const row = _historyWorking[i];
    const link = row.link || '';
    parts.push('<tr class="history-row');
    parts.push(` ${row.category}`);
    parts.push('" data-link="');
    parts.push(escapeAttr(link));
    parts.push(`" style="height:${VIRTUAL_ROW_HEIGHT}px"><td class="col-date">`);
    parts.push(escapeHtml(row.date));
    parts.push('</td><td class="col-filename">');
    parts.push(escapeHtml(row.filename));
    parts.push('</td><td class="col-host">');
    parts.push(escapeHtml(row.host));
    parts.push('</td><td class="col-link"><div class="history-link-cell"><span class="history-link-text" title="');
    parts.push(escapeAttr(link));
    parts.push('">');
    parts.push(escapeHtml(link));
    parts.push('</span>');
    if (row.category === 'success' && link) parts.push('<button class="history-copy-link" type="button" data-copy-link aria-label="Link kopieren" title="Link kopieren">⧉</button>');
    parts.push('</div></td></tr>');
  }
  if (bottomPad > 0) parts.push(`<tr class="virtual-spacer" style="height:${bottomPad}px"><td colspan="4"></td></tr>`);
  tbody.innerHTML = parts.join('');
}

function _getVisibleHistoryRows() {
  if (historySidebarFilter !== 'all') return historyRowsData.filter(row => row.category === historySidebarFilter);
  return historyRowsData;
}

function renderHistoryTable(container) {
  const visibleRows = _getVisibleHistoryRows();
  if (!container || !visibleRows.length) {
    if (container) container.innerHTML = historyRowsData.length > 0
      ? `<p class="empty-state">${escapeHtml(localizeUiText('Keine Verlaufseinträge entsprechen diesem Filter.'))}</p>`
      : `<p class="empty-state">${escapeHtml(localizeUiText('Noch keine Uploads.'))}</p>`;
    const emptyNotice = document.getElementById('historyCapNotice');
    if (emptyNotice) emptyNotice.style.display = 'none';
    _historyWorking = [];
    return;
  }

  const total = visibleRows.length;
  const sorted = sortHistoryRows(visibleRows);
  _historyWorking = total > HISTORY_RENDER_CAP ? sorted.slice(0, HISTORY_RENDER_CAP) : sorted;
  const notice = document.getElementById('historyCapNotice');
  if (notice) {
    if (total > HISTORY_RENDER_CAP) {
      notice.style.display = '';
      notice.textContent = `Zeige neueste ${HISTORY_RENDER_CAP.toLocaleString(getUiLocale())} von ${total.toLocaleString(getUiLocale())} Einträgen. Der vollständige Verlauf bleibt gespeichert und ist über „Verlauf exportieren“ verfügbar.`;
    } else {
      notice.style.display = 'none';
    }
  }
  _historyLastRange = { start: -1, end: -1 };
  const headerCell = (key, label) => {
    const active = historySortState.key === key;
    const dir = active ? (historySortState.direction === 'asc' ? '▲' : '▼') : '↕';
    const ariaSort = active ? (historySortState.direction === 'asc' ? 'ascending' : 'descending') : 'none';
    return `<th class="sortable${active ? ' active' : ''}" data-history-sort="${key}" tabindex="0" aria-sort="${ariaSort}">${label}<span class="sort-indicator">${dir}</span></th>`;
  };

  if (!container.querySelector('#historyBody')) {
    container.innerHTML = `<table class="results-table history-table"><thead><tr>
      ${headerCell('date', 'Datum')}${headerCell('filename', 'Dateiname')}${headerCell('host', 'Hoster')}${headerCell('link', 'Ergebnis')}
    </tr></thead><tbody id="historyBody" data-i18n-ignore="1"></tbody></table>`;
  } else {
    for (const header of container.querySelectorAll('th[data-history-sort]')) {
      const active = historySortState.key === header.dataset.historySort;
      header.classList.toggle('active', active);
      header.setAttribute('aria-sort', active ? (historySortState.direction === 'asc' ? 'ascending' : 'descending') : 'none');
      header.querySelector('.sort-indicator').textContent = active ? (historySortState.direction === 'asc' ? '▲' : '▼') : '↕';
    }
  }

  if (!_historyListenersBound) {
    _historyListenersBound = true;
    container.addEventListener('scroll', _onHistoryScroll, { passive: true });
    if (typeof window.ResizeObserver !== 'undefined') new window.ResizeObserver(_onHistoryScroll).observe(container);
    container.addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable');
      if (th && container.contains(th)) {
        const key = th.dataset.historySort;
        const defaultDir = key === 'date' ? 'desc' : 'asc';
        if (historySortState.key !== key) {
          historySortState.key = key;
          historySortState.direction = defaultDir;
        } else {
          historySortState.direction = historySortState.direction === 'asc' ? 'desc' : 'asc';
        }
        container.scrollTop = 0;
        renderHistoryTable(container);
        return;
      }
      const copyButton = e.target.closest('.history-copy-link');
      if (copyButton && container.contains(copyButton)) {
        const link = copyButton.closest('.history-row')?.dataset.link;
        if (link) void _copyTextWithToast(link, 'Link kopiert');
        e.stopPropagation();
        return;
      }
      const row = e.target.closest('.history-row');
      if (row && row.classList.contains('success')) {
        const link = row.dataset.link;
        if (link) void _copyTextWithToast(link, 'Link kopiert');
      }
    });
  }

  _renderHistoryVirtualRows();
}

function sortHistoryRows(rows) {
  const { key, direction } = historySortState;
  const factor = direction === 'asc' ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const cmp = key === 'date' ? a.dateTs - b.dateTs : _collatorDE.compare(String(a[key] || ''), String(b[key] || ''));
    return (cmp || a.order - b.order) * factor;
  });
}

let closePreparationPromise = null;
let closePreparationInertState = [];
let closePreparationOverlayState = null;
let closePreparationGeneration = 0;
let activeClosePreparationAttempt = null;
const CLOSE_PREPARATION_TIMEOUT_MS = 120000;
const CLOSE_FINISH_TIMEOUT_MS = 420000;

function waitForClosePreparationStep(promise, timeoutMs = CLOSE_PREPARATION_TIMEOUT_MS) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Speichern vor dem Beenden hat zu lange gedauert')), timeoutMs))
  ]);
}

function setClosePreparationUi(active) {
  const overlay = document.getElementById('shutdownOverlay');
  const message = document.getElementById('shutdownMessage');
  const cancelButton = document.getElementById('cancelShutdownBtn');
  if (!overlay || !message || !cancelButton) return;
  if (active) {
    if (closePreparationOverlayState) return;
    closePreparationOverlayState = {
      display: overlay.style.display,
      message: message.innerHTML,
      cancelDisplay: cancelButton.style.display
    };
    closePreparationInertState = Array.from(document.body.children)
      .filter(element => element !== overlay && !(typeof element.contains === 'function' && element.contains(overlay)) && 'inert' in element)
      .map(element => ({ element, inert: element.inert }));
    closePreparationInertState.forEach(({ element }) => { element.inert = true; });
    message.textContent = 'Einstellungen werden gespeichert…';
    cancelButton.style.display = 'none';
    overlay.style.display = 'flex';
    return;
  }
  closePreparationInertState.forEach(({ element, inert }) => {
    if (element.isConnected) element.inert = inert;
  });
  closePreparationInertState = [];
  overlay.style.display = closePreparationOverlayState ? closePreparationOverlayState.display : 'none';
  message.innerHTML = closePreparationOverlayState ? closePreparationOverlayState.message : '';
  cancelButton.style.display = closePreparationOverlayState ? closePreparationOverlayState.cancelDisplay : '';
  closePreparationOverlayState = null;
}

function isCurrentClosePreparation(generation, attempt) {
  return generation === closePreparationGeneration && attempt === activeClosePreparationAttempt;
}

async function recoverWindowClose(generation, attempt, originalError) {
  if (!isCurrentClosePreparation(generation, attempt)) return;
  closePreparationState = 'recovering';
  let restored = false;
  try {
    restored = await waitForClosePreparationStep(window.api.finishClosePreparation({ ready: false, attempt }));
  } catch (error) {
    if (isCurrentClosePreparation(generation, attempt)) showCopyToast(error.message || String(error), 8000, 'error');
    return;
  }
  if (!isCurrentClosePreparation(generation, attempt)) return;
  if (restored !== true) {
    showCopyToast('Die Anwendung konnte nach dem fehlgeschlagenen Speichern nicht entsperrt werden', 8000, 'error');
    return;
  }
  let recoveryError = null;
  try {
    await waitForClosePreparationStep(withCloseWriteAccess(async () => {
      await flushConfigWrites();
      if (!isCurrentClosePreparation(generation, attempt)) return;
      await persistQueueStateNow({ force: true });
      await flushConfigWrites();
      if (failedConfigWriteOperations.length !== 0 || failedPendingQueueWriteOperations.length !== 0) {
        throw new Error('Nicht alle Einstellungen konnten gespeichert werden');
      }
    }));
  } catch (error) {
    recoveryError = error;
  }
  if (!isCurrentClosePreparation(generation, attempt)) return;
  closePreparationPromise = null;
  activeClosePreparationAttempt = null;
  closePreparationState = 'open';
  setClosePreparationUi(false);
  const shownError = recoveryError || originalError;
  showCopyToast(shownError.message || String(shownError), 8000, 'error');
}

function prepareForWindowClose(attempt) {
  if (!Number.isInteger(attempt)) return Promise.resolve(false);
  if (closePreparationPromise && activeClosePreparationAttempt === attempt) return closePreparationPromise;
  const generation = ++closePreparationGeneration;
  activeClosePreparationAttempt = attempt;
  closePreparationState = 'preparing';
  setClosePreparationUi(true);
  closePreparationPromise = (async () => {
    if (_doneRemovalCoalescer) _doneRemovalCoalescer.drainSync();
    await waitForClosePreparationStep(withCloseWriteAccess(flushPendingSettingsSaves));
    if (!isCurrentClosePreparation(generation, attempt)) return;
    const pendingQueue = buildPersistedQueueState();
    closePreparationState = 'sealed';
    await waitForClosePreparationStep(flushConfigWrites());
    if (!isCurrentClosePreparation(generation, attempt)) return;
    const accepted = await waitForClosePreparationStep(window.api.finishClosePreparation({ ready: true, attempt, pendingQueue }), CLOSE_FINISH_TIMEOUT_MS);
    if (!accepted) throw new Error('Einstellungen konnten vor dem Beenden nicht gespeichert werden');
  })();
  closePreparationPromise.catch(error => recoverWindowClose(generation, attempt, error));
  return closePreparationPromise;
}

// --- Setup Listeners ---
function setupListeners() {
  ensureAutomationPauseResumeButton();
  try { initMenuBar(); } catch (err) { console.error('menu bar init failed', err); }
  document.querySelectorAll('[data-upload-sidebar-target]').forEach(button => {
    button.addEventListener('click', () => setUploadSidebarFilter(button.dataset.uploadSidebarTarget));
  });
  document.querySelectorAll('[data-accounts-sidebar-filter]').forEach(button => {
    button.addEventListener('click', () => setAccountSidebarFilter(button.dataset.accountsSidebarFilter));
  });
  document.querySelectorAll('[data-history-filter]').forEach(button => {
    button.addEventListener('click', () => setHistorySidebarFilter(button.dataset.historyFilter));
  });
  document.querySelectorAll('.view-sidebar-navigation, .settings-navigation').forEach(_observeSidebarNavigation);
  _syncSidebarFilterButtons('[data-upload-sidebar-target]', 'uploadSidebarTarget', uploadSidebarFilter);
  _syncSidebarFilterButtons('[data-accounts-sidebar-filter]', 'accountsSidebarFilter', accountSidebarFilter);
  _syncSidebarFilterButtons('[data-history-filter]', 'historyFilter', historySidebarFilter);
  let sidebarResizeFrame = 0;
  const scheduleActiveSidebarIndicatorSync = () => {
    window.cancelAnimationFrame(sidebarResizeFrame);
    sidebarResizeFrame = window.requestAnimationFrame(() => {
      sidebarResizeFrame = 0;
      _syncAllActiveSidebarIndicators(true);
    });
  };
  if (typeof window.ResizeObserver !== 'function') window.addEventListener('resize', scheduleActiveSidebarIndicatorSync);
  if (typeof window.matchMedia === 'function') {
    for (const query of ['(max-width: 999px)', '(max-width: 1199px)']) {
      const mql = window.matchMedia(query);
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', scheduleActiveSidebarIndicatorSync);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleActiveSidebarIndicatorSync();
  });
  document.fonts?.ready?.then(scheduleActiveSidebarIndicatorSync).catch(() => {});
  document.getElementById('addFilesBtn').addEventListener('click', pickFiles);
  document.getElementById('addFolderBtn').addEventListener('click', pickFolder);
  document.getElementById('addMegaLinksBtn')?.addEventListener('click', openMegaImportModal);
  initMegaImportModal();
  document.getElementById('startUploadBtn').addEventListener('click', () => startUpload());
  document.getElementById('startSelectedBtn').addEventListener('click', () => startSelectedUpload());

  // Recent files sort headers
  document.getElementById('recentFilesHead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-recent-sort]');
    if (!th) return;
    activateRecentSortHeader(th);
  });
  document.getElementById('recentFilesHead').addEventListener('keydown', (e) => {
    const th = e.target.closest('th[data-recent-sort]');
    if (!th || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    activateRecentSortHeader(th);
  });
  document.getElementById('historyContainer').addEventListener('keydown', (e) => {
    const th = e.target.closest('th[data-history-sort]');
    if (!th || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    th.click();
  });

  // Recent files context menu
  document.getElementById('recentFilesBody').addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('.recent-file-row');
    if (!tr) return;
    e.preventDefault();
    e.stopPropagation();
    showRecentContextMenu(tr, e.clientX, e.clientY);
  });

  document.getElementById('recentContextMenu').addEventListener('click', (e) => {
    const item = e.target.closest('.ctx-item');
    if (!item) return;
    hideContextMenu();
    const action = item.dataset.action;
    if (action === 'recent-copy-links') copySelectedRecentLinks();
    else if (action === 'recent-delete') deleteSelectedRecentFiles();
  });
  document.querySelectorAll('.context-menu').forEach(menu => {
    menu.addEventListener('keydown', (e) => {
      const items = getVisibleContextMenuItems(menu);
      if (!items.length) return;
      const current = Math.max(0, items.indexOf(document.activeElement));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const offset = e.key === 'ArrowDown' ? 1 : -1;
        items[(current + offset + items.length) % items.length].focus();
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        items[e.key === 'Home' ? 0 : items.length - 1].focus();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        document.activeElement?.click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        hideContextMenu();
      }
    });
  });
  document.getElementById('reuploadSelectedBtn').addEventListener('click', () => retrySelectedJobs());
  document.getElementById('abortSelectedBtn').addEventListener('click', abortSelectedJobs);
  document.getElementById('automationPauseResumeBtn').addEventListener('click', toggleAutomationPauseResume);
  document.getElementById('abortAllBtn').addEventListener('click', abortAllUploads);
  document.getElementById('moveTopBtn').addEventListener('click', () => moveSelectedJobs('top'));
  document.getElementById('moveUpBtn').addEventListener('click', () => moveSelectedJobs('up'));
  document.getElementById('moveDownBtn').addEventListener('click', () => moveSelectedJobs('down'));
  document.getElementById('moveBottomBtn').addEventListener('click', () => moveSelectedJobs('bottom'));
  document.getElementById('accountsRunHealthCheckBtn').addEventListener('click', () => runHealthCheck('manual'));
  document.getElementById('toggleAllAccountsBtn').addEventListener('click', () => _setAllAccountGroupsOpen(!_allAccountGroupsOpen()));
  document.getElementById('copyAllLinksBtn').addEventListener('click', copyAllLinks);
  document.getElementById('clearRecentFilesBtn').addEventListener('click', clearAllRecentFiles);
  document.getElementById('exportRecentFilesBtn').addEventListener('click', exportAllRecentFiles);
  document.getElementById('retryFailedBtn').addEventListener('click', () => {
    const failedJobs = queueJobs.filter(j => j.status === 'error');
    retrySelectedJobs(failedJobs);
  });
  document.getElementById('importLogBtn').addEventListener('click', importUploadLog);
  document.getElementById('confirmHosterModalBtn').addEventListener('click', applyHosterSelection);
  document.getElementById('cancelHosterModalBtn').addEventListener('click', cancelHosterModal);
  document.getElementById('closeHosterModalBtn').addEventListener('click', cancelHosterModal);
  document.getElementById('selectAllHostersBtn').addEventListener('click', () => {
    document.querySelectorAll('input[data-hoster-modal]').forEach(input => {
      input.checked = true;
      input.closest('.hoster-option')?.classList.add('selected');
    });
    renderImportPlanSummary();
  });
  document.getElementById('clearHostersBtn').addEventListener('click', () => {
    document.querySelectorAll('input[data-hoster-modal]').forEach(input => {
      input.checked = false;
      input.closest('.hoster-option')?.classList.remove('selected');
    });
    renderImportPlanSummary();
  });
  document.getElementById('saveSettingsBtn').addEventListener('click', () => {
    saveSettings().catch(() => {});
  });
  document.getElementById('appAlertConfirmBtn').addEventListener('click', () => closeAppAlert(true));
  document.getElementById('appAlertAlternateBtn').addEventListener('click', () => closeAppAlert('alternate'));
  document.getElementById('appAlertCancelBtn').addEventListener('click', () => closeAppAlert(false));
  document.getElementById('appAlertCloseBtn').addEventListener('click', () => closeAppAlert(false));
  document.getElementById('appAlertModal').addEventListener('click', event => {
    if (event.target.id === 'appAlertModal') closeAppAlert(false);
  });
  document.addEventListener('keydown', event => {
    const modal = document.getElementById('appAlertModal');
    if (modal?.style.display !== 'flex') return;
    const focusable = [...modal.querySelectorAll('button:not([disabled]):not([hidden])')];
    if (event.key === 'Tab' && focusable.length) {
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if ((!event.shiftKey && document.activeElement === last) || (event.shiftKey && document.activeElement === first)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (event.key === 'Enter') {
      const confirm = document.getElementById('appAlertConfirmBtn');
      const safeActions = new Set([
        document.getElementById('appAlertCancelBtn'),
        document.getElementById('appAlertAlternateBtn'),
        document.getElementById('appAlertCloseBtn')
      ]);
      if (modal.dataset.defaultAction !== 'confirm' || safeActions.has(document.activeElement) || confirm?.disabled) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      confirm?.click();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeAppAlert(false);
    }
  }, true);

  document.getElementById('clearHistoryBtn').addEventListener('click', openHistoryClearModal);
  document.getElementById('confirmHistoryClearBtn').addEventListener('click', confirmHistoryClear);
  document.getElementById('cancelHistoryClearBtn').addEventListener('click', closeHistoryClearModal);
  document.getElementById('closeHistoryClearModalBtn').addEventListener('click', closeHistoryClearModal);
  document.getElementById('historyClearModal').addEventListener('click', event => {
    if (event.target.id === 'historyClearModal') closeHistoryClearModal();
  });
  document.getElementById('exportHistoryBtn').addEventListener('click', exportHistory);
  document.getElementById('exportSessionReportBtn').addEventListener('click', async () => {
    if (!_hasCompletedSessionBatch && sessionFilesData.length === 0) {
      await showAppAlert('Für diese Sitzung liegt noch kein abgeschlossener Upload vor');
      return;
    }
    const format = await showAppChoice({ title: 'Sitzungsbericht exportieren', message: 'Welches Format möchtest du speichern?', confirmText: 'CSV', alternateText: 'JSON' });
    if (format === false) return;
    try {
      const result = await window.api.exportSessionReport(format === 'alternate' ? 'json' : 'csv');
      if (result?.ok) showCopyToast(`Sitzungsbericht mit ${_formatUiInteger(result.totalRows || 0)} Uploads exportiert`);
      else if (!result?.canceled) await showAppAlert(result?.error || 'Sitzungsbericht konnte nicht exportiert werden.');
    } catch (err) {
      await showAppAlert(err?.message || 'Sitzungsbericht konnte nicht exportiert werden.');
    }
  });
  document.getElementById('queueSearchInput').addEventListener('input', applyQueueDetailFilters);
  document.getElementById('queueHosterFilter').addEventListener('change', applyQueueDetailFilters);
  document.getElementById('queueStatusFilter').addEventListener('change', applyQueueDetailFilters);
  document.getElementById('queueFilterResetBtn').addEventListener('click', resetQueueFilters);
  syncQueueFilterResetAction();

  const historyRetentionPicker = document.getElementById('historyRetentionPicker');
  const historyRetentionTrigger = document.getElementById('historyRetentionTrigger');
  const historyRetentionMenu = document.getElementById('historyRetentionMenu');
  historyRetentionTrigger.addEventListener('click', event => {
    event.stopPropagation();
    if (window.getComputedStyle(historyRetentionMenu).display === 'none' || historyRetentionMenu.classList.contains('menu-closing')) {
      openHistoryRetentionMenu();
    } else {
      closeHistoryRetentionMenu();
    }
  });
  historyRetentionTrigger.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    openHistoryRetentionMenu(true);
  });
  historyRetentionMenu.addEventListener('click', event => {
    const option = event.target.closest('[data-history-retention]');
    if (option) selectHistoryRetentionOption(option.dataset.historyRetention);
  });
  historyRetentionMenu.addEventListener('keydown', event => {
    const options = [...historyRetentionMenu.querySelectorAll('[data-history-retention]')];
    const current = options.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closeHistoryRetentionMenu(true);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const option = event.target.closest('[data-history-retention]');
      if (!option) return;
      event.preventDefault();
      selectHistoryRetentionOption(option.dataset.historyRetention);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? options.length - 1
        : (Math.max(0, current) + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
  });
  historyRetentionPicker.addEventListener('focusout', () => {
    window.setTimeout(() => {
      if (!historyRetentionPicker.contains(document.activeElement)) closeHistoryRetentionMenu();
    }, 0);
  });
  document.addEventListener('mousedown', event => {
    if (historyRetentionPicker.contains(event.target)) return;
    if (event.target instanceof window.Element && event.target.closest('label[for="historyRetentionTrigger"]')) return;
    closeHistoryRetentionMenu();
  });
  window.addEventListener('resize', positionHistoryRetentionMenu);
  document.addEventListener('scroll', event => {
    if (!_historyRetentionMenuOpen) return;
    if (!historyRetentionMenu.contains(event.target)) positionHistoryRetentionMenu();
  }, true);

  const historyRetentionSelect = document.getElementById('historyRetentionSelect');
  if (historyRetentionSelect) {
    historyRetentionSelect.addEventListener('change', async () => {
      const value = historyRetentionSelect.value;
      const prev = (config.globalSettings && config.globalSettings.historyRetention) || 'all';
      if (value !== 'all') {
        let preview = null;
        try {
          preview = await window.api.pruneHistory(value, { dryRun: true });
        } catch (error) {
          historyRetentionSelect.value = prev;
          syncHistoryRetentionPicker();
          showCopyToast(error?.message || String(error), 6000, 'error');
          return;
        }
        if (preview && preview.removedRows > 0) {
          const count = preview.removedRows.toLocaleString(getUiLocale());
          const noun = preview.removedRows === 1 ? 'Verlaufseintrag wird' : 'Verlaufseinträge werden';
          const ok = await showAppConfirm({ title: 'Aufbewahrung ändern?', message: `${count} ${noun} dauerhaft entfernt.`, confirmText: 'Entfernen', danger: true });
          if (!ok) {
            historyRetentionSelect.value = prev;
            syncHistoryRetentionPicker();
            return;
          }
        }
      }
      try {
        const res = await runConfigWrite(() => window.api.pruneHistory(value));
        config.globalSettings = { ...(config.globalSettings || {}), historyRetention: value };
        if (res && res.removedRows > 0) showCopyToast(`Verlauf gekürzt: ${res.removedRows.toLocaleString(getUiLocale())} entfernt`);
        loadHistory();
      } catch (error) {
        historyRetentionSelect.value = prev;
        syncHistoryRetentionPicker();
        showCopyToast(error.message || String(error), 6000, 'error');
      }
    });
  }

  // Auto health check toggle
  const autoToggle = document.getElementById('autoHealthCheckToggle');
  if (autoToggle) {
    autoToggle.checked = autoHealthCheckEnabled;
    autoToggle.addEventListener('change', (e) => {
      autoHealthCheckEnabled = !!e.target.checked;
      try { localStorage.setItem(AUTO_CHECK_PREF_KEY, autoHealthCheckEnabled ? '1' : '0'); } catch {}
      config.globalSettings = { ...(config.globalSettings || {}), autoHealthCheckEnabled };
      saveGlobalSettingsTracked({ autoHealthCheckEnabled }, { kind: 'save-global-settings-patch:autoHealthCheckEnabled' }).catch(() => {});
    });
  }

  // Virtual scroll for large queues
  const queueContainer = document.getElementById('queueContainer');
  if (queueContainer) queueContainer.addEventListener('scroll', _onQueueScroll, { passive: true });
  _bindVirtualWheel(queueContainer, () => _vPoolTbody !== null, _onQueueScroll);
  _bindVirtualWheel(document.getElementById('megaTwinContainer'), () => _megaVPoolTbody !== null, _onMegaTwinScroll);
  if (queueContainer && typeof window.ResizeObserver !== 'undefined') {
    let lastObservedWidth = queueContainer.clientWidth;
    new window.ResizeObserver(entries => {
      const width = Math.round(entries[0].contentRect.width);
      if (width <= 0) return;
      if (width !== lastObservedWidth) {
        lastObservedWidth = width;
        _applyFittedColumnWidths();
      }
      _onQueueScroll();
    }).observe(queueContainer);
  }

  // Queue table sorting
  document.querySelectorAll('#queueTable th.sortable').forEach(th => {
    const activateSort = (e) => {
      if (e.target.classList.contains('col-resizer')) return;
      const key = th.dataset.sort;
      if (queueSortState.key === key) queueSortState.direction = queueSortState.direction === 'asc' ? 'desc' : 'asc';
      else { queueSortState.key = key; queueSortState.direction = 'asc'; }
      _invalidateVirtualWindow();
      renderQueueTable();
    };
    th.addEventListener('click', activateSort);
    th.addEventListener('keydown', (e) => {
      if (!['Enter', ' '].includes(e.key)) return;
      e.preventDefault();
      activateSort(e);
    });
  });

  // Queue table column resizing (JDownloader-style)
  setupColumnResizing();

  document.getElementById('cancelShutdownBtn').addEventListener('click', async () => {
    try { await window.api.cancelShutdown(); } catch {}
    if (shutdownCountdownInterval) { clearInterval(shutdownCountdownInterval); shutdownCountdownInterval = null; }
    const overlay = document.getElementById('shutdownOverlay');
    overlay.style.display = 'none';
    overlay.setAttribute('aria-hidden', 'true');
    _popModalFocus(overlay);
  });

  document.getElementById('upload-view').addEventListener('click', (e) => {
    if (e.target.closest('.view-main') && !e.target.closest('.queue-row, .twin-caption-bar, .btn, .toolbar-btn, .queue-command-bar, .queue-filter-bar, th, .context-menu, .recent-files-panel')) {
      if (selectedJobIds.size > 0) {
        if (e.target.closest('#megaTwinPane, #queueMainPane')) {
          _setQueuePaneSelection(false);
        } else {
          selectedJobIds.clear();
          selectionAnchorJobId = null;
          applyQueueSelectionClasses();
          updateQueueActionButtons();
        }
      }
    }
  });

  document.getElementById('upload-view').addEventListener('contextmenu', (e) => {
    if (e.target.closest('.queue-row, input, textarea, select, .recent-files-panel')) return;
    if (queueJobs.length === 0 && selectedFiles.length === 0) return;
    e.preventDefault();
    contextMenuTargetJobId = null;
    showContextMenu(e.clientX, e.clientY);
  });

  document.getElementById('hosterModal').addEventListener('click', (e) => {
    if (e.target.id === 'hosterModal') cancelHosterModal();
  });

  // Account management
  document.getElementById('addAccountBtn').addEventListener('click', () => openAccountModal(null));
  document.getElementById('closeAccountModalBtn').addEventListener('click', closeAccountModal);
  document.getElementById('cancelAccountModalBtn').addEventListener('click', closeAccountModal);
  document.getElementById('saveAccountBtn').addEventListener('click', saveAccount);
  document.getElementById('accountModal').addEventListener('click', (e) => {
    if (e.target.id === 'accountModal') closeAccountModal();
  });

  setupAccountPicker();
  document.getElementById('accountCredsFields').addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.id === 'accField_otp' && !event.isComposing) {
      event.preventDefault();
      saveAccount();
    }
  });

  // Delete account modal
  document.getElementById('closeDeleteModalBtn').addEventListener('click', closeDeleteModal);
  document.getElementById('cancelDeleteBtn').addEventListener('click', closeDeleteModal);
  document.getElementById('confirmDeleteBtn').addEventListener('click', () => {
    const modal = document.getElementById('deleteAccountModal');
    const accountId = modal.dataset.accountId;
    if (accountId) deleteAccount(accountId);
  });
  document.getElementById('deleteAccountModal').addEventListener('click', (e) => {
    if (e.target.id === 'deleteAccountModal') closeDeleteModal();
  });

  // Job log modal
  document.getElementById('closeJobLogBtn')?.addEventListener('click', hideJobLogModal);
  document.getElementById('closeJobLogBtn2')?.addEventListener('click', hideJobLogModal);
  document.getElementById('copyJobLogBtn')?.addEventListener('click', copyJobLogToClipboard);
  document.getElementById('jobLogModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'jobLogModal') hideJobLogModal();
  });

  document.getElementById('headerUpdateBtn')?.addEventListener('click', () => requestUpdateCheck({ forceRefresh: false }));
  document.getElementById('installUpdateBtn')?.addEventListener('click', installKnownUpdate);
  document.getElementById('dismissUpdateBtn')?.addEventListener('click', handleUpdateDismiss);
  document.getElementById('updateCloseBtn')?.addEventListener('click', closeUpdateDialog);
  document.getElementById('updateBanner')?.addEventListener('click', (event) => {
    if (event.target.id === 'updateBanner') closeUpdateDialog();
  });
  document.addEventListener('keydown', _handleUpdateDialogKeydown, true);
  _syncHeaderUpdateState();
}

// --- Update UI ---
function _cleanUpdateReleaseText(value) {
  return String(value || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function _renderUpdateReleaseNotes(container, value) {
  const fragment = document.createDocumentFragment();
  let consumed = 0;
  for (const rawLine of String(value || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    const bullet = line.match(/^[-*+]\s+(.+)$/);
    const className = heading
      ? (heading[1].length <= 2 ? 'update-release-heading' : 'update-release-category')
      : bullet
        ? 'update-release-item'
        : 'update-release-line';
    const source = heading ? heading[2] : bullet ? `• ${bullet[1]}` : line;
    const cleaned = _cleanUpdateReleaseText(source);
    const displayText = className === 'update-release-heading' && cleaned.toLocaleLowerCase('en-US') === "what's new"
      ? `${cleaned}?`
      : cleaned;
    const available = 2400 - consumed;
    if (available <= 0) break;
    const text = displayText.length > available ? `${displayText.slice(0, Math.max(0, available - 1))}…` : displayText;
    const element = document.createElement('div');
    element.className = className;
    element.textContent = text;
    fragment.appendChild(element);
    consumed += text.length;
    if (text.endsWith('…')) break;
  }
  container.replaceChildren(fragment);
  return container.childElementCount > 0;
}

function formatUpdatePublicationDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = number => String(number).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} - ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function showUpdateBanner(info) {
  if (!info) return;
  _knownUpdateInfo = { ...info, available: true };
  if (_updateInstallBusy) {
    _syncHeaderUpdateState();
    _setUpdateDialogVisible(true);
    return;
  }
  _updateInstallBusy = false;
  const version = String(info.remoteVersion || '').replace(/^v/i, '') || 'unbekannt';
  const title = document.getElementById('updateDialogTitle');
  const message = document.getElementById('updateMessage');
  const notes = document.getElementById('updateReleaseNotes');
  const notesBody = document.getElementById('updateReleaseNotesBody');
  const installButton = document.getElementById('installUpdateBtn');
  if (title) title.textContent = 'Eine neue Version ist verfügbar!';
  if (message) {
    const publishedAt = formatUpdatePublicationDate(info.publishedAt);
    message.textContent = `Update v${version} verfügbar${publishedAt ? ` (${publishedAt})` : ''}`;
    message.hidden = false;
  }
  if (notes && notesBody) {
    notes.hidden = !_renderUpdateReleaseNotes(notesBody, info.releaseNotes);
  }
  if (installButton) {
    installButton.disabled = false;
    installButton.textContent = 'Jetzt installieren';
  }
  _updateDownloadAttempt = 0;
  _updateProgressHighWater = 0;
  _setUpdateProgress(0, 'Bereit zum Download', 'ready', { instant: true });
  _setUpdateProgressDetails(null);
  _setUpdateDialogBusy(false);
  _syncHeaderUpdateState();
  _setUpdateDialogVisible(true);
}

function handleUpdateProgress(data) {
  const progress = data || {};
  const message = document.getElementById('updateMessage');
  const button = document.getElementById('installUpdateBtn');
  if (message) message.hidden = false;
  if (progress.stage === 'starting') {
    _updateInstallBusy = true;
    _updateDownloadAttempt = Math.max(1, Number(progress.attempt) || 1);
    _updateProgressHighWater = 0;
    _setUpdateDialogBusy(true, true);
    _setUpdateProgress(0, 'Download 0%', 'downloading', { instant: true });
    _setUpdateProgressDetails(null);
    if (button) button.textContent = 'Download 0%';
  } else if (progress.stage === 'retrying') {
    const attempt = Math.max(2, Number(progress.attempt) || (_updateDownloadAttempt + 1));
    const maxAttempts = Math.max(attempt, Number(progress.maxAttempts) || 3);
    const retryText = `Neuer Versuch ${attempt}/${maxAttempts}...`;
    _updateInstallBusy = true;
    _updateDownloadAttempt = attempt;
    _updateProgressHighWater = 0;
    _setUpdateDialogBusy(true, true);
    _setUpdateProgress(0, retryText, 'downloading', { instant: true });
    _setUpdateProgressDetails(null);
    if (button) button.textContent = retryText;
  } else if (progress.stage === 'downloading') {
    const attempt = Math.max(1, Number(progress.attempt) || _updateDownloadAttempt || 1);
    const attemptChanged = attempt !== _updateDownloadAttempt;
    const rawPercent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    if (attemptChanged) {
      _updateDownloadAttempt = attempt;
      _updateProgressHighWater = rawPercent;
    } else {
      _updateProgressHighWater = Math.max(_updateProgressHighWater, rawPercent);
    }
    const percent = _updateProgressHighWater;
    const displayPercent = Math.round(percent);
    const maxAttempts = Math.max(attempt, Number(progress.maxAttempts) || 3);
    const label = attemptChanged && attempt > 1 && rawPercent === 0
      ? `Neuer Versuch ${attempt}/${maxAttempts}...`
      : `Download ${displayPercent}%`;
    _updateInstallBusy = true;
    _setUpdateDialogBusy(true, true);
    _setUpdateProgress(percent, label, 'downloading', { instant: attemptChanged });
    _setUpdateProgressDetails(progress);
    if (button) button.textContent = label;
  } else if (progress.stage === 'verifying') {
    _updateInstallBusy = true;
    _updateProgressHighWater = 100;
    _setUpdateDialogBusy(true, false);
    _setUpdateProgress(100, 'Prüfen…', 'verifying');
    if (button) button.textContent = 'Prüfen…';
  } else if (progress.stage === 'prepared') {
    _updateInstallBusy = true;
    _updateProgressHighWater = 100;
    _setUpdateDialogBusy(true, false);
    _setUpdateProgress(100, 'Neustart…', 'prepared');
    if (button) button.textContent = 'Neustart…';
  } else if (progress.stage === 'launching' || progress.stage === 'done') {
    _updateInstallBusy = true;
    _updateProgressHighWater = 100;
    _setUpdateDialogBusy(true, false);
    _setUpdateProgress(100, 'Neustart…', 'prepared');
    if (button) button.textContent = 'Neustart…';
  } else if (progress.stage === 'aborted') {
    _updateInstallBusy = false;
    _setUpdateDialogBusy(false);
    const currentProgress = _updateProgressHighWater || Number(document.getElementById('updateProgressBar')?.getAttribute('aria-valuenow')) || 0;
    _setUpdateProgress(currentProgress, 'Download abgebrochen', 'aborted');
    _setUpdateProgressDetails(null);
    if (button) {
      button.disabled = false;
      button.textContent = 'Wiederholen';
    }
    _setUpdateDialogVisible(true);
  } else if (progress.stage === 'error') {
    _updateInstallBusy = false;
    _setUpdateDialogBusy(false);
    const currentProgress = _updateProgressHighWater || Number(document.getElementById('updateProgressBar')?.getAttribute('aria-valuenow')) || 0;
    const errorText = `Update fehlgeschlagen: ${String(progress.error || 'Unbekannter Fehler').slice(0, 400)}`;
    _setUpdateProgress(currentProgress, errorText, 'error');
    if (button) {
      button.disabled = false;
      button.textContent = 'Wiederholen';
    }
    _setUpdateDialogVisible(true);
  }
}

function _isUpdateDialogVisible() {
  const overlay = document.getElementById('updateBanner');
  return Boolean(overlay && overlay.style.display !== 'none' && overlay.getAttribute('aria-hidden') !== 'true');
}

function _setUpdateBackgroundInert(active) {
  const overlay = document.getElementById('updateBanner');
  if (!overlay) return;
  if (active) {
    if (_updateDialogInertState.length > 0) return;
    _updateDialogInertState = Array.from(document.body.children)
      .filter(element => element !== overlay && !(typeof element.contains === 'function' && element.contains(overlay)) && 'inert' in element)
      .map(element => ({ element, inert: element.inert }));
    _updateDialogInertState.forEach(({ element }) => { element.inert = true; });
    return;
  }
  _updateDialogInertState.forEach(({ element, inert }) => {
    if (element.isConnected) element.inert = inert;
  });
  _updateDialogInertState = [];
}

function _getUpdateDialogFocusable() {
  const dialog = document.querySelector('#updateBanner .update-dialog');
  if (!dialog) return [];
  return Array.from(dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'))
    .filter(element => !element.hidden && element.getClientRects().length > 0 && window.getComputedStyle(element).visibility !== 'hidden');
}

function _focusUpdateDialog() {
  const dialog = document.querySelector('#updateBanner .update-dialog');
  if (!dialog) return;
  const target = _getUpdateDialogFocusable()[0] || dialog;
  target.focus();
}

function _handleUpdateDialogKeydown(event) {
  if (!_isUpdateDialogVisible()) return;
  const dialog = document.querySelector('#updateBanner .update-dialog');
  if (!dialog) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!_updateInstallBusy) closeUpdateDialog();
    return;
  }
  if (event.key !== 'Tab') {
    if (!dialog.contains(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      _focusUpdateDialog();
    }
    return;
  }
  const focusable = _getUpdateDialogFocusable();
  if (focusable.length === 0) {
    event.preventDefault();
    event.stopImmediatePropagation();
    dialog.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const activeElement = document.activeElement;
  if (!dialog.contains(activeElement) || (!event.shiftKey && activeElement === last) || (event.shiftKey && activeElement === first)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    (event.shiftKey ? last : first).focus();
  }
}

function _setUpdateDialogVisible(visible) {
  const overlay = document.getElementById('updateBanner');
  if (!overlay) return;
  if (visible) {
    const wasVisible = _isUpdateDialogVisible();
    if (!wasVisible) {
      _updateDialogReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      _setUpdateBackgroundInert(true);
    }
    overlay.style.display = 'flex';
    overlay.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => {
      const dialog = overlay.querySelector('.update-dialog');
      if (_isUpdateDialogVisible() && dialog && !dialog.contains(document.activeElement)) _focusUpdateDialog();
    });
  } else {
    overlay.style.display = 'none';
    overlay.setAttribute('aria-hidden', 'true');
    _setUpdateBackgroundInert(false);
    const returnFocus = _updateDialogReturnFocus;
    _updateDialogReturnFocus = null;
    if (returnFocus && returnFocus !== document.body && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
    if (overlay.contains(document.activeElement)) {
      const headerButton = document.getElementById('headerUpdateBtn');
      if (headerButton && !headerButton.disabled && headerButton.getClientRects().length > 0) headerButton.focus();
      if (overlay.contains(document.activeElement)) document.activeElement.blur();
    }
  }
}

function closeUpdateDialog() {
  if (_updateInstallBusy) return false;
  _setUpdateDialogVisible(false);
  return true;
}

async function handleUpdateDismiss() {
  if (!_updateInstallBusy) return closeUpdateDialog();
  if (!_updateDownloadCancelable || _updateCancelBusy) return false;
  _updateCancelBusy = true;
  _setUpdateDialogBusy(true, true);
  const currentProgress = _updateProgressHighWater || Number(document.getElementById('updateProgressBar')?.getAttribute('aria-valuenow')) || 0;
  _setUpdateProgress(currentProgress, 'Abbrechen…', 'aborted');
  try {
    const canceled = await window.api.abortUpdate();
    if (!canceled) handleUpdateProgress({ stage: 'error', error: 'Update konnte nicht abgebrochen werden' });
  } catch (error) {
    handleUpdateProgress({ stage: 'error', error: error && error.message ? error.message : String(error) });
  }
  return false;
}

function _setUpdateDialogBusy(busy, cancelable = false) {
  _updateDownloadCancelable = Boolean(busy && cancelable);
  if (!busy) _updateCancelBusy = false;
  const dialog = document.querySelector('#updateBanner .update-dialog');
  if (dialog) dialog.setAttribute('aria-busy', busy ? 'true' : 'false');
  const installButton = document.getElementById('installUpdateBtn');
  const dismissButton = document.getElementById('dismissUpdateBtn');
  const closeButton = document.getElementById('updateCloseBtn');
  if (installButton) installButton.disabled = busy;
  if (closeButton) closeButton.disabled = busy;
  if (dismissButton) {
    dismissButton.classList.toggle('update-cancel-button', Boolean(busy && cancelable));
    dismissButton.disabled = Boolean(busy && (!cancelable || _updateCancelBusy));
    dismissButton.textContent = busy && cancelable
      ? (_updateCancelBusy ? 'Abbrechen…' : 'Download abbrechen')
      : 'Abbrechen';
  }
  if (busy && dialog && (!dialog.contains(document.activeElement) || document.activeElement.matches?.(':disabled'))) dialog.focus();
}

function _setUpdateProgress(percent, text, state = 'ready', options = {}) {
  const { instant = false } = options || {};
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const rounded = Math.round(clamped);
  const ratio = clamped / 100;
  const progressText = document.getElementById('updateProgressText');
  const progressBar = document.getElementById('updateProgressBar');
  if (progressText) progressText.textContent = text;
  if (progressBar) {
    if (instant) progressBar.classList.add('no-transition');
    progressBar.setAttribute('aria-valuenow', String(rounded));
    progressBar.setAttribute('aria-valuetext', String(text || `${rounded}%`));
    progressBar.dataset.state = state;
    if ('value' in progressBar) progressBar.value = rounded;
    progressBar.style.transform = `scaleX(${ratio})`;
    if (instant) {
      void progressBar.offsetWidth;
      progressBar.classList.remove('no-transition');
    }
  }
}

function _setUpdateProgressDetails(progress) {
  const details = document.getElementById('updateProgressDetails');
  if (!details) return;
  const size = document.getElementById('updateProgressSize');
  const speed = document.getElementById('updateProgressSpeed');
  const eta = document.getElementById('updateProgressEta');
  const downloaded = Math.max(0, Number(progress?.bytesDownloaded) || 0);
  const total = Math.max(0, Number(progress?.bytesTotal) || 0);
  if (total <= 0) {
    if (size) size.textContent = '';
    if (speed) speed.textContent = '';
    if (eta) eta.textContent = '';
    details.hidden = true;
    return;
  }
  const bytesPerSecond = Math.max(0, Number(progress?.bytesPerSecond) || 0);
  const etaSeconds = Number.isFinite(Number(progress?.etaSeconds)) ? Math.max(0, Number(progress.etaSeconds)) : 0;
  if (size) size.textContent = `${formatSize(downloaded)} / ${formatSize(total)}`;
  if (speed) speed.textContent = formatSpeed(bytesPerSecond / 1000);
  if (eta) eta.textContent = `ETA ${formatTime(etaSeconds)}`;
  details.hidden = false;
}

async function installKnownUpdate() {
  if (_updateInstallBusy) return;
  if (!_knownUpdateInfo || !_knownUpdateInfo.available) {
    await requestUpdateCheck();
    return;
  }
  _updateInstallBusy = true;
  _updateDownloadAttempt = 1;
  _updateProgressHighWater = 0;
  _setUpdateDialogBusy(true, true);
  _setUpdateProgress(0, 'Download 0%', 'downloading', { instant: true });
  _setUpdateProgressDetails(null);
  const button = document.getElementById('installUpdateBtn');
  if (button) button.textContent = 'Download 0%';
  try {
    await persistQueueStateNow({ force: true });
    const result = await window.api.installUpdate();
    if (result && result.canceled) {
      handleUpdateProgress({ stage: 'aborted', error: result.error || 'Update abgebrochen' });
      return;
    }
    if (result && result.started === false) throw new Error(result.error || 'Update konnte nicht gestartet werden');
  } catch (error) {
    handleUpdateProgress({ stage: 'error', error: error && error.message ? error.message : String(error) });
  }
}

let shutdownCountdownInterval = null;
function handleShutdownCountdown(data) {
  const overlay = document.getElementById('shutdownOverlay');
  const msgEl = document.getElementById('shutdownMessage');
  const cancelBtn = document.getElementById('cancelShutdownBtn');
  if (!overlay || !msgEl) return;
  if (cancelBtn) cancelBtn.style.display = '';
  overlay.style.display = 'flex';

  const labels = { sleep: 'Ruhezustand', shutdown: 'Herunterfahren', restart: 'Neustart' };
  let remaining = data.seconds || 60;
  msgEl.textContent = localizeUiText(`${labels[data.mode] || data.mode} in ${remaining}s...`);
  overlay.setAttribute('aria-hidden', 'false');
  _pushModalFocus(overlay, { initialFocus: cancelBtn, syncFocus: true });

  if (shutdownCountdownInterval) clearInterval(shutdownCountdownInterval);
  shutdownCountdownInterval = setInterval(() => {
    remaining = Math.max(0, remaining - 1);
    msgEl.textContent = localizeUiText(`${labels[data.mode] || data.mode} in ${remaining}s...`);
    if (remaining <= 0) {
      clearInterval(shutdownCountdownInterval);
      shutdownCountdownInterval = null;
    }
  }, 1000);
}

// --- Auto-deduplicate restored queue against own upload log on startup ---
async function _autoDeduplicateFromLog() {
  if (queueJobs.length === 0 && selectedFiles.length === 0) {
    _startupQueueEvidenceAvailable = true;
    return true;
  }
  try {
    const [entries, completionRows] = await Promise.all([
      window.api.readOwnUploadLog(),
      typeof window.api.getAutomationCompletions === 'function' ? window.api.getAutomationCompletions() : Promise.resolve([])
    ]);
    const ledgerCandidates = queueJobs.map(job => ({
      path: job.file,
      size: job.sourceSize ?? job.automationSize ?? job.bytesTotal,
      mtimeMs: job.sourceMtimeMs ?? job.automationMtimeMs,
      fileIdentity: job.sourceFileIdentity,
      eligibleHosters: [job.hoster]
    }));
    const ledgerState = window.AutomationControl.classifyAutomationCompletionLedger({
      candidates: ledgerCandidates,
      completionRows
    });
    const ledgerRemovedIds = new Set();
    for (let index = 0; index < ledgerState.remainingByPath.length; index++) {
      if (ledgerState.remainingByPath[index].hosters.length === 0 && queueJobs[index]?.id) ledgerRemovedIds.add(queueJobs[index].id);
    }
    const removed = [];
    if (ledgerRemovedIds.size > 0) {
      for (const job of queueJobs) {
        if (!ledgerRemovedIds.has(job.id)) continue;
        if (window.SourceCleanupPolicy) window.SourceCleanupPolicy.markCompleted(queueJobs, job, 'win32');
        removed.push(job);
      }
      queueJobs = queueJobs.filter(job => !ledgerRemovedIds.has(job.id));
    }
    if (Array.isArray(entries) && entries.length > 0) {
      const partitioned = window.QueueDedup.partitionRestoredJobsByLog(queueJobs.filter(job => !job.sourceFileIdentity), entries, _restoredSnapshotSavedAt);
      for (const job of partitioned.removed) {
        if (window.SourceCleanupPolicy) window.SourceCleanupPolicy.markCompleted(queueJobs, job, 'win32');
      }
      queueJobs = queueJobs.filter(job => job.sourceFileIdentity).concat(partitioned.kept);
      removed.push(...partitioned.removed);
    }
    for (const job of removed) {
      if (job.file && job.hoster) _completedUploadKeys.add(`${job.file}|${job.hoster}`);
    }
    const selectedLedger = window.AutomationControl.classifyAutomationCompletionLedger({
      candidates: selectedFiles.map(file => ({
        path: file.path,
        size: file.size,
        mtimeMs: file.mtimeMs,
        fileIdentity: file.fileIdentity,
        eligibleHosters: getSelectedHosters()
      })),
      completionRows
    });
    for (const entry of selectedLedger.completedByPath) {
      for (const hoster of entry.hosters) _completedUploadKeys.add(`${entry.path}|${hoster}`);
    }
    if (removed.length > 0) {
      rebuildJobIndex();
      syncSelectedFilesFromQueue();
      persistQueueStateSoon(true);
      window.api.debugLog(`auto-dedup: removed ${removed.length} completed jobs from restored queue`);
    }
    if (Array.isArray(entries) && entries.length > 0) {
      const seedKeys = window.QueueDedup.completedSelectionKeys(selectedFiles.filter(file => !file.fileIdentity), getSelectedHosters(), entries, _restoredSnapshotSavedAt);
      if (seedKeys.length > 0) {
        for (const key of seedKeys) _completedUploadKeys.add(key);
        window.api.debugLog(`auto-dedup: seeded ${seedKeys.length} completed file|hoster keys from log so buildQueuePreview won't re-create ghosts`);
      }
    }
    _startupQueueEvidenceAvailable = true;
    return true;
  } catch (error) {
    _startupQueueEvidenceAvailable = false;
    window.api.debugLog(`startup completion evidence failed: ${error?.message || String(error)}`);
    return false;
  }
}

async function importUploadLog() {
  if (_importLogInFlight) return;
  _importLogInFlight = true;
  try {
    const result = await window.api.importUploadLog();
    if (!result || result.canceled) return;
    const entries = result.entries || [];
    if (entries.length === 0) {
      showCopyToast('Keine Einträge im Log gefunden');
      return;
    }

    const logKeys = new Set();
    for (const entry of entries) {
      if (!entry || entry.confirmed === false || !entry.fileName || !entry.hoster) continue;
      logKeys.add(`${entry.fileName.toLowerCase()}|${entry.hoster.toLowerCase()}`);
    }

    const hasFiniteMetadata = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
    const matchingJobs = queueJobs.filter(job => {
      const key = `${job.fileName.toLowerCase()}|${job.hoster.toLowerCase()}`;
      return logKeys.has(key) && job.status !== 'done';
    });
    const localMatchingJobs = matchingJobs.filter(job => job.sourceType !== 'mega');
    const missingMetadata = localMatchingJobs.filter(job => {
      const size = job.sourceSize ?? job.automationSize ?? job.bytesTotal;
      const mtimeMs = job.sourceMtimeMs ?? job.automationMtimeMs;
      return !hasFiniteMetadata(size) || !hasFiniteMetadata(mtimeMs);
    });
    const inspectedMetadata = new Map();
    if (missingMetadata.length > 0) {
      const inspection = await window.api.inspectImportFiles(missingMetadata.map(job => ({ path: job.file, name: job.fileName })), []);
      for (const file of Array.isArray(inspection?.accepted) ? inspection.accepted : []) {
        inspectedMetadata.set(normalizeAutomationPath(file.path), file);
      }
    }
    const completionRows = [];
    const verifiedLocalJobIds = new Set();
    for (const job of localMatchingJobs) {
      const inspected = inspectedMetadata.get(normalizeAutomationPath(job.file));
      const size = job.sourceSize ?? job.automationSize ?? inspected?.size ?? job.bytesTotal;
      const mtimeMs = job.sourceMtimeMs ?? job.automationMtimeMs ?? inspected?.mtimeMs;
      if (!hasFiniteMetadata(size) || !hasFiniteMetadata(mtimeMs)) continue;
      verifiedLocalJobIds.add(job.id);
      completionRows.push({
        path: job.file,
        hoster: job.hoster,
        size,
        mtimeMs,
        completedAt: Date.now()
      });
    }
    const unverifiedLocalCount = localMatchingJobs.length - verifiedLocalJobIds.size;
    const removableJobIds = new Set(
      matchingJobs
        .filter(job => job.sourceType === 'mega' || verifiedLocalJobIds.has(job.id))
        .map(job => job.id)
    );
    if (completionRows.length > 0 && typeof window.api.recordAutomationCompletions === 'function') {
      try {
        await window.api.recordAutomationCompletions(completionRows);
        invalidateAutomationEvidenceSnapshot();
      } catch {
        showCopyToast('Abschlussnachweise konnten nicht gespeichert werden.', 7000, 'error');
        return;
      }
    }

    const activeMatchIds = matchingJobs
      .filter(job => removableJobIds.has(job.id) && ['uploading', 'queued', 'retrying', 'getting-server'].includes(job.status))
      .map(job => job.id);
    if (activeMatchIds.length > 0) {
      try { await window.api.cancelSelectedJobs(activeMatchIds); } catch {}
    }

    let removed = 0;
    const jobsToRemove = queueJobs.filter(job => removableJobIds.has(job.id) && job.status !== 'done');
    for (const job of jobsToRemove) {
      if (window.SourceCleanupPolicy) window.SourceCleanupPolicy.markCompleted(queueJobs, job, 'win32');
    }
    const jobsToRemoveSet = new Set(jobsToRemove);
    queueJobs = queueJobs.filter(job => {
      if (jobsToRemoveSet.has(job)) {
        removeJobFromIndex(job);
        if (job.file && job.hoster) _completedUploadKeys.add(`${job.file}|${job.hoster}`);
        removed++;
        return false;
      }
      return true;
    });

    if (removed > 0) {
      selectedJobIds.clear();
      selectionAnchorJobId = null;
      syncSelectedFilesFromQueue();
      rebuildJobIndex();
      renderQueueTable();
      updateUploadView({ rebuildPreview: false });
      updateStatusBar();
      persistQueueStateSoon(true);
    }

    if (unverifiedLocalCount > 0) {
      if (removed > 0) {
        showCopyToast(`${_formatUiInteger(removed)} bereits hochgeladene Jobs aus Queue entfernt (${_formatUiInteger(entries.length)} Log-Einträge gelesen, ${_formatUiInteger(unverifiedLocalCount)} lokale Jobs mangels Dateinachweis übersprungen)`, 7000, 'warning');
      } else {
        showCopyToast(`Abschlussnachweise konnten für ${_formatUiInteger(unverifiedLocalCount)} lokale Jobs nicht ermittelt werden.`, 7000, 'warning');
      }
    } else {
      showCopyToast(`${_formatUiInteger(removed)} bereits hochgeladene Jobs aus Queue entfernt (${_formatUiInteger(entries.length)} Log-Einträge gelesen)`);
    }
  } catch (err) {
    showCopyToast(`Import fehlgeschlagen: ${err?.message || err}`, 6000, 'error');
  } finally {
    _importLogInFlight = false;
  }
}

function copyAllLinks() {
  const seen = new Set();
  const rows = [];
  for (const j of queueJobs) {
    if (j.status !== 'done' || !j.result) continue;
    const url = j.result.download_url || j.result.embed_url || '';
    if (!url) continue;
    const key = `${url}\u0001${j.fileName || ''}\u0001${j.hoster || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ fileName: j.fileName || '', hoster: j.hoster || '', url });
  }
  for (const r of sessionFilesData) {
    if (r.isError || !r.link) continue;
    const key = `${r.link}\u0001${r.filename || ''}\u0001${r.host || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ fileName: r.filename || '', hoster: r.host || '', url: r.link });
  }
  if (rows.length === 0) return;
  const formatEl = document.getElementById('linkExportFormat');
  const fmt = (formatEl && formatEl.value) || 'plain';
  const text = window.Stats ? window.Stats.formatLinks(rows, fmt) : rows.map(r => r.url).join('\n');
  void _copyTextWithToast(text, `${_formatUiInteger(rows.length)} Link${rows.length === 1 ? '' : 's'} als ${fmt.toUpperCase()} kopiert`);
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${_formatUiInteger(Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${_formatUiDecimal(bytes / 1024, 1)} kB`;
  if (bytes < 1024 * 1024 * 1024) return `${_formatUiDecimal(bytes / (1024 * 1024), 1)} MB`;
  return `${_formatUiDecimal(bytes / (1024 * 1024 * 1024), 2)} GB`;
}

function formatSpeed(kbs) {
  if (!Number.isFinite(kbs) || kbs <= 0) return '0 kB/s';
  if (kbs >= 1000) return `${_formatUiDecimal(kbs / 1000, 1)} MB/s`;
  return `${_formatUiInteger(Math.round(kbs))} kB/s`;
}

function formatTime(seconds) {
  if (!seconds || seconds <= 0) return '00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

function pad(n) { return String(Math.floor(n)).padStart(2, '0'); }

const _dateTimeFormatters = new Map();

function getDateTimeFormatters(locale) {
  let formatters = _dateTimeFormatters.get(locale);
  if (!formatters) {
    formatters = {
      date: new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric' }),
      time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', ...(locale.startsWith('de') ? { hourCycle: 'h23' } : {}) })
    };
    _dateTimeFormatters.set(locale, formatters);
  }
  return formatters;
}

function formatDateTime(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return { ts: 0, text: localizeUiText('Unbekannt') };
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return { ts: 0, text: localizeUiText('Unbekannt') };
  const formatters = getDateTimeFormatters(getUiLocale());
  return {
    ts: date.getTime(),
    text: formatters.date.format(date) + ' ' + formatters.time.format(date)
  };
}

function loadAutoCheckPreference() {
  try {
    const stored = localStorage.getItem(AUTO_CHECK_PREF_KEY);
    if (stored === '0' || stored === '1') return stored === '1';
  }
  catch {}
  return config.globalSettings?.autoHealthCheckEnabled !== false;
}

// --- Queue table column resizing (JDownloader-style) ---
// Two-tier widths: _idealColumnWidths is what the user set (persisted); the
// displayed widths are scaled proportionally if the window is too narrow to fit
// all ideals (fullscreen → windowed). We never overwrite ideals just because
const _idealColumnWidths = {};
let _hasCustomColumnWidths = false;
let _lastFittedQueueWidth = 0;
const _DEFAULT_QUEUE_COL_RATIOS = {
  filename: 0.23,
  size: 0.14,
  host: 0.10,
  status: 0.18,
  elapsed: 0.06,
  remaining: 0.06,
  speed: 0.10,
  progress: 0.13
};
const _QUEUE_COL_MIN_WIDTHS = {
  filename: 120,
  size: 78,
  host: 72,
  status: 136,
  elapsed: 46,
  remaining: 46,
  speed: 64,
  progress: 72
};

function _getQueueColMinWidth(col) {
  return _QUEUE_COL_MIN_WIDTHS[col] ?? 48;
}

function restoreQueueColumnWidths() {
  try {
    const raw = localStorage.getItem(QUEUE_COL_WIDTHS_KEY);
    if (raw) {
      const widths = JSON.parse(raw);
      if (widths && typeof widths === 'object') {
        for (const [col, val] of Object.entries(widths)) {
          if (typeof val === 'number' && Number.isFinite(val) && val > 0) _idealColumnWidths[col] = val;
        }
      }
    }
    _hasCustomColumnWidths = Object.keys(_idealColumnWidths).length > 0;
    _applyFittedColumnWidths();
  } catch {}
}

function saveDraggedColumnWidth(col, width, snapshotWidths = null) {
  if (!col || typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return;
  const ths = Array.from(document.querySelectorAll('#queueTable th[data-col]'));
  const container = document.getElementById('queueContainer');
  const available = Math.floor(container?.clientWidth || 0);
  if (ths.length === 0) {
    _idealColumnWidths[col] = Math.max(_getQueueColMinWidth(col), width);
    _hasCustomColumnWidths = true;
    try { localStorage.setItem(QUEUE_COL_WIDTHS_KEY, JSON.stringify(_idealColumnWidths)); } catch {}
    return;
  }

  const refFallback = available > 0 ? available : 1200;
  const baseWidths = {};
  let baseSum = 0;
  for (const th of ths) {
    const c = th.dataset.col;
    let w = 0;
    if (snapshotWidths && typeof snapshotWidths[c] === 'number' && Number.isFinite(snapshotWidths[c]) && snapshotWidths[c] > 0) {
      w = snapshotWidths[c];
    } else if (typeof _idealColumnWidths[c] === 'number' && Number.isFinite(_idealColumnWidths[c]) && _idealColumnWidths[c] > 0) {
      w = _idealColumnWidths[c] <= 1 ? _idealColumnWidths[c] * refFallback : _idealColumnWidths[c];
    } else {
      const rectW = th.getBoundingClientRect().width;
      w = rectW > 0 ? rectW : (_DEFAULT_QUEUE_COL_RATIOS[c] ?? (1 / ths.length)) * refFallback;
    }
    baseWidths[c] = w;
    baseSum += w;
  }

  const refTotal = available > 0 ? available : (baseSum > 0 ? baseSum : 1200);
  const colMin = _getQueueColMinWidth(col);
  const otherCols = ths.map(t => t.dataset.col).filter(c => c !== col);
  const otherMinsTotal = otherCols.reduce((acc, c) => acc + _getQueueColMinWidth(c), 0);
  const totalMin = colMin + otherMinsTotal;
  let targetPx;
  if (refTotal >= totalMin) {
    targetPx = Math.max(colMin, Math.min(width, refTotal - otherMinsTotal));
  } else {
    const scale = refTotal / totalMin;
    targetPx = Math.max(1, Math.min(width, refTotal - otherMinsTotal * scale));
  }

  const targetRatio = Math.max(0.01, Math.min(0.95, targetPx / refTotal));
  const remainingRatio = Math.max(0.01, 1 - targetRatio);
  const otherBaseSum = otherCols.reduce((acc, c) => acc + (baseWidths[c] || 0), 0);

  for (const key of Object.keys(_idealColumnWidths)) {
    delete _idealColumnWidths[key];
  }
  _idealColumnWidths[col] = Number(targetRatio.toFixed(6));
  for (const c of otherCols) {
    const share = otherBaseSum > 0 ? (baseWidths[c] / otherBaseSum) : (1 / Math.max(1, otherCols.length));
    _idealColumnWidths[c] = Number((share * remainingRatio).toFixed(6));
  }

  _hasCustomColumnWidths = true;
  try { localStorage.setItem(QUEUE_COL_WIDTHS_KEY, JSON.stringify(_idealColumnWidths)); } catch {}
  _applyFittedColumnWidths();
}

function _applyFittedColumnWidths() {
  const container = document.getElementById('queueContainer');
  if (!container) return;
  const allThs = Array.from(document.querySelectorAll('#queueTable th[data-col]'));
  if (!allThs.length) return;

  _hasCustomColumnWidths = Object.keys(_idealColumnWidths).length > 0;
  if (!_hasCustomColumnWidths) {
    _lastFittedQueueWidth = 0;
    allThs.forEach(th => {
      if (th.style.width) th.style.width = '';
    });
    return;
  }

  const available = Math.floor(container.clientWidth);
  if (available <= 0) return;
  const ths = allThs.filter(th => window.getComputedStyle(th).display !== 'none');
  if (!ths.length) return;
  const hasLegacyPx = ths.some(th => {
    const saved = _idealColumnWidths[th.dataset.col];
    return typeof saved === 'number' && Number.isFinite(saved) && saved > 1;
  });
  const legacyRefPx = Math.max(available, 1280);
  const table = document.getElementById('queueTable');
  const fixedLayout = !hasLegacyPx && table && window.getComputedStyle(table).tableLayout === 'fixed';
  if (ths.length !== allThs.length) {
    for (const th of allThs) if (th.style.width && !ths.includes(th)) th.style.width = '';
  }
  _lastFittedQueueWidth = available;

  const rawEntries = ths.map(th => {
    const col = th.dataset.col;
    const saved = _idealColumnWidths[col];
    const fallbackRatio = _DEFAULT_QUEUE_COL_RATIOS[col] ?? (1 / ths.length);
    let weight;
    if (hasLegacyPx) {
      if (typeof saved === 'number' && Number.isFinite(saved) && saved > 1) weight = saved;
      else if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) weight = saved * legacyRefPx;
      else weight = fallbackRatio * legacyRefPx;
    } else if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) {
      weight = saved;
    } else {
      weight = fallbackRatio;
    }
    return { th, weight, minWidth: _getQueueColMinWidth(col) };
  });

  const minTotal = rawEntries.reduce((sum, entry) => sum + entry.minWidth, 0);
  let freeWeight = rawEntries.reduce((sum, entry) => sum + entry.weight, 0);
  if (!Number.isFinite(freeWeight) || freeWeight <= 0) return;

  let freeSpace = available;
  let shares = rawEntries.length;
  if (available <= minTotal) {
    for (const entry of rawEntries) entry.weight = entry.minWidth;
    freeWeight = minTotal;
  } else {
    const byMinimum = [...rawEntries].sort((a, b) => b.minWidth / b.weight - a.minWidth / a.weight);
    for (const entry of byMinimum) {
      if (freeSpace * entry.weight >= entry.minWidth * freeWeight || entry.weight >= freeWeight) break;
      entry.locked = true;
      freeSpace -= entry.minWidth;
      freeWeight -= entry.weight;
      if (fixedLayout) shares--;
    }
  }

  let allocated = 0;
  for (const entry of rawEntries) {
    let nextWidth;
    if (fixedLayout && entry.locked) {
      nextWidth = entry.minWidth + 'px';
    } else {
      const ratio = entry.locked ? entry.minWidth / available
        : entry.weight / freeWeight * (fixedLayout ? 1 : freeSpace / available);
      const units = --shares === 0 ? 1000000 - allocated : Math.round(ratio * 1000000);
      allocated += units;
      nextWidth = (units / 10000) + '%';
    }
    if (entry.th.style.width !== nextWidth) entry.th.style.width = nextWidth;
  }
}

if (typeof window.ResizeObserver !== 'function') {
  let columnRefitFrame = 0;
  window.addEventListener('resize', () => {
    if (columnRefitFrame) return;
    columnRefitFrame = requestAnimationFrame(() => {
      columnRefitFrame = 0;
      _applyFittedColumnWidths();
    });
  });
}

function setupColumnResizing() {
  const headers = document.querySelectorAll('#queueTable th[data-col]');
  headers.forEach(th => {
    const resizer = th.querySelector('.col-resizer');
    if (!resizer) return;

    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startWidths = {};
      headers.forEach(h => {
        const rectW = h.getBoundingClientRect().width;
        if (rectW > 0) startWidths[h.dataset.col] = rectW;
      });
      const startWidth = startWidths[th.dataset.col] || th.getBoundingClientRect().width;
      const minDragWidth = _getQueueColMinWidth(th.dataset.col);
      let draggedWidth = startWidth;
      resizer.classList.add('dragging');
      document.body.classList.add('col-resizing');

      let dragFrame = 0;
      const onMove = ev => {
        draggedWidth = Math.max(minDragWidth, startWidth + ev.clientX - startX);
        if (!dragFrame) dragFrame = requestAnimationFrame(() => {
          dragFrame = 0;
          th.style.width = draggedWidth + 'px';
        });
      };

      const onUp = () => {
        if (dragFrame) window.cancelAnimationFrame(dragFrame);
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onUp);
        resizer.classList.remove('dragging');
        document.body.classList.remove('col-resizing');
        saveDraggedColumnWidth(th.dataset.col, draggedWidth, startWidths);
      };

      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onUp);
    });
  });
}

// Single-pass escape instead of 4 chained .replace(/x/g, ...) calls.
const _HTML_ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const _HTML_ESC_RE = /[&<>"]/g;
const _ATTR_ESC_MAP = { '&': '&amp;', '"': '&quot;', "'": '&#39;' };
const _ATTR_ESC_RE = /[&"']/g;

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(_HTML_ESC_RE, (c) => _HTML_ESC_MAP[c]);
}

function escapeAttr(str) {
  if (!str) return '';
  return String(str).replace(_ATTR_ESC_RE, (c) => _ATTR_ESC_MAP[c]);
}

function showCopyToast(msg, durationMs, state = 'success') {
  const toast = document.getElementById('copyToast');
  toast.textContent = localizeUiText(msg);
  toast.dataset.state = state === 'error' || state === 'warning' ? state : 'success';
  toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove('show'), durationMs || 1500);
}

// --- Resize handle for recent-files panel ---
{
  const resizer = document.getElementById('recentFilesResizer');
  const panel = document.getElementById('recentFilesPanel');
  if (resizer && panel) {
    let startY = 0;
    let startH = 0;
    let resizeFrame = 0;

    const maxPanelHeight = () => {
      if (!document.getElementById('upload-view')?.classList.contains('active')) return null;
      const shell = panel.closest('.queue-shell');
      const queue = document.getElementById('queueContainer');
      const queueArea = document.getElementById('megaTwinSplit') || queue;
      if (!shell || !queue) return window.innerHeight * 0.7;
      const shellRect = shell.getBoundingClientRect();
      const queueRect = queueArea.getBoundingClientRect();
      if (shellRect.width <= 0 || shellRect.height <= 0 || queueRect.width <= 0) return null;
      let betweenHeight = 0;
      let afterQueue = false;
      for (const element of shell.children) {
        if (element === queueArea) {
          afterQueue = true;
          continue;
        }
        if (element === panel) break;
        if (afterQueue) betweenHeight += element.getBoundingClientRect().height;
      }
      const shellBottom = Math.min(shellRect.bottom, window.innerHeight);
      const availableHeight = Math.max(0, shellBottom - queueRect.top - betweenHeight);
      return Math.max(60, Math.min(window.innerHeight * 0.7, availableHeight - 120));
    };

    clampRecentPanelHeight = () => {
      const requestedHeight = Number.parseFloat(panel.style.flexBasis);
      if (!Number.isFinite(requestedHeight)) return;
      const maximumHeight = maxPanelHeight();
      if (!Number.isFinite(maximumHeight)) return;
      const nextHeight = Math.max(60, Math.min(requestedHeight, maximumHeight));
      if (Math.abs(nextHeight - requestedHeight) > 0.5) panel.style.flex = `0 0 ${nextHeight}px`;
    };

    const scheduleRecentPanelClamp = () => {
      window.cancelAnimationFrame(resizeFrame);
      resizeFrame = window.requestAnimationFrame(clampRecentPanelHeight);
    };

    window.addEventListener('resize', scheduleRecentPanelClamp);

    const shell = panel.closest('.queue-shell');
    if (shell && typeof window.ResizeObserver === 'function') {
      const shellLayoutObserver = new window.ResizeObserver(scheduleRecentPanelClamp);
      shellLayoutObserver.observe(shell);
      for (const element of shell.children) {
        if (element !== panel && element.id !== 'queueContainer') shellLayoutObserver.observe(element);
      }
    }

    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      startY = e.clientY;
      startH = panel.getBoundingClientRect().height;
      resizer.classList.add('dragging');
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';

      const onMove = (e2) => {
        const delta = startY - e2.clientY;
        const maximumHeight = maxPanelHeight();
        if (!Number.isFinite(maximumHeight)) return;
        const newH = Math.max(60, Math.min(maximumHeight, startH + delta));
        panel.style.flex = `0 0 ${newH}px`;
      };

      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onUp);
        resizer.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      };

      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onUp);
    });
  }
}

// --- Recent panel tabs ---
document.querySelectorAll('.recent-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.recent-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.recent-tab-body').forEach(b => b.classList.remove('active'));
    tab.classList.add('active');
    const panel = document.getElementById(tab.dataset.panel);
    if (panel) panel.classList.add('active');
    if (tab.dataset.panel === 'statsTab') updateStatsPanel();
    const hint = document.getElementById('recentFilesHint');
    if (hint) hint.textContent = tab.dataset.panel === 'statsTab' ? 'Upload-Statistiken' : 'Zuletzt erzeugte Upload-Links';
  });
});

// --- Stats panel update ---
let statsStartTime = 0;
let statsRunTimer = null;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${_formatUiInteger(Math.round(bytes))} B`;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${_formatUiDecimal(bytes / Math.pow(1024, i), 2)} ${units[i]}`;
}

function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function updateStatsPanel() {
  const statsTab = document.getElementById('statsTab');
  if (!statsTab || !statsTab.classList.contains('active')) return;
  const stats = _computeQueueStats();
  const remaining = stats.remaining;

  const el = (id) => document.getElementById(id);
  if (el('statQueueTotal')) el('statQueueTotal').textContent = _formatUiInteger(stats.total);
  if (el('statQueueDone')) el('statQueueDone').textContent = _formatUiInteger(stats.done);
  if (el('statQueueRemaining')) el('statQueueRemaining').textContent = _formatUiInteger(remaining);
  if (el('statQueueInProgress')) el('statQueueInProgress').textContent = _formatUiInteger(stats.inProgress);
  if (el('statQueueError')) el('statQueueError').textContent = _formatUiInteger(stats.errors);
  if (el('statSizeTotal')) el('statSizeTotal').textContent = formatBytes(stats.totalSize);
  if (el('statSizeRemaining')) el('statSizeRemaining').textContent = formatBytes(stats.remainingSize);

  const speed = lastUploadStats.globalSpeedKbs || 0;
  if (el('statSpeed')) el('statSpeed').textContent = speed > 0 ? formatSpeed(speed) : '0 B/s';
  if (el('statEta')) {
    if (speed > 0 && stats.remainingSize > 0) {
      el('statEta').textContent = formatDuration(Math.round(stats.remainingSize / (speed * 1000)));
    } else {
      el('statEta').textContent = '--:--';
    }
  }
  if (el('statRunTime')) {
    const runSeconds = statsStartTime > 0
      ? Math.round((Date.now() - statsStartTime) / 1000)
      : Math.max(0, Math.round(Number(lastUploadStats.elapsed) || 0));
    el('statRunTime').textContent = formatDuration(runSeconds);
  }
  if (el('statSessionBytes')) el('statSessionBytes').textContent = formatBytes(lastUploadStats.totalBytes || 0);
}

const MEGA_TARGET_HOSTER_ORDER = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com', 'clouddrop.cc'];
let _megaModalResolvedFiles = [];
let _megaModalSelectedIndices = new Set();
let _megaModalSelectedHosters = new Set();
let _megaModalBound = false;
let _megaModalResolving = false;
let _megaModalSession = 0;

function initMegaImportModal() {
  if (_megaModalBound) return;
  const modal = document.getElementById('megaImportModal');
  if (!modal) return;
  _megaModalBound = true;

  const closeBtn = document.getElementById('closeMegaImportModalBtn');
  const cancelBtn = document.getElementById('cancelMegaImportModalBtn');
  const loadTxtBtn = document.getElementById('megaLoadTxtBtn');
  const resolveBtn = document.getElementById('megaResolveLinksBtn');
  const confirmBtn = document.getElementById('confirmMegaImportBtn');
  const selectAllBtn = document.getElementById('megaSelectAllBtn');
  const selectVideosBtn = document.getElementById('megaSelectVideosBtn');
  const selectNoneBtn = document.getElementById('megaSelectNoneBtn');
  const checkAllHeader = document.getElementById('megaCheckAllHeader');
  const dropZone = document.getElementById('megaDropZone');
  const textarea = document.getElementById('megaLinksTextarea');

  closeBtn?.addEventListener('click', closeMegaImportModal);
  cancelBtn?.addEventListener('click', closeMegaImportModal);
  modal.addEventListener('mousedown', (e) => {
    if (e.target === modal) closeMegaImportModal();
  });

  loadTxtBtn?.addEventListener('click', async () => {
    if (!window.api || typeof window.api.megaSelectLinkFile !== 'function') return;
    try {
      const res = await window.api.megaSelectLinkFile();
      if (!res || res.canceled || !res.content) return;
      if (textarea) {
        const existing = textarea.value.trim();
        textarea.value = existing ? `${existing}\n${res.content}` : res.content;
      }
      setMegaResolveStatus(`Datei geladen: ${res.fileName || 'links.txt'}`, false);
    } catch (err) {
      setMegaResolveStatus(err?.message || 'Datei konnte nicht gelesen werden', true);
    }
  });

  if (dropZone && textarea) {
    const allowDrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('drag-over');
    };
    dropZone.addEventListener('dragenter', allowDrop);
    dropZone.addEventListener('dragover', allowDrop);
    dropZone.addEventListener('dragleave', (e) => {
      if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove('drag-over');
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('drag-over');
      const droppedFiles = Array.from(e.dataTransfer?.files || []).filter(f => /\.(txt|list)$/i.test(f.name || ''));
      if (droppedFiles.length > 0) {
        const parts = [];
        for (const file of droppedFiles) {
          try { parts.push(await file.text()); } catch {}
        }
        const merged = parts.join('\n').trim();
        if (merged) {
          const existing = textarea.value.trim();
          textarea.value = existing ? `${existing}\n${merged}` : merged;
          setMegaResolveStatus(`${droppedFiles.length} Textdatei(en) geladen`, false);
        }
        return;
      }
      const droppedText = e.dataTransfer?.getData('text/plain');
      if (droppedText && droppedText.trim()) {
        const existing = textarea.value.trim();
        textarea.value = existing ? `${existing}\n${droppedText.trim()}` : droppedText.trim();
      }
    });
  }

  resolveBtn?.addEventListener('click', resolveMegaLinksFromModal);
  confirmBtn?.addEventListener('click', confirmMegaImport);

  selectAllBtn?.addEventListener('click', () => {
    _megaModalSelectedIndices = new Set(_megaModalResolvedFiles.map((_, idx) => idx));
    renderMegaPreviewTable();
  });
  selectVideosBtn?.addEventListener('click', () => {
    _megaModalSelectedIndices = new Set();
    _megaModalResolvedFiles.forEach((file, idx) => {
      if (file.isVideo && !file.isSample && !file.isDuplicate) _megaModalSelectedIndices.add(idx);
    });
    renderMegaPreviewTable();
  });
  selectNoneBtn?.addEventListener('click', () => {
    _megaModalSelectedIndices.clear();
    renderMegaPreviewTable();
  });
  checkAllHeader?.addEventListener('change', () => {
    if (checkAllHeader.checked) {
      _megaModalSelectedIndices = new Set(_megaModalResolvedFiles.map((_, idx) => idx));
    } else {
      _megaModalSelectedIndices.clear();
    }
    renderMegaPreviewTable();
  });
}

function setMegaResolveStatus(text, isError) {
  const statusEl = document.getElementById('megaResolveStatus');
  if (!statusEl) return;
  statusEl.textContent = text || '';
  statusEl.classList.toggle('is-error', Boolean(isError));
}

function openMegaImportModal() {
  const modal = document.getElementById('megaImportModal');
  if (!modal) return;
  _megaModalSession++;
  _megaModalResolving = false;
  const resolveBtn = document.getElementById('megaResolveLinksBtn');
  if (resolveBtn) resolveBtn.disabled = false;
  _megaModalResolvedFiles = [];
  _megaModalSelectedIndices = new Set();
  const activeHosters = getSelectedHosters();
  const configured = getAvailableHosters().map(h => h.name);
  const initialHosters = activeHosters.length > 0 ? activeHosters : configured;
  _megaModalSelectedHosters = new Set(initialHosters);

  const textarea = document.getElementById('megaLinksTextarea');
  if (textarea) textarea.value = '';
  const preview = document.getElementById('megaPreviewSection');
  if (preview) preview.hidden = true;
  const tbody = document.getElementById('megaPreviewBody');
  if (tbody) tbody.innerHTML = '';
  setMegaResolveStatus('', false);
  renderMegaHosterChecklist();
  updateMegaImportConfirmState();

  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  _pushModalFocus(modal, { initialFocus: textarea, fallbackFocusId: 'addMegaLinksBtn', syncFocus: true });
}

function closeMegaImportModal() {
  _megaModalSession++;
  _megaModalResolving = false;
  const resolveBtn = document.getElementById('megaResolveLinksBtn');
  if (resolveBtn) resolveBtn.disabled = false;
  if (typeof window.api?.cancelMegaResolveLinks === 'function') {
    Promise.resolve(window.api.cancelMegaResolveLinks()).catch(() => {});
  }
  const modal = document.getElementById('megaImportModal');
  if (!modal) return;
  modal.style.display = 'none';
  modal.setAttribute('aria-hidden', 'true');
  _popModalFocus(modal);
}

function renderMegaHosterChecklist() {
  const container = document.getElementById('megaHosterChecklist');
  if (!container) return;
  const configuredSet = new Set(getAvailableHosters().map(h => h.name));
  const hostersToRender = MEGA_TARGET_HOSTER_ORDER.filter(h => h !== 'clouddrop.cc' || configuredSet.has(h));
  container.innerHTML = hostersToRender.map(hoster => {
    const checked = _megaModalSelectedHosters.has(hoster) ? 'checked' : '';
    const disabled = !configuredSet.has(hoster) ? 'disabled' : '';
    const suffix = !configuredSet.has(hoster) ? ' (kein Account)' : '';
    return `<label class="mega-hoster-option"><input type="checkbox" data-mega-hoster="${escapeAttr(hoster)}" ${checked} ${disabled}><span>${escapeHtml(getHosterLabel(hoster))}${escapeHtml(suffix)}</span></label>`;
  }).join('');

  container.querySelectorAll('input[data-mega-hoster]').forEach(input => {
    input.addEventListener('change', () => {
      const hoster = input.dataset.megaHoster;
      if (input.checked) _megaModalSelectedHosters.add(hoster);
      else _megaModalSelectedHosters.delete(hoster);
      updateMegaImportConfirmState();
    });
  });
}

function formatMegaPreviewStatus(file) {
  if (file.isDuplicate) {
    const list = Array.isArray(file.duplicateHosters) && file.duplicateHosters.length > 0
      ? ` (${file.duplicateHosters.map(h => getHosterLabel(h)).join(', ')})`
      : '';
    return { text: `Bereits hochgeladen${list}`, cls: 'mega-status-duplicate' };
  }
  if (file.isSample) return { text: 'Sample', cls: 'mega-status-muted' };
  if (!file.isVideo) return { text: 'Kein Video', cls: 'mega-status-muted' };
  return { text: 'Video', cls: '' };
}

function syncMegaHeaderCheckbox() {
  const checkAllHeader = document.getElementById('megaCheckAllHeader');
  if (!checkAllHeader) return;
  const total = _megaModalResolvedFiles.length;
  const selected = _megaModalSelectedIndices.size;
  checkAllHeader.checked = total > 0 && selected === total;
  checkAllHeader.indeterminate = selected > 0 && selected < total;
}

function renderMegaPreviewTable() {
  const tbody = document.getElementById('megaPreviewBody');
  if (!tbody) return;

  tbody.innerHTML = _megaModalResolvedFiles.map((file, idx) => {
    const checked = _megaModalSelectedIndices.has(idx);
    const st = formatMegaPreviewStatus(file);
    const dimmed = !file.isVideo || file.isSample || file.isDuplicate;
    return `<tr class="${dimmed ? 'is-dimmed' : ''}" data-mega-idx="${idx}">
      <td class="mega-col-check"><input type="checkbox" data-mega-file-idx="${idx}" ${checked ? 'checked' : ''} aria-label="${escapeAttr(file.fileName)}"></td>
      <td class="mega-col-name" title="${escapeAttr(file.fileName)}">${escapeHtml(file.fileName)}</td>
      <td class="mega-col-folder" title="${escapeAttr(file.folderPath || '')}">${escapeHtml(file.folderPath || '-')}</td>
      <td class="mega-col-size">${escapeHtml(formatBytes(file.fileSize || 0))}</td>
      <td class="mega-col-status ${st.cls}" title="${escapeAttr(st.text)}">${escapeHtml(st.text)}</td>
    </tr>`;
  }).join('');

  tbody.querySelectorAll('input[data-mega-file-idx]').forEach(input => {
    input.addEventListener('change', () => {
      const idx = Number(input.dataset.megaFileIdx);
      if (input.checked) _megaModalSelectedIndices.add(idx);
      else _megaModalSelectedIndices.delete(idx);
      syncMegaHeaderCheckbox();
      updateMegaImportConfirmState();
    });
  });

  syncMegaHeaderCheckbox();
  updateMegaImportConfirmState();
}

function updateMegaImportConfirmState() {
  const confirmBtn = document.getElementById('confirmMegaImportBtn');
  const summaryEl = document.getElementById('megaSelectionSummary');
  const configuredSet = new Set(getAvailableHosters().map(h => h.name));
  const selectedHosters = [..._megaModalSelectedHosters].filter(h => configuredSet.has(h));
  const selectedFilesCount = _megaModalSelectedIndices.size;
  let totalBytes = 0;
  for (const idx of _megaModalSelectedIndices) {
    totalBytes += Number(_megaModalResolvedFiles[idx]?.fileSize) || 0;
  }
  const jobCount = selectedFilesCount * selectedHosters.length;
  const locale = getUiLocale();
  if (summaryEl) {
    const totalFiles = _megaModalResolvedFiles.length;
    summaryEl.textContent = `${selectedFilesCount.toLocaleString(locale)} von ${totalFiles.toLocaleString(locale)} Dateien ausgewählt · ${formatBytes(totalBytes)} · ${jobCount.toLocaleString(locale)} Jobs`;
  }
  if (confirmBtn) {
    confirmBtn.disabled = _megaModalResolving || selectedFilesCount === 0 || selectedHosters.length === 0;
  }
}

async function resolveMegaLinksFromModal() {
  if (_megaModalResolving) return;
  const modal = document.getElementById('megaImportModal');
  const textarea = document.getElementById('megaLinksTextarea');
  const resolveBtn = document.getElementById('megaResolveLinksBtn');
  const preview = document.getElementById('megaPreviewSection');
  const rawText = textarea ? textarea.value.trim() : '';
  if (!rawText) {
    setMegaResolveStatus('Bitte mindestens einen Mega-Link einfügen.', true);
    return;
  }
  const session = _megaModalSession;
  _megaModalResolving = true;
  if (resolveBtn) resolveBtn.disabled = true;
  setMegaResolveStatus('Mega-Metadaten werden geprüft…', false);
  updateMegaImportConfirmState();
  try {
    const res = await window.api.megaResolveLinks({ rawText });
    if (session !== _megaModalSession || !modal || modal.style.display === 'none') return;
    const files = Array.isArray(res?.files) ? res.files : [];
    const errors = Array.isArray(res?.errors) ? res.errors : [];
    const linkCount = Number(res?.linkCount) || 0;
    _megaModalResolvedFiles = files;
    _megaModalSelectedIndices = new Set();
    files.forEach((file, idx) => {
      if (file.isVideo && !file.isSample && !file.isDuplicate) _megaModalSelectedIndices.add(idx);
    });
    const locale = getUiLocale();
    if (files.length === 0) {
      if (preview) preview.hidden = true;
      if (errors.length > 0) {
        const firstErr = errors[0]?.error || errors[0]?.message || '';
        const errSummary = errors.length === 1 && firstErr
          ? firstErr
          : `${errors.length.toLocaleString(locale)} Mega-Links konnten nicht geprüft werden${firstErr ? `: ${firstErr}` : '.'}`;
        setMegaResolveStatus(errSummary, true);
      } else if (linkCount > 0) {
        setMegaResolveStatus('Der ausgewählte Mega-Ordner enthält keine Dateien.', false);
      } else {
        setMegaResolveStatus('Keine gültigen Mega-Links erkannt.', true);
      }
    } else {
      if (preview) preview.hidden = false;
      const dupCount = files.filter(f => f.isDuplicate).length;
      const videoCount = files.filter(f => f.isVideo && !f.isSample).length;
      const baseStatus = `${files.length.toLocaleString(locale)} Dateien erkannt · ${videoCount.toLocaleString(locale)} Videos · ${dupCount.toLocaleString(locale)} Duplikate`;
      const statusText = errors.length > 0
        ? `${baseStatus} · ${errors.length.toLocaleString(locale)} Fehler`
        : baseStatus;
      setMegaResolveStatus(statusText, errors.length > 0);
      renderMegaHosterChecklist();
      renderMegaPreviewTable();
    }
  } catch (err) {
    if (session !== _megaModalSession || !modal || modal.style.display === 'none') return;
    setMegaResolveStatus(err?.message || 'Mega-Links konnten nicht geprüft werden.', true);
  } finally {
    if (session === _megaModalSession) {
      _megaModalResolving = false;
      if (resolveBtn) resolveBtn.disabled = false;
      updateMegaImportConfirmState();
    }
  }
}

function confirmMegaImport() {
  const configuredSet = new Set(getAvailableHosters().map(h => h.name));
  const targetHosters = [..._megaModalSelectedHosters].filter(h => configuredSet.has(h));
  if (_megaModalSelectedIndices.size === 0 || targetHosters.length === 0) return;

  const existingKeys = new Set();
  const replaceableByPairKey = new Map();
  for (const j of queueJobs) {
    const pairKey = `${j.file}|${j.hoster}`;
    if (j.status === 'error' || j.status === 'aborted') {
      let list = replaceableByPairKey.get(pairKey);
      if (!list) { list = []; replaceableByPairKey.set(pairKey, list); }
      list.push(j);
    } else {
      existingKeys.add(pairKey);
    }
  }
  const removedJobIds = new Set();
  let added = 0;

  for (const idx of _megaModalSelectedIndices) {
    const file = _megaModalResolvedFiles[idx];
    if (!file || !file.canonicalFileKey || !file.megaMeta) continue;
    for (const hoster of targetHosters) {
      const pairKey = `${file.canonicalFileKey}|${hoster}`;
      if (existingKeys.has(pairKey)) continue;
      const oldJobs = replaceableByPairKey.get(pairKey);
      if (oldJobs) {
        for (const oldJob of oldJobs) {
          removedJobIds.add(oldJob.id);
          selectedJobIds.delete(oldJob.id);
          _deletedJobIds.add(oldJob.id);
          if (oldJob.uploadId) _deletedJobIds.add(oldJob.uploadId);
        }
        replaceableByPairKey.delete(pairKey);
      }
      _completedUploadKeys.delete(pairKey);
      _suppressedPreviewKeys.delete(pairKey);
      const job = {
        id: `mega-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file: file.canonicalFileKey,
        fileName: file.fileName,
        hoster,
        sourceType: 'mega',
        megaMeta: file.megaMeta,
        remoteResume: null,
        status: 'preview',
        bytesUploaded: 0,
        bytesTotal: Number(file.fileSize) || 0,
        sourceSize: Number(file.fileSize) || 0,
        speedKbs: 0,
        elapsed: 0,
        remaining: 0,
        error: null,
        result: null,
        attempt: 0,
        maxAttempts: 0,
        link: ''
      };
      queueJobs.push(job);
      existingKeys.add(pairKey);
      added += 1;
    }
  }

  if (removedJobIds.size > 0) {
    queueJobs = queueJobs.filter(j => !removedJobIds.has(j.id));
  }

  closeMegaImportModal();
  if (added > 0) {
    rebuildJobIndex();
    _queueStatsCache = null;
    updateUploadView({ rebuildPreview: false });
    updateStatusBar();
    updateStatsPanel();
    persistQueueStateSoon(true);
    showCopyToast(`${_formatUiInteger(added)} Mega-Upload-Job${added === 1 ? '' : 's'} zur Warteschlange hinzugefügt`);
  } else {
    showCopyToast('Alle ausgewählten Mega-Jobs sind bereits in der Warteschlange.');
  }
}

const CLOUDDROP_BRIDGE_ACTIVE_STATUSES = new Set(['queued', 'getting-server', 'uploading', 'retrying']);
let _megaBridgeJobSeq = 0;

function createMegaBridgeJobId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mega-${crypto.randomUUID()}`;
  }
  _megaBridgeJobSeq += 1;
  return `mega-${Date.now()}-${_megaBridgeJobSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

function handleCloudDropBridgeNotice(notice) {
  if (!notice || typeof notice !== 'object') return;
  const locale = getUiLocale();
  const sourceLabel = typeof notice.sourceLabel === 'string' ? notice.sourceLabel.trim() : '';
  const sourceSuffix = sourceLabel ? ` aus ${sourceLabel}` : '';
  const duplicateCount = Math.max(0, Number(notice.duplicateCount) || 0);
  const skippedCount = Math.max(0, Number(notice.skippedCount) || 0);
  const errorCount = Math.max(0, Number(notice.errorCount) || 0);
  const queuedCount = Math.max(0, Number(notice.queuedCount) || 0);
  const customMessage = typeof notice.message === 'string' ? notice.message.trim() : '';
  const rawError = typeof notice.error === 'string' ? notice.error.trim() : '';

  let message = '';
  if (customMessage) {
    message = customMessage.startsWith('CloudDrop-Bridge:')
      ? customMessage
      : `CloudDrop-Bridge: ${customMessage}`;
  } else if (duplicateCount > 0 && queuedCount === 0) {
    const fileWord = duplicateCount === 1 ? 'Datei' : 'Dateien';
    const dupLabel = duplicateCount === 1 ? 'Duplikat übersprungen' : 'Duplikate übersprungen';
    const otherSkipped = Math.max(0, skippedCount - duplicateCount);
    const extraParts = [];
    if (otherSkipped > 0) extraParts.push(`${otherSkipped.toLocaleString(locale)} weitere übersprungen`);
    if (errorCount > 0) extraParts.push(`${errorCount.toLocaleString(locale)} Fehler`);
    const extraSuffix = extraParts.length > 0 ? `, ${extraParts.join(', ')}` : '';
    message = `CloudDrop-Bridge: ${duplicateCount.toLocaleString(locale)} ${fileWord}${sourceSuffix} bereits vorhanden (${dupLabel}${extraSuffix})`;
  } else if (errorCount > 0 && queuedCount === 0) {
    const detail = rawError ? `: ${rawError}` : '';
    message = `CloudDrop-Bridge: Übernahme${sourceSuffix} fehlgeschlagen (${errorCount.toLocaleString(locale)} Fehler${detail})`;
  } else if (skippedCount > 0 && queuedCount === 0) {
    const fileWord = skippedCount === 1 ? 'Datei' : 'Dateien';
    message = `CloudDrop-Bridge: ${skippedCount.toLocaleString(locale)} ${fileWord}${sourceSuffix} übersprungen (keine gültigen Video-Dateien)`;
  } else if (rawError) {
    message = `CloudDrop-Bridge: ${rawError}`;
  } else {
    message = `CloudDrop-Bridge: Keine neuen Dateien${sourceSuffix} übernommen.`;
  }

  const tone = notice.tone === 'error' || (errorCount > 0 && duplicateCount === 0 && queuedCount === 0)
    ? 'error'
    : (notice.tone === 'success' ? 'success' : 'warning');
  showCopyToast(message, 5000, tone);
}

let _cloudDropBridgeEnqueueChain = Promise.resolve();

function handleCloudDropBridgeEnqueue(payload) {
  const run = () => _handleCloudDropBridgeEnqueueImpl(payload);
  _cloudDropBridgeEnqueueChain = _cloudDropBridgeEnqueueChain.then(run, run);
  return _cloudDropBridgeEnqueueChain;
}

async function _handleCloudDropBridgeEnqueueImpl(payload) {
  const requestId = payload && typeof payload.requestId === 'string' ? payload.requestId : '';
  const sendReply = (result) => {
    if (!requestId || !window.api || typeof window.api.replyCloudDropBridgeEnqueue !== 'function') return;
    try {
      window.api.replyCloudDropBridgeEnqueue(requestId, result);
    } catch {}
  };

  try {
    const locale = getUiLocale();
    const files = Array.isArray(payload?.files) ? payload.files : [];
    const allAvailableHosters = getAvailableHosters()
      .map(h => h && h.name)
      .filter(Boolean);
    const allAvailableSet = new Set(allAvailableHosters);
    const configuredNonCloudDrop = allAvailableHosters.filter(h => h !== 'clouddrop.cc');
    const configuredNonCloudDropSet = new Set(configuredNonCloudDrop);

    const explicitPayloadHosters = Array.isArray(payload?.hosters)
      ? payload.hosters.filter(h => typeof h === 'string' && h.trim())
      : [];
    const explicitCloudDropRequested = explicitPayloadHosters.includes('clouddrop.cc');
    const allowedHosterSet = explicitCloudDropRequested ? allAvailableSet : configuredNonCloudDropSet;

    let targetHosters = [];
    if (explicitPayloadHosters.length > 0) {
      targetHosters = [...new Set(explicitPayloadHosters.filter(h => allowedHosterSet.has(h)))];
    } else {
      const selected = getSelectedHosters().filter(h => configuredNonCloudDropSet.has(h));
      targetHosters = selected.length > 0 ? [...new Set(selected)] : configuredNonCloudDrop;
    }

    const hasAnyFileTargetHoster = files.some(file => {
      const perFile = Array.isArray(file?.bridgeHosters)
        ? file.bridgeHosters
        : (Array.isArray(payload?.perFileHosters?.[file?.canonicalFileKey])
          ? payload.perFileHosters[file.canonicalFileKey]
          : null);
      return Array.isArray(perFile) && perFile.some(h => typeof h === 'string' && allowedHosterSet.has(h));
    });

    if (targetHosters.length === 0 && !hasAnyFileTargetHoster) {
      showCopyToast('CloudDrop-Bridge: Keine konfigurierten Ziel-Hoster verfügbar.', 5000, 'error');
      sendReply({
        ok: false,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: files.length,
        started: false,
        error: 'Keine konfigurierten Ziel-Hoster verfügbar.',
        details: []
      });
      return;
    }

    const skipDuplicates = payload?.skipDuplicates === true;
    const autoStart = payload?.autoStart === true;
    const jobsByPairKey = new Map();
    for (const job of queueJobs) {
      const pairKey = `${job.file}|${job.hoster}`;
      let list = jobsByPairKey.get(pairKey);
      if (!list) {
        list = [];
        jobsByPairKey.set(pairKey, list);
      }
      list.push(job);
    }

    const addedJobs = [];
    const jobsToStart = [];
    const jobsToStartIds = new Set();
    const removedJobIds = new Set();
    const details = [];
    let queueModified = false;
    let queuedFilesCount = 0;
    let duplicateFilesCount = 0;
    let skippedFilesCount = 0;

    for (const file of files) {
      if (!file || !file.canonicalFileKey || !file.megaMeta) {
        skippedFilesCount += 1;
        details.push({
          filename: file?.fileName || '',
          outcome: 'skipped-invalid',
          hosters: []
        });
        continue;
      }

      const rawFileHosters = Array.isArray(file.bridgeHosters)
        ? file.bridgeHosters
        : (Array.isArray(payload?.perFileHosters?.[file.canonicalFileKey])
          ? payload.perFileHosters[file.canonicalFileKey]
          : null);
      const fileTargetHosters = rawFileHosters
        ? [...new Set(rawFileHosters.filter(h => typeof h === 'string' && allowedHosterSet.has(h)))]
        : targetHosters;

      if (fileTargetHosters.length === 0) {
        skippedFilesCount += 1;
        details.push({
          filename: file.fileName || '',
          outcome: 'skipped-no-hosters',
          hosters: []
        });
        continue;
      }

      const queuedHostersForFile = [];
      for (const hoster of fileTargetHosters) {
        const pairKey = `${file.canonicalFileKey}|${hoster}`;
        const existingList = jobsByPairKey.get(pairKey) || [];
        if (existingList.some(j => CLOUDDROP_BRIDGE_ACTIVE_STATUSES.has(j.status))) {
          continue;
        }
        const previewJob = existingList.find(j => j.status === 'preview');
        if (previewJob) {
          previewJob.megaMeta = file.megaMeta;
          if (Number(file.fileSize) > 0) {
            previewJob.bytesTotal = Number(file.fileSize);
            previewJob.sourceSize = Number(file.fileSize);
          }
          _touchJobRev(previewJob);
          if (autoStart && !jobsToStartIds.has(previewJob.id)) {
            jobsToStart.push(previewJob);
            jobsToStartIds.add(previewJob.id);
            queuedHostersForFile.push(hoster);
            queueModified = true;
          }
          continue;
        }
        if (skipDuplicates && existingList.some(j => j.status === 'done')) {
          continue;
        }
        for (const oldJob of existingList) {
          removedJobIds.add(oldJob.id);
          selectedJobIds.delete(oldJob.id);
          _deletedJobIds.add(oldJob.id);
          if (oldJob.uploadId) _deletedJobIds.add(oldJob.uploadId);
        }
        _completedUploadKeys.delete(pairKey);
        _suppressedPreviewKeys.delete(pairKey);
        const job = {
          id: createMegaBridgeJobId(),
          file: file.canonicalFileKey,
          fileName: file.fileName,
          hoster,
          sourceType: 'mega',
          megaMeta: file.megaMeta,
          remoteResume: null,
          status: 'preview',
          bytesUploaded: 0,
          bytesTotal: Number(file.fileSize) || 0,
          sourceSize: Number(file.fileSize) || 0,
          speedKbs: 0,
          elapsed: 0,
          remaining: 0,
          error: null,
          result: null,
          attempt: 0,
          maxAttempts: 0,
          link: ''
        };
        queueJobs.push(job);
        jobsByPairKey.set(pairKey, [job]);
        addedJobs.push(job);
        queueModified = true;
        if (autoStart) {
          jobsToStart.push(job);
          jobsToStartIds.add(job.id);
        }
        queuedHostersForFile.push(hoster);
      }

      if (queuedHostersForFile.length > 0) {
        queuedFilesCount += 1;
        details.push({
          filename: file.fileName || '',
          outcome: 'queued',
          hosters: queuedHostersForFile
        });
      } else {
        duplicateFilesCount += 1;
        skippedFilesCount += 1;
        details.push({
          filename: file.fileName || '',
          outcome: 'duplicate',
          hosters: []
        });
      }
    }

    if (removedJobIds.size > 0) {
      queueJobs = queueJobs.filter(j => !removedJobIds.has(j.id));
      queueModified = true;
    }

    if (queueModified || addedJobs.length > 0) {
      rebuildJobIndex();
      _queueStatsCache = null;
      updateUploadView({ rebuildPreview: false });
      updateStatusBar();
      updateStatsPanel();
      persistQueueStateSoon(true);
    }

    let started = false;
    let startError = null;
    if (autoStart && jobsToStart.length > 0) {
      try {
        for (let waitPass = 0; waitPass < 10; waitPass++) {
          const inFlight = _uploadStartPromise;
          if (!inFlight) break;
          try { await inFlight; } catch {}
        }
        const startRes = await startSelectedUpload(jobsToStart, { silentAlert: true, suppressToast: true });
        if (startRes && startRes.ok === true && startRes.started !== false && (startRes.added === undefined || startRes.added > 0)) {
          started = true;
        } else {
          startError = startRes?.error || 'Upload konnte nicht gestartet werden.';
        }
      } catch (err) {
        startError = err?.message || 'Upload konnte nicht gestartet werden.';
      }
    }

    const sourceSuffix = payload?.sourceLabel ? ` aus ${payload.sourceLabel}` : '';
    if (queuedFilesCount > 0) {
      const fileWord = queuedFilesCount === 1 ? 'Datei' : 'Dateien';
      if (startError) {
        showCopyToast(
          `CloudDrop-Bridge: ${queuedFilesCount.toLocaleString(locale)} ${fileWord}${sourceSuffix} in Queue, Auto-Start fehlgeschlagen: ${startError}`,
          5000,
          'warning'
        );
      } else {
        const statusSuffix = started ? ' (Upload gestartet)' : '';
        showCopyToast(
          `CloudDrop-Bridge: ${queuedFilesCount.toLocaleString(locale)} ${fileWord}${sourceSuffix} zur Queue hinzugefügt${statusSuffix}`,
          5000,
          'success'
        );
      }
    } else if (duplicateFilesCount > 0) {
      const dupWord = duplicateFilesCount === 1 ? 'Datei' : 'Dateien';
      showCopyToast(
        `CloudDrop-Bridge: ${duplicateFilesCount.toLocaleString(locale)} ${dupWord}${sourceSuffix} bereits in der Queue.`,
        5000,
        'warning'
      );
    } else if (skippedFilesCount > 0) {
      const skippedWord = skippedFilesCount === 1 ? 'Datei' : 'Dateien';
      showCopyToast(
        `CloudDrop-Bridge: ${skippedFilesCount.toLocaleString(locale)} ${skippedWord}${sourceSuffix} übersprungen.`,
        5000,
        'warning'
      );
    }

    sendReply({
      ok: true,
      queuedCount: queuedFilesCount,
      duplicateCount: duplicateFilesCount,
      skippedCount: skippedFilesCount,
      started,
      error: startError,
      details
    });
  } catch (err) {
    const message = err?.message || String(err || 'Unbekannter Fehler');
    showCopyToast(`CloudDrop-Bridge: Übernahme fehlgeschlagen (${message})`, 5000, 'error');
    sendReply({
      ok: false,
      queuedCount: 0,
      duplicateCount: 0,
      skippedCount: Array.isArray(payload?.files) ? payload.files.length : 0,
      started: false,
      error: message,
      details: []
    });
  }
}

window.api.onUpdateAvailable(showUpdateBanner);
window.api.onCloudLogStatus?.(renderCloudLogStatus);
window.api.onCloudDropBridgeStatus?.(renderCloudDropBridgeStatus);
window.api.onCloudDropBridgeHostersUpdated?.(applyCloudDropBridgeHostersUpdate);
window.api.onCloudDropBridgeEnqueue?.(handleCloudDropBridgeEnqueue);
window.api.onCloudDropBridgeNotice?.(handleCloudDropBridgeNotice);
window.api.onUpdateProgress(handleUpdateProgress);
window.api.onPrepareClose(prepareForWindowClose);
initializeStaticHeader();
setupDragDrop();
init().then(() => {
  window.api.reportStartupPhase?.('initialized');
  window.api.signalCloseHandshakeReady();
}).catch((err) => {
  window.api.reportStartupPhase?.('initialization-failed');
  try {
    if (window.api && window.api.debugLog) window.api.debugLog(`init failed: ${err && err.stack ? err.stack : err}`);
    const root = document.getElementById('app') || document.body;
    if (root) {
      const banner = document.createElement('div');
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#5a1e1e;color:#fff;padding:8px;z-index:99999;font-family:sans-serif;font-size:13px';
      banner.textContent = 'Initialisierung fehlgeschlagen: ' + (err && err.message ? err.message : err) + ' - bitte Diagnose-Paket exportieren oder Programm neu starten.';
      root.appendChild(banner);
    }
  } catch {}
});
