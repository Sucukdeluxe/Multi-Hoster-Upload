'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Stats = require('../lib/stats.js');
const AutomationControl = require('../lib/automation-control.js');
const ImportPreflight = require('../lib/import-preflight.js');

const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/app.js'), 'utf8');

function extractFunction(name, required = true) {
  const asyncPrefix = `\nasync function ${name}(`;
  const syncPrefix = `\nfunction ${name}(`;
  let start = appSrc.indexOf(asyncPrefix);
  if (start >= 0) start += 1;
  else {
    start = appSrc.indexOf(syncPrefix);
    if (start >= 0) start += 1;
  }
  if (start < 0) {
    if (appSrc.startsWith(`async function ${name}(`) || appSrc.startsWith(`function ${name}(`)) start = 0;
  }
  if (start < 0) {
    if (!required) return '';
    assert.fail(`Missing function ${name}`);
  }
  const parenStart = appSrc.indexOf('(', start);
  let parenDepth = 0;
  let bodyScanStart = parenStart;
  for (let i = parenStart; i < appSrc.length; i++) {
    const ch = appSrc[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        bodyScanStart = i + 1;
        break;
      }
    }
  }
  let depth = 0;
  let opened = false;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyScanStart; i < appSrc.length; i++) {
    const ch = appSrc[i];
    const next = appSrc[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === '/' && next === '/') {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') {
      depth++;
      opened = true;
    } else if (ch === '}') {
      depth--;
      if (opened && depth === 0) return appSrc.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${name}`);
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { id, fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pending: () => [...timers.values()],
    async flushNext() {
      const first = timers.values().next().value;
      if (!first) return false;
      timers.delete(first.id);
      await first.fn();
      return true;
    },
    async flushAll() {
      let ran = 0;
      while (timers.size > 0) {
        await this.flushNext();
        ran++;
      }
      return ran;
    }
  };
}

function createAutoRetrySandbox(opts = {}) {
  const timers = createFakeTimers();
  const startedPayloads = [];
  const toasts = [];
  const queueJobs = (opts.initialJobs || []).map(j => ({ ...j }));
  const jobIndexById = new Map(queueJobs.map(j => [j.id, j]));
  const jobIndexByUploadId = new Map();

  const code = [
    'const STARTABLE_QUEUE_STATUSES = new Set([\'preview\', \'queued\', \'error\', \'aborted\', \'skipped\']);',
    'const _autoRetryState = { round: 0, timer: null };',
    'const sourceCleanupFields = [\'sourceCleanupToken\', \'sourceCleanupRequiredHosters\', \'sourceCleanupCompletedHosters\', \'sourceCleanupFingerprint\'];',
    'const ALLOWED_UPLOAD_CONTROL_ERRORS = [\'Ein Upload wird bereits ausgeführt oder abgeschlossen\'];',
    extractFunction('getConfiguredAutoRetryRounds', false),
    extractFunction('getJobAutoRetryRoundsUsed', false),
    extractFunction('isJobAutoRetryExhausted', false),
    extractFunction('isAutoRetryableErrorCategory', false),
    extractFunction('_consumeJobAutoRetryRound', false),
    extractFunction('_resetJobAutoRetryBudget', false),
    extractFunction('isStartableQueueStatus'),
    extractFunction('isStartableQueueJob'),
    extractFunction('isMissingSourceError'),
    extractFunction('isAutomaticallyStartableQueueJob'),
    extractFunction('cloneSourceCleanupValue'),
    extractFunction('captureSourceCleanupStates'),
    extractFunction('restoreSourceCleanupStates'),
    extractFunction('prepareSourceCleanup'),
    extractFunction('serializeUploadJob'),
    extractFunction('captureUploadJobStates'),
    extractFunction('restoreUploadJobStates'),
    extractFunction('sanitizeUploadControlError'),
    extractFunction('analyzeAddJobsInput'),
    extractFunction('prepareAddSourceCleanup'),
    extractFunction('createAddJobsRequest'),
    extractFunction('submitAddJobsRequest'),
    extractFunction('resolveAddJobsOutcome'),
    extractFunction('applyAddJobsOutcome'),
    extractFunction('applyAddJobsFingerprints'),
    extractFunction('_isMegaJob'),
    extractFunction('_isMegaErrorMessage'),
    extractFunction('_shouldPreferRightOnRetry'),
    extractFunction('_clearJobMegaRuntimeFields'),
    extractFunction('_markInFlightRetryJobs'),
    extractFunction('_releaseInFlightRetryJobs'),
    extractFunction('_markSkippedJobs'),
    extractFunction('startUpload'),
    extractFunction('startSelectedUpload'),
    extractFunction('retrySelectedJobs'),
    extractFunction('_cancelAutoRetry'),
    extractFunction('_collectAutoRetryableJobs'),
    extractFunction('_scheduleAutoRetryIfNeeded'),
    'this._autoRetryState = _autoRetryState;'
  ].filter(Boolean).join('\n');

  const sandbox = {
    Number,
    String,
    Math,
    Map,
    Set,
    Array,
    Boolean,
    Object,
    Date,
    Promise,
    Error,
    structuredClone,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    queueJobs,
    selectedFiles: [],
    selectedJobIds: new Set(opts.selectedIds || []),
    selectionAnchorJobId: null,
    uploading: false,
    pendingUploadStartCount: 0,
    _uploadStartInFlight: false,
    _uploadStartPromise: null,
    _batchManuallyAborted: false,
    _rendererBatchGen: 0,
    _queueStructureRev: 0,
    _jobIndexById: jobIndexById,
    _jobIndexByUploadId: jobIndexByUploadId,
    _deletedJobIds: new Set(),
    _inFlightRetryJobIds: new Set(),
    _inFlightRetryCounts: new Map(),
    _completedUploadKeys: new Set(),
    _suppressedPreviewKeys: new Set(),
    config: {
      globalSettings: {
        autoRetryRounds: opts.autoRetryRounds ?? 5,
        autoRetryDelayMin: opts.autoRetryDelayMin ?? 3,
        deleteSourceAfterSuccessfulUpload: false
      }
    },
    window: {
      Stats: opts.stats || Stats,
      SourceCleanupPolicy: null,
      crypto: { randomUUID: () => 'uuid-1' },
      api: {
        startUpload: async (payload) => {
          startedPayloads.push(payload);
          if (typeof opts.onStartUpload === 'function') {
            return opts.onStartUpload(payload);
          }
          return { started: true, taskCount: payload.jobs.length };
        },
        addJobsToBatch: async (payload) => ({ added: payload.jobs.length })
      }
    },
    isAutomationPaused: async () => false,
    createAutomationStatusSnapshot: () => ({ paused: false }),
    cancelStartupQueueAutoStart: () => {},
    _syncRendererPerfLoop: () => {},
    _syncUploadSpeedSparklineTimer: () => {},
    updateQueueActionButtons: () => {},
    _hydrateMissingJobSizes: () => {},
    getSelectedHosters: () => ['doodstream.com'],
    buildQueuePreview: () => {},
    renderQueueTable: () => {},
    updateStatusBar: () => {},
    persistQueueStateSoon: () => {},
    showAppAlert: async () => {},
    showCopyToast: (msg) => { toasts.push(msg); },
    _formatUiInteger: (n) => String(n),
    _touchJobRev: (job) => { job._rev = (job._rev || 0) + 1; },
    _normalizeQueueSelectionToVisible: () => false,
    _getVisibleSelectedQueueJobs: () => sandbox.queueJobs.filter(j => sandbox.selectedJobIds.has(j.id))
  };

  vm.runInNewContext(code, sandbox);
  return { sandbox, timers, startedPayloads, toasts };
}

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFromString(str) {
    this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  _syncToString() {
    this._el._className = [...this._set].join(' ');
  }
  add(...cls) {
    for (const c of cls) if (c) this._set.add(c);
    this._syncToString();
  }
  remove(...cls) {
    for (const c of cls) this._set.delete(c);
    this._syncToString();
  }
  toggle(c, force) {
    const on = force === undefined ? !this._set.has(c) : Boolean(force);
    if (on) this._set.add(c);
    else this._set.delete(c);
    this._syncToString();
    return on;
  }
  contains(c) {
    return this._set.has(c);
  }
}

class FakeNode {
  constructor(tagName, metrics) {
    this.tagName = String(tagName || '').toUpperCase();
    this._metrics = metrics;
    this.children = [];
    this.parentNode = null;
    this._className = '';
    this.classList = new FakeClassList(this);
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this._textContent = '';
    this._title = '';
    this.tabIndex = -1;
    this.hidden = false;
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.clientWidth = 0;
    this.colSpan = 1;
    const datasetBacking = {};
    this.dataset = new Proxy(datasetBacking, {
      set: (target, prop, value) => {
        if (prop === 'megaKey' && target[prop] !== String(value)) {
          metrics.megaKeyWrites++;
        }
        target[prop] = String(value);
        return true;
      }
    });
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || '');
    this.classList._syncFromString(this._className);
  }
  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    this._metrics.textWrites++;
  }
  get title() {
    return this._title;
  }
  set title(val) {
    this._title = String(val ?? '');
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
  }
  setAttribute(name, val) {
    this.attributes.set(name, String(val));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'title') this._title = '';
  }
  _detach(child) {
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx >= 0) child.parentNode.children.splice(idx, 1);
      child.parentNode = null;
    }
  }
  appendChild(child) {
    if (child && child._isFragment) {
      const list = child.children.slice();
      child.children.length = 0;
      for (const item of list) this.appendChild(item);
      return child;
    }
    this._detach(child);
    this.children.push(child);
    child.parentNode = this;
    this._metrics.domOps++;
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  insertBefore(child, refNode) {
    if (!refNode) return this.appendChild(child);
    if (child && child._isFragment) {
      const list = child.children.slice();
      child.children.length = 0;
      for (const item of list) this.insertBefore(item, refNode);
      return child;
    }
    this._detach(child);
    const idx = this.children.indexOf(refNode);
    if (idx < 0) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    child.parentNode = this;
    this._metrics.domOps++;
    return child;
  }
  remove() {
    if (this.parentNode) {
      this._detach(this);
      this._metrics.domOps++;
    }
  }
  replaceChildren(...nodes) {
    for (const existing of this.children) existing.parentNode = null;
    this.children.length = 0;
    this._metrics.domOps++;
    for (const n of nodes) this.appendChild(n);
  }
  getElementsByClassName(cls) {
    const out = [];
    for (const child of this.children) {
      if (child.classList.contains(cls)) out.push(child);
    }
    return out;
  }
  closest(sel) {
    const cls = sel.startsWith('.') ? sel.slice(1) : '';
    let cur = this;
    while (cur) {
      if (cls && cur.classList.contains(cls)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchEvent(type, ev = {}) {
    const list = this.listeners.get(type) || [];
    for (const fn of list) fn(ev);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 400, height: 28 };
  }
}

function createMegaTwinDomSandbox() {
  const metrics = { trCreated: 0, megaKeyWrites: 0, textWrites: 0, domOps: 0 };
  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const el = new FakeNode(tag, metrics);
    el.id = id;
    elements.set(id, el);
    return el;
  };

  makeEl('megaTwinSplit', 'div');
  makeEl('megaTwinPane', 'section');
  makeEl('queueMainPane', 'section');
  makeEl('megaTwinDivider', 'div');
  makeEl('queueMainCaptionBar', 'div');
  const megaContainer = makeEl('megaTwinContainer', 'div');
  megaContainer.clientHeight = 420;
  megaContainer.scrollTop = 0;
  const megaBody = makeEl('megaTwinBody', 'tbody');
  makeEl('megaTwinCaptionTitle', 'span');
  makeEl('megaTwinCaptionMeta', 'span');
  makeEl('megaTwinCollapseBtn', 'button');
  makeEl('megaStageExpandBtn', 'button');
  makeEl('queueMainCaptionTitle', 'span');
  makeEl('queueMainCaptionMeta', 'span');
  makeEl('queueBody', 'tbody');

  const rafQueue = [];
  const doc = {
    body: new FakeNode('body', metrics),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => {
      if (String(tag).toLowerCase() === 'tr') metrics.trCreated++;
      return new FakeNode(tag, metrics);
    },
    createDocumentFragment: () => {
      const f = new FakeNode('#fragment', metrics);
      f._isFragment = true;
      return f;
    }
  };

  const megaConstSlice = [
    'const VIRTUAL_ROW_HEIGHT = 28;',
    'const VIRTUAL_SCROLL_THRESHOLD = 150;',
    'const VIRTUAL_OVERSCAN = 24;',
    'const VIRTUAL_REWINDOW_MARGIN = 6;',
    'const MEGA_SPLIT_DEFAULT_PCT = 40;',
    'const MEGA_SPLIT_MIN_PCT = 24;',
    'const MEGA_SPLIT_MAX_PCT = 55;',
    'const MEGA_SPLIT_PCT_KEY = \'mhu.megaSplitPct\';'
  ];
  const thresholdMatch = appSrc.match(/const MEGA_TWIN_VIRTUAL_THRESHOLD = [^;]+;/);
  const overscanMatch = appSrc.match(/const MEGA_TWIN_VIRTUAL_OVERSCAN = [^;]+;/);
  const marginMatch = appSrc.match(/const MEGA_TWIN_VIRTUAL_REWINDOW_MARGIN = [^;]+;/);
  if (thresholdMatch) megaConstSlice.push(thresholdMatch[0]);
  if (overscanMatch) megaConstSlice.push(overscanMatch[0]);
  if (marginMatch) megaConstSlice.push(marginMatch[0]);

  const code = [
    ...megaConstSlice,
    'let _megaVPoolTbody = null;',
    'let _megaVPoolTop = null;',
    'let _megaVPoolBot = null;',
    'let _megaVPoolRows = [];',
    'let _megaVPoolStart = -1;',
    'let _megaVPoolEnd = -1;',
    'let _megaVPoolTotal = -1;',

    'let _megaTwinSplitPct = 40;',
    'let _megaTwinCollapsed = false;',
    'let _megaTwinSplitActive = false;',
    "let _activeQueuePane = 'queueMainPane';",
    'let _megaTwinHasLeftFiles = false;',
    'let _megaTwinGroupsCache = [];',
    'let _megaTwinSelectionAnchorKey = null;',
    'let _megaTwinListenersBound = false;',
    'let _hoveredMegaTwinRow = null;',
    'let _pendingColumnFitRaf = 0;',
    'let _hasCustomColumnWidths = false;',
    'let _queueRenderEpoch = 1;',
    'const _megaTwinCaptionCache = { megaTitle: \'\', megaMeta: \'\', megaCollapseLabel: \'\', queueTitle: \'\', queueMeta: \'\' };',
    extractFunction('_applyMegaSplitWidth'),
    extractFunction('_saveMegaSplitPct'),
    extractFunction('_getMegaTwinVisualStatus'),
    extractFunction('_getMegaTwinStatusLabel'),
    extractFunction('_getMegaTwinStatusTooltip'),
    extractFunction('_formatMegaSizeRatio'),
    extractFunction('_getMegaTwinRowRefs'),
    extractFunction('_createMegaTwinRowElement'),
    extractFunction('_syncMegaTwinRowTooltip'),
    extractFunction('_updateMegaTwinRowInPlace'),
    extractFunction('_resetMegaTwinVirtualPool', false),
    extractFunction('_createMegaTwinVirtualSpacerRow', false),
    extractFunction('_virtualQueueWindow'),
    extractFunction('_renderMegaTwinVirtualRows', false),
    extractFunction('_onMegaTwinScroll', false),
    extractFunction('handleMegaTwinRowClick'),
    extractFunction('handleMegaTwinRowContextMenu'),
    extractFunction('_bindMegaTwinListeners'),
    extractFunction('_renderMegaTwinPane'),
    extractFunction('applyQueueSelectionClasses'),
    'this.getMegaTwinGroupsCache = () => _megaTwinGroupsCache;',
    'this.getMegaTwinSplitActive = () => _megaTwinSplitActive;'
  ].filter(Boolean).join('\n');

  const sandbox = {
    Number,
    String,
    Math,
    Map,
    Set,
    Array,
    Boolean,
    Object,
    Date,
    document: doc,
    window: {
      innerWidth: 1400,
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    localStorage: { setItem: () => {}, getItem: () => null },
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    selectedJobIds: new Set(),
    selectedRecentIds: new Set(),
    selectionAnchorJobId: null,
    contextMenuTargetJobId: null,
    uiLocalizer: { getLanguage: () => 'de' },
    localizeUiText: (v) => v,
    _formatUiInteger: (n) => String(n),
    _formatMegaSpeedLabel: (bps) => (bps > 0 ? `${Math.round(bps / 1_000_000)} MB/s` : ''),
    _formatMegaModeLabel: (m) => m,
    formatSize: (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`,
    getHosterLabel: (h) => h,
    _isJobActiveForStats: (j) => j.status === 'uploading',
    applyRecentSelectionClasses: () => {},
    updateQueueActionButtons: () => {},
    showContextMenu: () => {},
    renderQueueTable: () => {},
    _applyFittedColumnWidths: () => {}
  };

  vm.runInNewContext(code, sandbox);
  return {
    sandbox,
    metrics,
    megaContainer,
    megaBody,
    flushRaf: () => {
      while (rafQueue.length > 0) {
        const fn = rafQueue.shift();
        fn();
      }
    }
  };
}

function makeMegaGroups(count, startIndex = 0) {
  const groups = [];
  for (let i = startIndex; i < startIndex + count; i++) {
    const key = `mega://file/EP${String(i).padStart(4, '0')}`;
    const isDownloading = i === startIndex;
    const jobIds = [`j-${i}-voe`, `j-${i}-byse`];
    groups.push({
      key,
      fileName: `Series.S01E${String(i).padStart(4, '0')}.mkv`,
      jobs: jobIds.map(id => ({ id, status: isDownloading ? 'uploading' : 'queued' })),
      jobIds,
      hosters: ['voe.sx', 'byse.sx'],
      phase: isDownloading ? 'downloading' : 'queued',
      pct: isDownloading ? 42 : 0,
      bytesTotal: 1_000_000_000,
      downloadedBytes: isDownloading ? 420_000_000 : 0,
      speedBps: isDownloading ? 50_000_000 : 0,
      repJob: { id: jobIds[0], fileName: `Series.S01E${String(i).padStart(4, '0')}.mkv`, megaMode: 'hybrid' },
      rev: 1,
      order: i
    });
  }
  return groups;
}

function createAutomationReconcileSandbox(opts = {}) {
  const ipcCounts = {
    getHistory: 0,
    readOwnUploadLog: 0,
    getAutomationCompletions: 0,
    getAutomationDismissals: 0,
    inspectImportFiles: 0,
    saveGlobalSettings: 0,
    startUpload: 0
  };
  const savedSettingsSnapshots = [];
  const queueJobs = (opts.queueJobs || []).map(j => ({ ...j }));
  const selectedFiles = (opts.selectedFiles || []).map(f => ({ ...f }));
  let perfNow = 1000;

  const code = [
    'const automationEventBatchSize = 8;',
    'const automationEvidenceReuseMs = 5000;',
    'const automationEventQueue = new Map();',
    'const automationEventInFlight = new Set();',
    'let automationEventDrainPromise = null;',
    'let automationEvidenceSnapshotCache = null;',
    'let automationEvidenceSnapshotGeneration = 0;',
    'const sessionAutomationCompletions = new Map();',
    extractFunction('resolveFolderMonitorQueueAction'),
    extractFunction('freezeAutomationValue'),
    extractFunction('normalizeAutomationPath'),
    extractFunction('normalizeAutomationCandidate'),
    extractFunction('flattenAutomationHistoryRows'),
    extractFunction('automationSettings'),
    extractFunction('automationErrorDetail'),
    'let _rendererHistory = null;',
    extractFunction('readRendererHistory'),
    extractFunction('loadAutomationEvidenceSnapshot'),
    extractFunction('invalidateAutomationEvidenceSnapshot'),
    extractFunction('hasFiniteAutomationMetadata'),
    extractFunction('recordSessionAutomationCompletion'),
    extractFunction('mergeSessionAutomationCompletions'),
    extractFunction('dismissRemovedAutomationJobs'),
    extractFunction('undismissAutomationFiles'),
    extractFunction('loadReusableAutomationEvidenceSnapshot'),
    extractFunction('automationBlockingPaths'),
    extractFunction('_automationTelemetryEquals', false),
    extractFunction('evaluateAutomationCandidates'),
    extractFunction('createAutomationPreviewJob'),
    extractFunction('persistAutomationTelemetry'),
    extractFunction('applyAutomationEvaluation'),
    extractFunction('surfaceAutomationOutcome'),
    extractFunction('processFolderMonitorFiles'),
    extractFunction('drainFolderMonitorFiles'),
    extractFunction('handleFolderMonitorFiles'),
    'this.getQueueJobs = () => queueJobs;',
    'this.getConfig = () => config;'
  ].filter(Boolean).join('\n');

  const sandbox = {
    Number,
    String,
    Math,
    Map,
    Set,
    Array,
    Boolean,
    Object,
    Date,
    Promise,
    Error,
    performance: { now: () => perfNow },
    advanceClock: (ms) => { perfNow += ms; },
    queueJobs,
    selectedFiles,
    _pendingFiles: [],
    _completedUploadKeys: new Set(),
    _suppressedPreviewKeys: new Set(),
    _queueStatsCache: null,
    uploading: false,
    healthCheckRunning: false,
    hosterSettings: {},
    config: {
      globalSettings: {
        folderMonitor: {
          enabled: true,
          folderPath: 'C:\\_mkv',
          hosters: ['doodstream.com', 'voe.sx'],
          autoStart: opts.autoStart ?? false,
          queueLimitJobs: opts.queueLimitJobs ?? 15000,
          telemetry: opts.initialTelemetry || AutomationControl.rollDailyTelemetry({})
        }
      }
    },
    window: {
      AutomationControl,
      ImportPreflight,
      api: {
        debugLog: () => {},
        getHistory: async () => {
          ipcCounts.getHistory++;
          return opts.history || [];
        },
        readOwnUploadLog: async () => {
          ipcCounts.readOwnUploadLog++;
          return opts.uploadLog || [];
        },
        getAutomationCompletions: async () => {
          ipcCounts.getAutomationCompletions++;
          return opts.completions || [];
        },
        getAutomationDismissals: async () => {
          ipcCounts.getAutomationDismissals++;
          return opts.dismissals || [];
        },
        inspectImportFiles: async (matched, existingPaths) => {
          ipcCounts.inspectImportFiles++;
          if (typeof opts.onInspect === 'function') {
            return opts.onInspect(matched, existingPaths);
          }
          const existing = new Set((existingPaths || []).map(p => String(p).replace(/\\/g, '/').toLowerCase()));
          const accepted = [];
          const duplicates = [];
          for (const f of matched) {
            const key = String(f.path).replace(/\\/g, '/').toLowerCase();
            if (existing.has(key)) duplicates.push(f);
            else {
              accepted.push({
                path: f.path,
                name: f.name,
                size: f.size ?? 1024,
                mtimeMs: f.mtimeMs ?? 1700000000000,
                fileIdentity: f.fileIdentity || `id:${key}:${f.size ?? 1024}:${f.mtimeMs ?? 1700000000000}`
              });
            }
          }
          return { accepted, duplicates, unavailable: [] };
        },
        undismissAutomationFiles: async () => {},
        dismissAutomationFiles: async () => {}
      }
    },
    isAutomationPaused: async () => false,
    localizeUiText: (v) => v,
    _sanitizeFailureClipboardValue: (v) => String(v || ''),
    showCopyToast: () => {},
    saveGlobalSettingsTracked: async (nextSettings) => {
      ipcCounts.saveGlobalSettings++;
      savedSettingsSnapshots.push(structuredClone(nextSettings));
      return true;
    },
    rebuildJobIndex: () => {},
    renderHosterSummary: () => {},
    renderQueueTable: () => {},
    updateUploadView: () => {},
    updateStatusBar: () => {},
    updateStatsPanel: () => {},
    persistQueueStateSoon: () => {},
    startUpload: async () => {
      ipcCounts.startUpload++;
      return { ok: true };
    }
  };

  vm.runInNewContext(code, sandbox);
  return { sandbox, ipcCounts, savedSettingsSnapshots };
}

function createQueuePersistSandbox(opts = {}) {
  const timers = createFakeTimers();
  const savedSnapshots = [];
  let failNextSave = false;
  const queueJobs = (opts.initialJobs || []).map(j => ({ ...j }));
  const jobIndexById = new Map(queueJobs.map(j => [j.id, j]));
  const jobIndexByUploadId = new Map();
  let selectedUploadHosters = opts.selectedUploadHosters || ['voe.sx', 'byse.sx'];

  const throttleImpl = (function () {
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
        timers.clearTimeout(h);
        h = timers.setTimeout(go, wait);
      },
      flushSync() { timers.clearTimeout(h); h = null; burstStart = null; const g = fn; fn = null; if (g) g(); },
      cancel() { timers.clearTimeout(h); h = null; burstStart = null; fn = null; },
      isPending() { return h !== null; }
    };
  })();

  const code = [
    'let _lastPersistedQueueSignature = undefined;',
    'let _pendingSnapshotCommit = null;',
    extractFunction('commitQueueSnapshot'),
    extractFunction('getJobAutoRetryRoundsUsed', false),
    extractFunction('_serializePersistedQueueSignature', false),
    extractFunction('buildPersistedQueueState'),
    extractFunction('persistQueueStateNow'),
    extractFunction('persistQueueStateSoon'),
    extractFunction('clearPersistedQueueStateSoon'),
    extractFunction('_isMegaStatusDetail'),
    extractFunction('_clearJobMegaRuntimeFields'),
    extractFunction('_recordProgressAccount'),
    extractFunction('_handleProgressImpl'),
    'this.getQueueJobs = () => queueJobs;',
    'this.setQueueJobs = (next) => { queueJobs = next; };'
  ].filter(Boolean).join('\n');

  const sandbox = {
    Number,
    String,
    Math,
    Map,
    Set,
    Array,
    Boolean,
    Object,
    Date,
    Promise,
    Error,
    JSON,
    structuredClone,
    queueJobs,
    selectedFiles: (opts.selectedFiles || []).map(f => ({ ...f })),
    selectedJobIds: new Set(),
    _completedUploadKeys: new Set(),
    _suppressedPreviewKeys: new Set(),
    _deletedJobIds: new Set(),
    _jobIndexById: jobIndexById,
    _jobIndexByUploadId: jobIndexByUploadId,
    _sessionTrackedJobs: new Set(),
    _sessionDoneJobs: new Set(),
    _sessionTotalBytes: 0,
    _sessionUploadedBytes: 0,
    _doneRemovalCoalescer: null,
    accountStatuses: {},
    uploading: true,
    closePreparationState: 'open',
    config: { globalSettings: { removeFromQueueOnDone: false } },
    window: { SourceCleanupPolicy: null },
    queuePersistThrottle: throttleImpl,
    getSelectedHosters: () => selectedUploadHosters.slice(),
    setSelectedHosters: (next) => { selectedUploadHosters = next.slice(); },
    savePendingQueueTracked: async (pendingQueue) => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error('EBUSY');
      }
      savedSnapshots.push(structuredClone(pendingQueue));
      return true;
    },
    indexJob: (job) => { jobIndexById.set(job.id, job); },
    removeJobFromIndex: () => {},
    _touchJobRev: (job) => { job._rev = (job._rev || 0) + 1; },
    updateAccountCard: () => {},
    maybeAddSessionFile: () => {},
    recordSessionAutomationCompletion: () => {},
    scheduleThrottledUIUpdate: () => {},
    scheduleStatusChangeUpdate: () => {}
  };

  vm.runInNewContext(code, sandbox);
  return {
    sandbox,
    timers,
    savedSnapshots,
    setFailNextSave: (val) => { failNextSave = Boolean(val); }
  };
}

describe('Log-Audit Renderer Regression: Bug U2 (Auto-Retry Exhaustion & Non-Retryable Categories)', () => {
  it('caps automatic retries at autoRetryRounds=5 per job and never restarts exhausted error jobs on new folder-monitor files', async () => {
    const jobA = {
      id: 'job-s12e02-dood',
      file: 'C:\\_mkv\\Wer.stiehlt.mir.die.Show.S12E02.mkv',
      fileName: 'Wer.stiehlt.mir.die.Show.S12E02.mkv',
      hoster: 'doodstream.com',
      status: 'error',
      error: 'Upload zu doodstream.com wurde nicht bestätigt',
      bytesTotal: 5_745_000_000,
      bytesUploaded: 0
    };
    const { sandbox, timers, startedPayloads } = createAutoRetrySandbox({
      initialJobs: [jobA],
      autoRetryRounds: 5,
      autoRetryDelayMin: 3
    });

    for (let round = 1; round <= 8; round++) {
      sandbox.uploading = false;
      sandbox._scheduleAutoRetryIfNeeded();
      if (timers.pending().length === 0) break;
      await timers.flushNext();
      sandbox.uploading = false;
      const liveJobA = sandbox.queueJobs.find(j => j.id === jobA.id);
      liveJobA.status = 'error';
      liveJobA.error = 'Upload zu doodstream.com wurde nicht bestätigt';
    }

    const jobAAfterRounds = sandbox.queueJobs.find(j => j.id === jobA.id);
    const jobARetryStarts = startedPayloads.filter(p => p.jobs.some(j => j.id === jobA.id)).length;
    assert.equal(jobARetryStarts, 5);
    assert.equal(jobAAfterRounds.autoRetryRoundsUsed, 5);
    assert.equal(jobAAfterRounds.autoRetryExhausted, true);
    assert.equal(timers.pending().length, 0);
    assert.equal(sandbox.isAutomaticallyStartableQueueJob(jobAAfterRounds), false);

    for (let n = 1; n <= 5; n++) {
      const newJob = {
        id: `job-new-${n}`,
        file: `C:\\_mkv\\NewShow.E0${n}.mkv`,
        fileName: `NewShow.E0${n}.mkv`,
        hoster: 'doodstream.com',
        status: 'preview',
        error: null,
        bytesTotal: 1_200_000_000,
        bytesUploaded: 0
      };
      sandbox.queueJobs.push(newJob);
      sandbox._jobIndexById.set(newJob.id, newJob);
      sandbox.uploading = false;

      const startRes = await sandbox.startUpload({ _automationStart: true });
      assert.equal(startRes.ok, true);
      const lastPayload = startedPayloads.at(-1);
      assert.deepEqual(lastPayload.jobs.map(j => j.id), [newJob.id]);
      assert.equal(jobAAfterRounds.autoRetryExhausted, true);
      assert.equal(jobAAfterRounds.autoRetryRoundsUsed, 5);

      sandbox.uploading = false;
      if (n === 2) {
        newJob.status = 'error';
        newJob.error = 'ECONNRESET';
        sandbox._scheduleAutoRetryIfNeeded();
        assert.equal(timers.pending().length, 1);
        await timers.flushNext();
        const retryPayload = startedPayloads.at(-1);
        assert.deepEqual(retryPayload.jobs.map(j => j.id), [newJob.id]);
        newJob.status = 'done';
      } else {
        newJob.status = 'done';
      }
      sandbox.uploading = false;
    }

    const totalJobAStarts = startedPayloads.filter(p => p.jobs.some(j => j.id === jobA.id)).length;
    assert.equal(totalJobAStarts, 5);
  });

  it('excludes non-retryable categories (auth, storage-full, account-error, file-rejected) from automatic start', async () => {
    const { sandbox, startedPayloads } = createAutoRetrySandbox({
      autoRetryRounds: 5,
      initialJobs: [
        { id: 'err-auth', file: 'C:\\_mkv\\a.mkv', fileName: 'a.mkv', hoster: 'voe.sx', status: 'error', error: 'HTTP 401 Unauthorized' },
        { id: 'err-storage', file: 'C:\\_mkv\\b.mkv', fileName: 'b.mkv', hoster: 'byse.sx', status: 'error', error: 'Maximum storage space reached' },
        { id: 'err-rejected', file: 'C:\\_mkv\\c.mkv', fileName: 'c.mkv', hoster: 'doodstream.com', status: 'error', error: 'Not video file format' },
        { id: 'new-preview', file: 'C:\\_mkv\\d.mkv', fileName: 'd.mkv', hoster: 'voe.sx', status: 'preview', error: null }
      ]
    });

    assert.equal(sandbox.isAutomaticallyStartableQueueJob(sandbox.queueJobs[0]), false);
    assert.equal(sandbox.isAutomaticallyStartableQueueJob(sandbox.queueJobs[1]), false);
    assert.equal(sandbox.isAutomaticallyStartableQueueJob(sandbox.queueJobs[2]), false);
    assert.equal(sandbox.isAutomaticallyStartableQueueJob(sandbox.queueJobs[3]), true);

    const res = await sandbox.startUpload({ _automationStart: true });
    assert.equal(res.ok, true);
    assert.deepEqual(startedPayloads[0].jobs.map(j => j.id), ['new-preview']);

    const { sandbox: mockCatSandbox } = createAutoRetrySandbox({
      autoRetryRounds: 5,
      stats: {
        classifyErrorCategory: (err) => String(err),
        isRetryableCategory: (cat) => ['network', 'hoster-transient', 'unknown'].includes(cat)
      },
      initialJobs: [
        { id: 'cat-auth', file: 'C:\\_mkv\\x1.mkv', fileName: 'x1.mkv', hoster: 'voe.sx', status: 'error', error: 'auth' },
        { id: 'cat-storage', file: 'C:\\_mkv\\x2.mkv', fileName: 'x2.mkv', hoster: 'voe.sx', status: 'error', error: 'storage-full' },
        { id: 'cat-rejected', file: 'C:\\_mkv\\x3.mkv', fileName: 'x3.mkv', hoster: 'voe.sx', status: 'error', error: 'file-rejected' }
      ]
    });
    assert.equal(mockCatSandbox.isAutomaticallyStartableQueueJob(mockCatSandbox.queueJobs[0]), false);
    assert.equal(mockCatSandbox.isAutomaticallyStartableQueueJob(mockCatSandbox.queueJobs[1]), false);
    assert.equal(mockCatSandbox.isAutomaticallyStartableQueueJob(mockCatSandbox.queueJobs[2]), false);
  });

  it('resets per-job auto-retry counter on explicit manual start and manual retry clicks and restores on failed retry rollback', async () => {
    let failNextStart = false;
    const { sandbox, startedPayloads } = createAutoRetrySandbox({
      initialJobs: [
        {
          id: 'job-exhausted-1',
          file: 'C:\\_mkv\\Exhausted.mkv',
          fileName: 'Exhausted.mkv',
          hoster: 'doodstream.com',
          status: 'error',
          error: 'Upload zu doodstream.com wurde nicht bestätigt',
          autoRetryRoundsUsed: 5,
          autoRetryExhausted: true,
          bytesTotal: 1_000_000,
          bytesUploaded: 0
        }
      ],
      autoRetryRounds: 5,
      onStartUpload: (payload) => {
        if (failNextStart) {
          failNextStart = false;
          return { error: 'Ein Upload wird bereits ausgeführt oder abgeschlossen' };
        }
        return { started: true, taskCount: payload.jobs.length };
      }
    });
    const liveJob = sandbox.queueJobs[0];

    assert.equal(sandbox.isAutomaticallyStartableQueueJob(liveJob), false);

    failNextStart = true;
    const failedRetry = await sandbox.retrySelectedJobs([liveJob]);
    assert.equal(failedRetry.ok, false);
    assert.equal(liveJob.autoRetryRoundsUsed, 5);
    assert.equal(liveJob.autoRetryExhausted, true);

    const retryRes = await sandbox.retrySelectedJobs([liveJob]);
    assert.equal(retryRes.ok, true);
    assert.deepEqual(startedPayloads.at(-1).jobs.map(j => j.id), [liveJob.id]);
    assert.equal(liveJob.autoRetryRoundsUsed, undefined);
    assert.equal(liveJob.autoRetryExhausted, undefined);

    sandbox.uploading = false;
    liveJob.status = 'error';
    liveJob.error = 'ECONNRESET';
    liveJob.autoRetryRoundsUsed = 5;
    liveJob.autoRetryExhausted = true;

    const manualStartRes = await sandbox.startUpload();
    assert.equal(manualStartRes.ok, true);
    assert.deepEqual(startedPayloads.at(-1).jobs.map(j => j.id), [liveJob.id]);
    assert.equal(liveJob.autoRetryRoundsUsed, undefined);
    assert.equal(liveJob.autoRetryExhausted, undefined);

    const { sandbox: zeroRoundsSandbox } = createAutoRetrySandbox({
      autoRetryRounds: 0,
      initialJobs: [
        { id: 'err-zero', file: 'C:\\_mkv\\Zero.mkv', fileName: 'Zero.mkv', hoster: 'voe.sx', status: 'error', error: 'ECONNRESET' },
        { id: 'prev-zero', file: 'C:\\_mkv\\Fresh.mkv', fileName: 'Fresh.mkv', hoster: 'voe.sx', status: 'preview', error: null }
      ]
    });
    assert.equal(zeroRoundsSandbox.isAutomaticallyStartableQueueJob(zeroRoundsSandbox.queueJobs[0]), false);
    assert.equal(zeroRoundsSandbox.isAutomaticallyStartableQueueJob(zeroRoundsSandbox.queueJobs[1]), true);
  });
});

describe('Log-Audit Renderer Regression: Bug U3 (Virtualized #megaTwinBody)', () => {
  it('virtualizes 627 MEGA groups to viewport+overscan with spacers and avoids multi-hundred row rebuilds on handoffs', () => {
    const { sandbox, metrics, megaBody } = createMegaTwinDomSandbox();
    sandbox._bindMegaTwinListeners();

    const groups627 = makeMegaGroups(627, 0);
    sandbox._renderMegaTwinPane({
      visibleLeftGroups: groups627,
      visibleRightJobs: [],
      totalLeftFiles: 627,
      totalLeftSpeedBps: 50_000_000
    });

    const initialRows = megaBody.getElementsByClassName('queue-row');
    const initialSpacers = megaBody.getElementsByClassName('virtual-spacer');
    assert.ok(initialRows.length >= 15 && initialRows.length <= 60, `Expected 15..60 virtual rows, got ${initialRows.length}`);
    assert.equal(initialSpacers.length, 2);
    assert.equal(initialSpacers[0].firstElementChild.colSpan, 5);
    assert.equal(initialSpacers[1].firstElementChild.colSpan, 5);
    assert.equal(initialSpacers[0].style.height, '0px');
    assert.equal(initialSpacers[1].style.height, `${(627 - initialRows.length) * 28}px`);
    assert.equal(initialRows[0].dataset.megaKey, groups627[0].key);

    const survivorNodeBefore = initialRows[5];
    const survivorKeyBefore = survivorNodeBefore.dataset.megaKey;
    metrics.megaKeyWrites = 0;
    metrics.trCreated = 0;

    for (let handoff = 1; handoff <= 10; handoff++) {
      const remaining = groups627.slice(handoff);
      sandbox._renderMegaTwinPane({
        visibleLeftGroups: remaining,
        visibleRightJobs: [],
        totalLeftFiles: remaining.length,
        totalLeftSpeedBps: 50_000_000
      });
      const currentRows = megaBody.getElementsByClassName('queue-row');
      assert.ok(currentRows.length >= 15 && currentRows.length <= 60, `Handoff ${handoff}: got ${currentRows.length} rows`);
      assert.equal(currentRows[0].dataset.megaKey, remaining[0].key);
      if (handoff === 1) {
        assert.equal(currentRows[4], survivorNodeBefore);
        assert.equal(currentRows[4].dataset.megaKey, survivorKeyBefore);
      }
    }

    assert.ok(metrics.megaKeyWrites <= 25, `Expected <=25 key writes across 10 handoffs, got ${metrics.megaKeyWrites}`);
    assert.equal(metrics.trCreated, 0);
  });

  it('reserves the same caption slot when a MEGA wave finishes before the next starts', () => {
    const { sandbox } = createMegaTwinDomSandbox();
    const groups = makeMegaGroups(12, 0);
    const caption = sandbox.document.getElementById('megaTwinCaptionMeta');
    for (const [speed, text] of [[15_000_000, '· 15 MB/s'], [0, '· 0 B/s'], [40_000_000, '· 40 MB/s']]) {
      sandbox._renderMegaTwinPane({
        visibleLeftGroups: groups,
        visibleRightJobs: [],
        totalLeftFiles: groups.length,
        totalLeftSpeedBps: speed
      });
      assert.equal(caption.textContent, text);
    }
  });

  it('updates visible slice cleanly on scroll and preserves click/shift selection and collapse cleanup', () => {
    const { sandbox, megaContainer, megaBody, flushRaf } = createMegaTwinDomSandbox();
    sandbox._bindMegaTwinListeners();

    const groups600 = makeMegaGroups(600, 0);
    sandbox._renderMegaTwinPane({
      visibleLeftGroups: groups600,
      visibleRightJobs: [],
      totalLeftFiles: 600,
      totalLeftSpeedBps: 40_000_000
    });

    const firstRow = megaBody.getElementsByClassName('queue-row')[0];
    sandbox.handleMegaTwinRowClick({ ctrlKey: false, metaKey: false, shiftKey: false }, firstRow);
    assert.equal(sandbox.selectedJobIds.has(groups600[0].jobIds[0]), true);
    assert.equal(firstRow.classList.contains('selected'), true);

    megaContainer.scrollTop = 300 * 28;
    megaContainer.dispatchEvent('scroll', {});
    assert.ok(megaBody.getElementsByClassName('queue-row').some(row => row.dataset.megaKey === groups600[300].key));
    flushRaf();

    const midRows = megaBody.getElementsByClassName('queue-row');
    const midSpacers = megaBody.getElementsByClassName('virtual-spacer');
    assert.ok(midRows.length >= 15 && midRows.length <= 60);
    assert.equal(midSpacers.length, 2);
    const renderedKeys = midRows.map(r => r.dataset.megaKey);
    assert.equal(renderedKeys.includes(groups600[300].key), true);
    assert.equal(renderedKeys.includes(groups600[0].key), false);
    const topPx = parseInt(midSpacers[0].style.height, 10);
    const botPx = parseInt(midSpacers[1].style.height, 10);
    assert.equal(topPx + midRows.length * 28 + botPx, 600 * 28);

    const row300 = midRows.find(r => r.dataset.megaKey === groups600[300].key);
    sandbox.handleMegaTwinRowClick({ ctrlKey: false, metaKey: false, shiftKey: true }, row300);
    assert.equal(sandbox.selectedJobIds.has(groups600[150].jobIds[0]), true);
    assert.equal(sandbox.selectedJobIds.has(groups600[300].jobIds[0]), true);
    assert.equal(row300.classList.contains('selected'), true);

    sandbox._renderMegaTwinPane({
      visibleLeftGroups: groups600.slice(0, 12),
      visibleRightJobs: [],
      totalLeftFiles: 12,
      totalLeftSpeedBps: 10_000_000
    });
    assert.equal(megaBody.getElementsByClassName('virtual-spacer').length, 0);
    assert.equal(megaBody.getElementsByClassName('queue-row').length, 12);

    sandbox._renderMegaTwinPane({
      visibleLeftGroups: [],
      visibleRightJobs: [],
      totalLeftFiles: 0,
      totalLeftSpeedBps: 0
    });
    assert.equal(megaBody.childElementCount, 0);
  });
});

describe('Log-Audit Renderer Regression: Bug U4c (Folder-Monitor Reconcile Evidence & Telemetry No-Op)', () => {
  it('skips all 4 evidence IPCs and save-global-settings on reconcile ticks when all reported files are already blocked in queue', async () => {
    const filePath = 'C:\\_mkv\\Wer.stiehlt.mir.die.Show.S12E02.mkv';
    const identity = 'id:c:/_mkv/wer.stiehlt.mir.die.show.s12e02.mkv:5745000000:1734174000000';
    const initialTelemetry = AutomationControl.rollDailyTelemetry({
      dateKey: AutomationControl.rollDailyTelemetry({}).dateKey,
      detected: 10,
      queued: 10,
      skipped: 0,
      deferred: 0,
      lastDetectedName: 'Prev.mkv',
      lastDetectedAt: 1700000000000,
      lastError: '',
      lastErrorAt: null
    });

    const { sandbox, ipcCounts } = createAutomationReconcileSandbox({
      initialTelemetry,
      queueJobs: [
        {
          id: 'job-existing-1',
          file: filePath,
          fileName: 'Wer.stiehlt.mir.die.Show.S12E02.mkv',
          hoster: 'doodstream.com',
          status: 'error',
          sourceFileIdentity: identity,
          sourceSize: 5_745_000_000,
          sourceMtimeMs: 1_734_174_000_000
        }
      ]
    });

    for (let tick = 0; tick < 5; tick++) {
      sandbox.advanceClock(60_000);
      const res = await sandbox.handleFolderMonitorFiles([
        {
          path: filePath,
          name: 'Wer.stiehlt.mir.die.Show.S12E02.mkv',
          size: 5_745_000_000,
          mtimeMs: 1_734_174_000_000,
          filterMatched: true
        }
      ]);
      assert.equal(res.ok, true);
      assert.equal(res.admittedFiles.length, 0);
    }

    assert.equal(ipcCounts.getHistory, 0);
    assert.equal(ipcCounts.readOwnUploadLog, 0);
    assert.equal(ipcCounts.getAutomationCompletions, 0);
    assert.equal(ipcCounts.getAutomationDismissals, 0);
    assert.equal(ipcCounts.saveGlobalSettings, 0);
    assert.equal(sandbox.getConfig().globalSettings.folderMonitor.telemetry.detected, 10);
    assert.equal(sandbox.getConfig().globalSettings.folderMonitor.telemetry.skipped, 0);
  });

  it('still loads evidence and saves telemetry when a genuinely new file or replaced fileIdentity arrives', async () => {
    const oldPath = 'C:\\_mkv\\Existing.mkv';
    const newPath = 'C:\\_mkv\\BrandNew.mkv';
    const { sandbox, ipcCounts } = createAutomationReconcileSandbox({
      queueJobs: [
        {
          id: 'job-old',
          file: oldPath,
          fileName: 'Existing.mkv',
          hoster: 'voe.sx',
          status: 'error',
          sourceFileIdentity: 'id:old-version'
        }
      ]
    });

    const newRes = await sandbox.handleFolderMonitorFiles([
      {
        path: newPath,
        name: 'BrandNew.mkv',
        size: 800_000_000,
        mtimeMs: 1_734_175_000_000,
        filterMatched: true
      }
    ]);
    assert.equal(newRes.ok, true);
    assert.equal(newRes.admittedFiles.length, 1);
    assert.equal(ipcCounts.getHistory, 1);
    assert.equal(ipcCounts.readOwnUploadLog, 1);
    assert.equal(ipcCounts.getAutomationCompletions, 1);
    assert.equal(ipcCounts.getAutomationDismissals, 1);
    assert.equal(ipcCounts.saveGlobalSettings, 1);

    sandbox.advanceClock(60_000);
    const replacedRes = await sandbox.handleFolderMonitorFiles([
      {
        path: oldPath,
        name: 'Existing.mkv',
        size: 900_000_000,
        mtimeMs: 1_734_176_000_000,
        fileIdentity: 'id:new-version',
        filterMatched: true
      }
    ]);
    assert.equal(replacedRes.ok, true);
    assert.equal(replacedRes.admittedFiles.length, 1);
    assert.equal(ipcCounts.saveGlobalSettings, 2);
  });

  it('skips save-global-settings on admitted=0 non-deferred reconcile ticks even for filter-rejected files, but persists when deferred or clearing lastError', async () => {
    const { sandbox, ipcCounts } = createAutomationReconcileSandbox({
      queueLimitJobs: 1
    });

    const rejectedRes = await sandbox.handleFolderMonitorFiles([
      {
        path: 'C:\\_mkv\\notes.txt',
        name: 'notes.txt',
        size: 120,
        mtimeMs: 1_734_175_000_000,
        filterMatched: false
      }
    ]);
    assert.equal(rejectedRes.ok, true);
    assert.equal(rejectedRes.admittedFiles.length, 0);
    assert.equal(ipcCounts.getHistory, 0);
    assert.equal(ipcCounts.saveGlobalSettings, 0);

    const deferredRes = await sandbox.handleFolderMonitorFiles([
      {
        path: 'C:\\_mkv\\TooManyJobs.mkv',
        name: 'TooManyJobs.mkv',
        size: 500_000_000,
        mtimeMs: 1_734_176_000_000,
        filterMatched: true
      }
    ]);
    assert.equal(deferredRes.ok, true);
    assert.equal(deferredRes.admittedFiles.length, 0);
    assert.equal(deferredRes.deferredFiles.length, 1);
    assert.equal(ipcCounts.saveGlobalSettings, 1);

    const errTelemetry = AutomationControl.applyTelemetryDelta({}, { lastError: 'Ordner getrennt' });
    const { sandbox: errSandbox, ipcCounts: errIpc } = createAutomationReconcileSandbox({
      initialTelemetry: errTelemetry,
      queueJobs: [
        {
          id: 'q-err-clear',
          file: 'C:\\_mkv\\Keep.mkv',
          fileName: 'Keep.mkv',
          hoster: 'voe.sx',
          status: 'uploading',
          sourceFileIdentity: 'id:c:/_mkv/keep.mkv:100:200'
        }
      ]
    });
    await errSandbox.handleFolderMonitorFiles([
      { path: 'C:\\_mkv\\Keep.mkv', name: 'Keep.mkv', size: 100, mtimeMs: 200, filterMatched: true }
    ]);
    assert.equal(errIpc.saveGlobalSettings, 1);
    assert.equal(errSandbox.getConfig().globalSettings.folderMonitor.telemetry.lastError, '');

    errSandbox.advanceClock(60_000);
    await errSandbox.handleFolderMonitorFiles([
      { path: 'C:\\_mkv\\Keep.mkv', name: 'Keep.mkv', size: 100, mtimeMs: 200, filterMatched: true }
    ]);
    assert.equal(errIpc.saveGlobalSettings, 1);
  });
});

describe('Log-Audit Renderer Regression: Bug U6 (Redundant save-pending-queue Storm on Non-Terminal Transitions)', () => {
  it('suppresses save-pending-queue flushes during transient non-terminal status transitions across 100 jobs', async () => {
    const jobs = [];
    for (let i = 0; i < 100; i++) {
      jobs.push({
        id: `job-${i}`,
        file: `C:\\_mkv\\Ep${i}.mkv`,
        fileName: `Ep${i}.mkv`,
        hoster: i % 2 === 0 ? 'voe.sx' : 'byse.sx',
        status: 'preview',
        bytesTotal: 1_000_000_000,
        bytesUploaded: 0,
        maxAttempts: 0
      });
    }
    const { sandbox, timers, savedSnapshots } = createQueuePersistSandbox({ initialJobs: jobs });

    await sandbox.persistQueueStateNow();
    assert.equal(savedSnapshots.length, 1);

    const phases = ['queued', 'getting-server', 'uploading', 'retrying', 'getting-server', 'uploading'];
    for (const status of phases) {
      for (let i = 0; i < 100; i++) {
        sandbox._handleProgressImpl({
          jobId: `job-${i}`,
          uploadId: `u-${i}`,
          fileName: `Ep${i}.mkv`,
          hoster: i % 2 === 0 ? 'voe.sx' : 'byse.sx',
          status,
          bytesTotal: 1_000_000_000,
          bytesUploaded: status === 'uploading' ? 250_000_000 : 0,
          speedKbs: status === 'uploading' ? 45000 : 0,
          attempt: status === 'retrying' ? 2 : 1,
          maxAttempts: 4
        });
      }
      await timers.flushAll();
    }

    sandbox.persistQueueStateSoon();
    await timers.flushAll();

    assert.equal(savedSnapshots.length, 1);
  });

  it('reliably persists terminal transitions, new/deleted jobs, hoster/path/order changes, and retries after write error', async () => {
    const initialJobs = [
      {
        id: 'j1',
        file: 'C:\\_mkv\\A.mkv',
        fileName: 'A.mkv',
        hoster: 'voe.sx',
        status: 'uploading',
        bytesTotal: 500_000_000,
        bytesUploaded: 100_000_000
      },
      {
        id: 'j2',
        file: 'C:\\_mkv\\B.mkv',
        fileName: 'B.mkv',
        hoster: 'byse.sx',
        status: 'uploading',
        bytesTotal: 600_000_000,
        bytesUploaded: 200_000_000
      },
      {
        id: 'j3',
        file: 'mega://file/M3',
        fileName: 'M3.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'uploading',
        bytesTotal: 700_000_000,
        bytesUploaded: 0
      }
    ];
    const { sandbox, timers, savedSnapshots, setFailNextSave } = createQueuePersistSandbox({ initialJobs });

    await sandbox.persistQueueStateNow();
    assert.equal(savedSnapshots.length, 1);

    sandbox._handleProgressImpl({
      jobId: 'j1',
      fileName: 'A.mkv',
      hoster: 'voe.sx',
      status: 'done',
      bytesTotal: 500_000_000,
      bytesUploaded: 500_000_000,
      result: { download_url: 'https://voe.sx/abc' }
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 2);
    assert.equal(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j1').status, 'done');

    sandbox._handleProgressImpl({
      jobId: 'j2',
      fileName: 'B.mkv',
      hoster: 'byse.sx',
      status: 'error',
      error: 'Upload failed',
      bytesTotal: 600_000_000
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 3);
    assert.equal(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j2').status, 'error');

    sandbox._handleProgressImpl({
      jobId: 'j3',
      fileName: 'M3.mkv',
      hoster: 'vidmoly.me',
      status: 'uploading',
      bytesTotal: 700_000_000,
      remoteJobMeta: { token: 'resume-1' }
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 4);
    assert.deepEqual(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j3').remoteResume, { token: 'resume-1' });

    sandbox._handleProgressImpl({
      jobId: 'j4-new',
      fileName: 'New.mkv',
      hoster: 'doodstream.com',
      status: 'queued',
      bytesTotal: 100_000_000
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 5);

    const reordered = sandbox.getQueueJobs().slice().reverse();
    sandbox.setQueueJobs(reordered);
    await sandbox.persistQueueStateNow();
    assert.equal(savedSnapshots.length, 6);

    sandbox.setSelectedHosters(['doodstream.com']);
    await sandbox.persistQueueStateNow();
    assert.equal(savedSnapshots.length, 7);

    const reduced = sandbox.getQueueJobs().filter(j => j.id !== 'j4-new');
    sandbox.setQueueJobs(reduced);
    setFailNextSave(true);
    await assert.rejects(() => sandbox.persistQueueStateNow(), /EBUSY/);
    assert.equal(savedSnapshots.length, 7);

    await sandbox.persistQueueStateNow();
    assert.equal(savedSnapshots.length, 8);

    sandbox._handleProgressImpl({
      jobId: 'j3',
      fileName: 'M3.mkv',
      hoster: 'vidmoly.me',
      status: 'aborted',
      error: 'Warteschlange angehalten',
      bytesTotal: 700_000_000
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 9);
    assert.equal(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j3').automationPaused, true);
    assert.equal(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j3').status, 'queued');

    sandbox._handleProgressImpl({
      jobId: 'j5-skip',
      fileName: 'Skip.mkv',
      hoster: 'voe.sx',
      status: 'queued',
      bytesTotal: 50_000_000
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 10);

    sandbox._handleProgressImpl({
      jobId: 'j5-skip',
      fileName: 'Skip.mkv',
      hoster: 'voe.sx',
      status: 'skipped',
      error: 'Kein gültiger Account',
      bytesTotal: 50_000_000
    });
    await timers.flushAll();
    assert.equal(savedSnapshots.length, 11);
    assert.equal(savedSnapshots.at(-1).queueJobs.find(j => j.id === 'j5-skip').status, 'skipped');
  });
});

it('sends the serialized queue once with cleanup tokens, retry state and pending MEGA resume data', async () => {
  const local = {
    id: 'm-1', fileName: 'Große "Datei".mkv', file: 'C:\\mock\\test.mkv', hoster: 'voe.sx', status: 'error',
    sourceCleanupToken: 'test-cleanup', sourceCleanupRequiredHosters: ['voe.sx', 'byse.sx'],
    sourceCleanupCompletedHosters: ['byse.sx'], sourceCleanupFingerprint: { fileIdentity: 'test', size: 345 },
    sourceFileIdentity: 'device:mock', sourceMtimeMs: 125, sourceSize: 345, error: 'Fehler',
    failureDetails: { reason: 'Unvollständig' }, autoRetryExhausted: true, autoRetryRoundsUsed: 4, maxAttempts: 5
  };
  const mega = {
    id: 'm-2', sourceType: 'mega', file: 'mega://file/a', fileName: 'Übertragung.mkv', hoster: 'byse.sx',
    status: 'uploading', megaMeta: { canonicalFileKey: 'mega://file/a' }, remoteResume: { id: 'remote-1' }
  };
  const { sandbox } = createQueuePersistSandbox({ initialJobs: [local, mega] });
  const messages = [];
  sandbox.runPendingQueueWrite = operation => operation();
  sandbox.window.api = { savePendingQueue: async value => { messages.push(value); } };
  vm.runInContext(extractFunction('savePendingQueueTracked'), sandbox);
  await sandbox.persistQueueStateNow();
  await sandbox.persistQueueStateNow();
  assert.equal(messages.length, 1);
  assert.equal(typeof messages[0], 'string');
  const data = JSON.parse(messages[0]);
  assert.ok(Number.isSafeInteger(data.savedAt));
  const [failed, running] = data.queueJobs;
  for (const [field, value] of Object.entries(local)) assert.deepEqual(failed[field], value, field);
  assert.deepEqual(running.remoteResume, mega.remoteResume);
  assert.deepEqual(running.megaMeta, mega.megaMeta);
  assert.equal(running.status, 'preview');
  assert.equal(Object.hasOwn(running, 'failureDetails'), false);
  assert.equal(Object.hasOwn(running, 'sourceCleanupRequiredHosters'), false);
  await sandbox.persistQueueStateNow({ force: true });
  assert.equal(messages.length, 2);
});

it('history renderer reuses only explicitly confirmed revisions and propagates read errors', async () => {
  const requests = [];
  const replies = [
    { revision: 'v1', history: [{ id: 'original' }] },
    { revision: 'v1', unchanged: true },
    { revision: 'v2', history: [{ id: 'updated' }] },
    { revision: 'unexpected', unchanged: true }
  ];
  const sandbox = { window: { api: { getHistorySnapshot: async tag => {
    requests.push(tag);
    if (!replies.length) throw Error('unreadable history');
    return replies.shift();
  } } } };
  vm.runInNewContext('let _rendererHistory = null;\n' + extractFunction('readRendererHistory'), sandbox);
  const initial = await sandbox.readRendererHistory();
  assert.strictEqual(await sandbox.readRendererHistory(), initial);
  assert.equal((await sandbox.readRendererHistory())[0].id, 'updated');
  await assert.rejects(sandbox.readRendererHistory(), /Ungültiger Verlauf/);
  await assert.rejects(sandbox.readRendererHistory(), /unreadable/);
  assert.deepEqual(requests, ['', 'v1', 'v1', 'v2', 'v2']);
});

it('duplicate snapshots wait for durability and share failures without suppressing a retry', async () => {
  const job = { id: 'm', fileName: 'm.mkv', file: 'C:/mock/m.mkv', hoster: 'voe.sx', status: 'queued' };
  const { sandbox } = createQueuePersistSandbox({ initialJobs: [job] });
  let reject;
  let writes = 0;
  let completed = 0;
  sandbox.savePendingQueueTracked = () => {
    writes++;
    return new Promise((_, no) => { reject = no; });
  };
  const first = sandbox.persistQueueStateNow();
  const same = sandbox.persistQueueStateNow().then(() => { completed++; });
  const all = Promise.allSettled([first, same]);
  await new Promise(resolve => setImmediate(resolve));
  reject(new Error('disk busy'));
  const settled = await all;
  assert.equal(writes, 1);
  assert.equal(completed, 0);
  assert.deepEqual(settled.map(row => row.status), ['rejected', 'rejected']);
  sandbox.savePendingQueueTracked = async () => { writes++; };
  await sandbox.persistQueueStateNow();
  assert.equal(writes, 2);
});

it('a failed merged write does not mark its latest signature as durable', async () => {
  const job = { id: 'm', fileName: 'm.mkv', file: 'C:/mock/m.mkv', hoster: 'voe.sx', status: 'queued' };
  const { sandbox } = createQueuePersistSandbox({ initialJobs: [job] });
  let calls = 0;
  let reject;
  const merged = new Promise((_, no) => { reject = no; });
  sandbox.savePendingQueueTracked = () => { calls++; return merged; };
  const first = sandbox.persistQueueStateNow();
  sandbox.getQueueJobs()[0].automationPaused = true;
  const last = sandbox.persistQueueStateNow();
  const results = Promise.allSettled([first, last]);
  reject(new Error('disk busy'));
  assert.ok((await results).every(x => x.status === 'rejected'));
  assert.equal(calls, 2);
  sandbox.savePendingQueueTracked = async () => { calls++; };
  await sandbox.persistQueueStateNow();
  assert.equal(calls, 3);
});
