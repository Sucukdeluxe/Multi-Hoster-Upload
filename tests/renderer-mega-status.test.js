const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const QueueStats = require('../renderer/queue-stats.js');
const I18n = require('../renderer/i18n.js');
const UploadLog = require('../lib/upload-log.js');

describe('QueueStats MEGA-Hybrid phase accounting', () => {
  it('counts Vorab-Queue and staged-ready rows under waiting instead of active', () => {
    const hosters = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
    const jobs = [];
    for (let ep = 1; ep <= 13; ep++) {
      for (const hoster of hosters) {
        const isDownloading = ep <= 2;
        const isStagedReady = ep >= 3 && ep <= 5;
        jobs.push({
          id: `ep${ep}-${hoster}`,
          file: `mega://file/ep${ep}`,
          fileName: `Show.S01E${String(ep).padStart(2, '0')}.mkv`,
          hoster,
          sourceType: 'mega',
          status: isDownloading ? 'uploading' : 'queued',
          megaPhase: isDownloading ? 'downloading' : (isStagedReady ? 'staged-ready' : 'queued'),
          megaPct: isDownloading ? 48 : (isStagedReady ? 100 : 0),
          bytesTotal: 1_400_000_000,
          bytesUploaded: 0
        });
      }
    }

    const stats = QueueStats.calculateQueueStats(jobs);
    assert.equal(stats.total, 52);
    assert.equal(stats.inProgress, 8);
    assert.equal(stats.remaining, 52);
    assert.equal(stats.remaining - stats.inProgress, 44);
    assert.equal(stats.bytesRemaining, 52 * 1_400_000_000);
  });

  it('keeps legacy getting-server rows with megaPhase queued in waiting', () => {
    const stats = QueueStats.calculateQueueStats([
      { status: 'getting-server', megaPhase: 'queued', bytesTotal: 100, bytesUploaded: 0 },
      { status: 'getting-server', megaPhase: 'starting', bytesTotal: 100, bytesUploaded: 0 },
      { status: 'uploading', megaPhase: null, bytesTotal: 100, bytesUploaded: 40 }
    ]);
    assert.equal(stats.inProgress, 2);
    assert.equal(stats.remaining, 3);
    assert.equal(stats.remaining - stats.inProgress, 1);
    assert.equal(stats.bytesRemaining, 260);
  });
});

describe('I18n MEGA-Hybrid and CloudDrop Bridge translations', () => {
  it('translates calm MEGA-Hybrid phases and bridge states bidirectionally', () => {
    const cases = [
      ['Vorab-Queue', 'Pre-stage queue'],
      ['MEGA startet · 0%', 'MEGA starting · 0%'],
      ['MEGA lädt · 48%', 'MEGA loading · 48%'],
      ['MEGA bereit · Wartet', 'MEGA ready · Queued'],
      ['Lädt hoch · 62%', 'Uploading · 62%'],
      ['MEGA-Vorab', 'MEGA pre-stage'],
      ['2 aktiv', '2 active'],
      ['5 bereit', '5 ready'],
      ['6 wartend', '6 waiting'],
      ['Hybrid (24 Slots)', 'Hybrid (24 slots)'],
      ['Proxy-Schwarm (16 Slots)', 'Proxy Swarm (16 slots)'],
      ['Direkt (8 Verb.)', 'Direct (8 conn.)'],
      ['Verbindung wird wiederhergestellt…', 'Reconnecting…'],
      ['4 von 4 aktiv', '4 of 4 active'],
      ['(kein Account)', '(no account)'],
      ['Heruntergeladen / Größe', 'Downloaded / Size'],
      ['MEGA-Downloads', 'MEGA Downloads'],
      ['Upload-Queue', 'Upload Queue'],
      ['MEGA-Downloads einklappen', 'Collapse MEGA downloads'],
      ['MEGA-Downloads anzeigen', 'Show MEGA downloads'],
      ['Spaltenbreite anpassen', 'Resize split width'],
      ['Lädt · 68 %', 'Loading · 68%'],
      ['4 Hoster', '4 hosters'],
      ['1 Hoster', '1 hoster'],
      ['Startet', 'Starting'],
      ['Anzeigen', 'Show']
    ];

    for (const [de, en] of cases) {
      assert.equal(I18n.translateText(de, 'en'), en);
      assert.equal(I18n.translateText(en, 'de'), de);
    }
  });
});

describe('Renderer CSS and HTML performance and UI invariants', () => {
  const root = path.join(__dirname, '..');
  const css = fs.readFileSync(path.join(root, 'renderer/styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');

  it('places #megaStageStrip between #queueCommandBar and #queueContainer', () => {
    const cmdIdx = html.indexOf('id="queueCommandBar"');
    const stripIdx = html.indexOf('id="megaStageStrip"');
    const containerIdx = html.indexOf('id="queueContainer"');
    assert.ok(cmdIdx > 0 && stripIdx > cmdIdx && containerIdx > stripIdx);
  });

  it('removes 60Hz row hover and progress transform transitions from queue CSS', () => {
    assert.doesNotMatch(css, /\.queue-row:hover\s*\{[^}]*transition\s*:/);
    assert.doesNotMatch(css, /\.progress-bar-fill\.status-uploading\s*\{[^}]*transition\s*:/);
    assert.doesNotMatch(css, /\.progress-bar-fill\.status-mega-downloading\s*\{[^}]*transition\s*:/);
    assert.match(css, /\.queue-container\s*\{[^}]*will-change:\s*scroll-position/);
    assert.match(css, /\.queue-row\s*\{[^}]*contain:\s*layout style/);
  });

  it('defines calm reconnecting state and MEGA phases for Dark and Light themes without pill badges', () => {
    assert.match(css, /\.clouddrop-bridge-state\[data-state="reconnecting"\]/);
    assert.match(css, /\[data-theme="light"\]\s+\.clouddrop-bridge-state\[data-state="reconnecting"\]/);
    assert.match(css, /\.status-badge\.status-mega-queued/);
    assert.match(css, /\.status-badge\.status-mega-downloading/);
    assert.match(css, /\.status-badge\.status-mega-ready/);
    assert.match(css, /\[data-theme="light"\]\s+\.status-badge\.status-mega-downloading/);
    assert.doesNotMatch(css, /\.status-badge[^{]*\{[^}]*border-radius:\s*999px/);
    assert.match(html, /id="megaTwinSplit"/);
    assert.match(html, /id="megaTwinPane"/);
    assert.match(html, /id="megaTwinDivider"/);
    assert.match(html, /id="queueMainPane"/);
    assert.match(html, /id="megaTwinTable"/);
    assert.match(html, /id="megaTwinBody"/);
    assert.match(html, /id="megaStageExpandBtn"/);
    assert.match(css, /\.mega-twin-split\s*\{/);
    assert.match(css, /\.queue-row\.is-just-arrived\s*\{/);
    assert.match(css, /\[data-theme="light"\]\s+\.twin-caption-bar\s*\{/);
    assert.match(css, /\.opt-label\s*\{[^}]*text-box:\s*trim-both cap alphabetic/);
  });
});

describe('Variant 02 MEGA Twin-Split partition, handoff, and staged-ready status contracts', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/app.js'), 'utf8');
  const UploadManager = require('../lib/upload-manager.js');

  function extractFn(name) {
    const start = appSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Missing function ${name}`);
    let depth = 0;
    let opened = false;
    for (let i = start; i < appSrc.length; i++) {
      const ch = appSrc[i];
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') {
        depth--;
        if (opened && depth === 0) return appSrc.slice(start, i + 1);
      }
    }
    throw new Error(`Unbalanced braces for ${name}`);
  }

  it('partitions 52 MEGA jobs 6 left / 28 right, handles automatic handoff, and renders staged-ready as calm Wartet', () => {
    const code = [
      extractFn('_isMegaStatusDetail'),
      extractFn('_getJobMegaPct'),
      extractFn('_resolveJobMegaPhase'),
      extractFn('_getRowVisualStatus'),
      extractFn('_isMegaJob'),
      extractFn('_getMegaFileGroupKey'),
      extractFn('_isMegaErrorMessage'),
      extractFn('_getMegaGroupPhaseRank'),
      extractFn('_resolveMegaGroupMetrics'),
      extractFn('_partitionQueueJobsForMegaSplit'),
      extractFn('getHosterLabel'),
      extractFn('getAccountLabel'),
      extractFn('getStatusText'),
      extractFn('getStatusTooltip')
    ].join('\n');

    const sandbox = {
      Number,
      String,
      Math,
      Map,
      Set,
      Array,
      Boolean,
      config: { hosters: {} },
      localizeUiText: (v) => v,
      _formatUiInteger: (n) => String(n),
      _formatMegaModeLabel: (m) => m,
      _formatMegaSpeedLabel: (bps) => `${Math.round(bps / 1_000_000)} MB/s`,
      formatSize: (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`,
      _getStatusLabelCache: () => ({
        lang: 'de',
        ready: 'Bereit',
        interrupted: 'Unterbrochen',
        queued: 'Wartet',
        server: 'Server…',
        upload: 'Upload',
        uploading: 'Lädt hoch',
        done: 'Fertig',
        aborted: 'Abgebrochen',
        error: 'Fehlgeschlagen',
        skipped: 'Übersprungen',
        primary: 'Primär',
        megaQueued: 'Vorab-Queue',
        megaStarting: 'MEGA startet',
        megaLoading: 'MEGA lädt',
        megaReady: 'Wartet'
      })
    };
    vm.runInNewContext(code, sandbox);

    const hosters = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
    const jobs = [];
    for (let ep = 1; ep <= 13; ep++) {
      for (let hIdx = 0; hIdx < hosters.length; hIdx++) {
        const hoster = hosters[hIdx];
        const isDl = ep <= 2;
        const isMegaQueued = ep >= 3 && ep <= 6;
        const isUploading = ep >= 7 && ep <= 9;
        jobs.push({
          id: `ep${ep}-${hoster}`,
          file: `mega://file/ep${ep}`,
          fileName: `Show.S01E${String(ep).padStart(2, '0')}.mkv`,
          hoster,
          sourceType: 'mega',
          status: isDl || isUploading ? 'uploading' : 'queued',
          megaPhase: isDl ? 'downloading' : (isMegaQueued ? 'queued' : (isUploading ? null : 'staged-ready')),
          megaPct: isDl ? (ep === 1 ? 68 : 29) : (isMegaQueued ? 0 : 100),
          megaDownloadedBytes: isDl ? (ep === 1 ? 487_900_000 : 208_000_000) : 0,
          megaSpeedBytesPerSec: isDl && hIdx === 0 ? (ep === 1 ? 82_000_000 : 60_400_000) : 0,
          megaStageLeader: hIdx === 0,
          bytesTotal: 717_500_000,
          bytesUploaded: isUploading ? 200_000_000 : 0,
          progress: isUploading ? 0.3 : 0
        });
      }
    }

    const p1 = sandbox._partitionQueueJobsForMegaSplit(jobs, jobs);
    assert.equal(p1.totalLeftFiles, 6);
    assert.equal(p1.visibleLeftGroups.length, 6);
    assert.equal(p1.visibleRightJobs.length, 28);
    assert.equal(p1.visibleLeftGroups[0].pct, 68);
    assert.equal(p1.visibleLeftGroups[0].downloadedBytes, 487_900_000);
    assert.equal(p1.visibleLeftGroups[0].hosters.length, 4);
    assert.equal(p1.totalLeftSpeedBps, 142_400_000);

    const stagedReadyJob = p1.visibleRightJobs.find(j => j.megaPhase === 'staged-ready');
    assert.ok(stagedReadyJob);
    assert.equal(sandbox._getRowVisualStatus(stagedReadyJob), 'queued');
    assert.equal(sandbox.getStatusText(stagedReadyJob), 'Wartet');
    assert.match(sandbox.getStatusTooltip(stagedReadyJob), /Datei lokal vorgeladen - wartet auf freien Upload-Slot/);

    for (const j of jobs) {
      if (j.file === 'mega://file/ep1') {
        j.status = 'queued';
        j.megaPhase = 'staged-ready';
        j.megaPct = 100;
        j.megaSpeedBytesPerSec = 0;
      }
    }
    const p2 = sandbox._partitionQueueJobsForMegaSplit(jobs, jobs);
    assert.equal(p2.totalLeftFiles, 5);
    assert.equal(p2.visibleLeftGroups.length, 5);
    assert.equal(p2.visibleRightJobs.length, 32);

    for (const j of jobs) {
      if (j.megaPhase === 'downloading' || j.megaPhase === 'queued') {
        j.status = 'queued';
        j.megaPhase = 'staged-ready';
        j.megaPct = 100;
        j.megaSpeedBytesPerSec = 0;
      }
    }
    const p3 = sandbox._partitionQueueJobsForMegaSplit(jobs, jobs);
    assert.equal(p3.totalLeftFiles, 0);
    assert.equal(p3.visibleLeftGroups.length, 0);
    assert.equal(p3.visibleRightJobs.length, 52);

    const errJobs = hosters.map(hoster => ({
      id: `err-${hoster}`,
      file: 'mega://file/err1',
      fileName: 'Broken.S01E99.mkv',
      hoster,
      sourceType: 'mega',
      status: 'error',
      isMegaStageError: true,
      error: 'MEGA quota exceeded',
      bytesTotal: 500_000_000,
      bytesUploaded: 0
    }));
    const pErr = sandbox._partitionQueueJobsForMegaSplit(errJobs, errJobs);
    assert.equal(pErr.totalLeftFiles, 1);
    assert.equal(pErr.visibleLeftGroups[0].phase, 'error');
    assert.equal(pErr.visibleRightJobs.length, 0);

    const um = new UploadManager({}, {}, {});
    assert.equal(um._formatMegaStageDetail({ megaPhase: 'staged-ready', percent: 100 }), 'Wartet');
    let emitted = null;
    um._emitProgress = (_uid, _fn, _h, payload) => { emitted = payload; };
    um._resolveMegaStageLeader = () => 'j1';
    um._emitMegaStageProgress(
      {
        uploadId: 'u1',
        jobId: 'j1',
        fileName: 'Ep1.mkv',
        fileSize: 1_000_000,
        maxAttempts: 3,
        task: { hoster: 'voe.sx', accountId: 'a1', file: 'mega://file/ep1' },
        settled: false,
        enteredHosterUpload: false,
        lastEmit: 0
      },
      { megaPhase: 'downloading', mode: 'hybrid', percent: 45, downloadedBytes: 450_123, totalBytes: 1_000_000, speedBytesPerSec: 12_000_000 },
      true
    );
    assert.ok(emitted);
    assert.equal(emitted.megaDownloadedBytes, 450_123);
  });
});

describe('I18n Wave-2 hoisted patterns and new runtime strings', () => {
  const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/i18n.js'), 'utf8');

  it('hoists EN_PATTERNS and DE_PATTERNS to module scope outside translateText', () => {
    const enIdx = i18nSrc.indexOf('const EN_PATTERNS = [');
    const deIdx = i18nSrc.indexOf('const DE_PATTERNS = [');
    const fnIdx = i18nSrc.indexOf('function translateText(');
    assert.ok(enIdx > 0 && deIdx > enIdx && fnIdx > deIdx);
    const fnBody = i18nSrc.slice(fnIdx, i18nSrc.indexOf('function isIgnoredNode('));
    assert.match(fnBody, /target === 'en' \? EN_PATTERNS : DE_PATTERNS/);
  });

  it('translates dev title suffix, backup password prompt, partial MEGA resolve, and CloudLog codes', () => {
    const cases = [
      ['Entwicklerversion', 'Development build'],
      ['Backup-Passwort eingeben', 'Enter backup password'],
      ['Bitte Backup-Passwort eingeben.', 'Please enter the backup password.'],
      ['Dieser Account ist bereits vorhanden.', 'This account already exists.'],
      ['Der ausgewählte Mega-Ordner enthält keine Dateien.', 'The selected Mega folder contains no files.'],
      ['49 Dateien erkannt · 48 Videos · 0 Duplikate · 1 Fehler', '49 files detected · 48 videos · 0 duplicates · 1 errors'],
      ['Die lokale Synchronisierungsdatei wurde nach einem Fehler wiederhergestellt.', 'The local sync state file was recovered after an error.'],
      ['Die Synchronisierungsanfrage wurde abgebrochen.', 'The sync request was aborted.']
    ];
    for (const [de, en] of cases) {
      assert.equal(I18n.translateText(de, 'en'), en);
      assert.equal(I18n.translateText(en, 'de'), de);
    }
  });
});

describe('Statistics view transient reset error and dismissible recovery notice', () => {
  function runStatisticsSandbox({ getStatisticsImpl, resetStatisticsImpl }) {
    const listeners = new Map();
    const elements = new Map();
    const makeEl = (id, dataset = {}) => {
      const classSet = new Set(['active', 'statistics-mode']);
      const el = {
        id,
        hidden: false,
        disabled: false,
        textContent: '',
        dataset: { ...dataset },
        clientWidth: 0,
        clientHeight: 0,
        classList: {
          add: (...cls) => cls.forEach(c => classSet.add(c)),
          remove: (...cls) => cls.forEach(c => classSet.delete(c)),
          contains: (c) => classSet.has(c),
          toggle: (c, force) => {
            if (force === undefined ? !classSet.has(c) : Boolean(force)) classSet.add(c);
            else classSet.delete(c);
          }
        },
        setAttribute: () => {},
        replaceChildren: () => {},
        addEventListener: (type, fn) => {
          const key = `${id}:${type}`;
          const list = listeners.get(key) || [];
          list.push(fn);
          listeners.set(key, list);
        },
        querySelectorAll: (sel) => {
          if (sel === '[data-statistics-reset]') return [elements.get('resetSessionBtn')];
          if (sel === '[data-statistics-range]') return [];
          return [];
        },
        querySelector: (sel) => {
          if (!elements.has(sel)) elements.set(sel, makeEl(sel));
          return elements.get(sel);
        }
      };
      elements.set(id, el);
      return el;
    };

    const view = makeEl('history-view');
    makeEl('statisticsMessage');
    makeEl('statisticsProviderScope');
    makeEl('statisticsProviders');
    const noticeBox = makeEl('statisticsNotice');
    noticeBox.hidden = true;
    const noticeText = makeEl('statisticsNoticeText');
    const retryBtn = makeEl('statisticsRetry');
    makeEl('statisticsCanvas');
    const resetBtn = makeEl('resetSessionBtn', { statisticsReset: 'session' });

    let tickCb = null;
    const sandbox = {
      document: {
        hidden: false,
        documentElement: {},
        body: {},
        getElementById: (id) => elements.get(id) || makeEl(id),
        createElement: () => makeEl(`dyn-${Math.random()}`),
        addEventListener: () => {}
      },
      window: {
        localizeUiText: (v) => v,
        getUiLocale: () => 'de-DE',
        closeHistoryRetentionMenu: () => {},
        _syncSidebarIndicator: () => {},
        showAppConfirm: async () => true,
        getComputedStyle: () => ({ getPropertyValue: () => '#fff', fontFamily: 'sans-serif' }),
        ResizeObserver: class { observe() {} },
        devicePixelRatio: 1,
        api: {
          getStatistics: getStatisticsImpl,
          resetStatistics: resetStatisticsImpl,
          onUploadStats: () => {}
        }
      },
      Intl,
      Map,
      Object,
      Array,
      Math,
      Date,
      Number,
      String,
      Boolean,
      setInterval: (fn) => { tickCb = fn; return 1; },
      clearInterval: () => {}
    };
    sandbox.window.window = sandbox.window;
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer/statistics.js'), 'utf8');
    vm.runInNewContext(code, sandbox);
    return {
      view,
      noticeBox,
      noticeText,
      retryBtn,
      resetBtn,
      triggerClick: (id) => {
        const fns = listeners.get(`${id}:click`) || [];
        return Promise.all(fns.map(fn => fn()));
      },
      triggerTick: () => tickCb && tickCb(),
      api: sandbox.window.UploadStatisticsView
    };
  }

  it('keeps reset failure notice visible across 1s background ticks and dismisses recovery notices', async () => {
    let statsPayload = {
      bytes: 100,
      completed: 1,
      failed: 0,
      successRate: 100,
      averageSpeedBps: 50000,
      providers: [],
      historyImported: false,
      persistenceError: ''
    };
    const ctx = runStatisticsSandbox({
      getStatisticsImpl: async () => statsPayload,
      resetStatisticsImpl: async () => { throw new Error('disk busy'); }
    });

    await ctx.api.refresh(true);
    assert.equal(ctx.noticeBox.hidden, true);

    await ctx.triggerClick('resetSessionBtn');
    assert.equal(ctx.noticeBox.hidden, false);
    assert.match(ctx.noticeText.textContent, /nicht zurückgesetzt/);

    ctx.triggerTick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.noticeBox.hidden, false);
    assert.match(ctx.noticeText.textContent, /nicht zurückgesetzt/);

    await ctx.triggerClick('statisticsRetry');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.noticeBox.hidden, true);

    statsPayload = {
      ...statsPayload,
      persistenceError: 'Statistikdatei war beschädigt und wurde aus dem Verlauf neu aufgebaut'
    };
    await ctx.api.refresh(true);
    assert.equal(ctx.noticeBox.hidden, false);
    assert.equal(ctx.retryBtn.dataset.mode, 'dismiss');

    await ctx.triggerClick('statisticsRetry');
    assert.equal(ctx.noticeBox.hidden, true);
  });
});

describe('Renderer app.js Wave-2 bugfix contracts', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/app.js'), 'utf8');

  function extractFunction(name) {
    const start = appSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Missing function ${name}`);
    let depth = 0;
    let opened = false;
    for (let i = start; i < appSrc.length; i++) {
      const ch = appSrc[i];
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') {
        depth--;
        if (opened && depth === 0) return appSrc.slice(start, i + 1);
      }
    }
    throw new Error(`Unbalanced braces for ${name}`);
  }

  it('locks the edited hoster and saves only the verified method on the same account', async () => {
    const hoster = 'doodstream.com';
    const original = { id: 'demo', enabled: false, authType: 'login', username: 'test@example.invalid', password: 'demo', label: 'Test' };
    const hosters = { [hoster]: [{ id: 'first' }, original] };
    const state = {
      editingAccountId: original.id,
      accountOption: { hoster, authType: 'api' },
      config: { hosters },
      findAccountById: () => ({ name: hoster, account: original }),
      saveConfigTracked: async patch => { state.config = patch; }
    };
    vm.runInNewContext([
      extractFunction('_determineHosterContext'),
      extractFunction('_copyHosterTree'),
      'async ' + extractFunction('_persistAccount')
    ].join('\n'), state);
    const ctx = state._determineHosterContext();
    assert.equal(ctx.authType, 'api');
    assert.equal(ctx.accountId, 'demo');
    await state._persistAccount(ctx, { authType: 'api', enabled: true, apiKey: 'fixture', label: 'API' });
    const accounts = state.config.hosters[hoster];
    assert.equal(accounts.length, 2);
    assert.deepEqual({ ...accounts[1] }, { id: 'demo', enabled: false, authType: 'api', apiKey: 'fixture', label: 'API' });
    assert.equal(original.password, 'demo');
    state.accountOption = { hoster, authType: 'login' };
    await state._persistAccount(state._determineHosterContext(), original);
    assert.deepEqual({ ...state.config.hosters[hoster][1] }, original);
    state.accountOption = { hoster: 'voe.sx', authType: 'login' };
    assert.equal(state._determineHosterContext(), null);
  });

  it('does not save while an email code is pending, invalid or superseded', async () => {
    const { submitValidatedAccount } = require('../renderer/account-submit.js');
    const saved = [];
    const submit = (status, current = true) => submitValidatedAccount({
      validate: async () => ({ status }),
      isCurrent: () => current,
      commit: () => saved.push(status)
    });
    assert.equal((await submit('otp_required')).status, 'otp_required');
    assert.equal((await submit('error')).status, 'rejected');
    assert.equal((await submit('ok', false)).status, 'stale');
    assert.deepEqual(saved, []);
    assert.equal((await submit('ok')).status, 'committed');
    assert.deepEqual(saved, ['ok']);
  });

  it('masks credentials <= 6 chars, guards formatDateTime(null), clamps hoster inputs, and rejects deterministic config write errors', () => {
    const helperCode = [
      extractFunction('pad'),
      extractFunction('_parseDecimalInput'),
      extractFunction('maskCredential'),
      extractFunction('_clampHosterNumericField'),
      extractFunction('_formatCanonicalLogTimestamp'),
      extractFunction('isConfigWriteImportGateError'),
      extractFunction('isRejectedConfigWrite'),
      extractFunction('formatDateTime')
    ].join('\n');

    const sandbox = {
      Number,
      String,
      Math,
      Date,
      TypeError,
      RangeError,
      SyntaxError,
      parseInt,
      parseFloat,
      localizeUiText: (v) => v,
      getUiLocale: () => 'de-DE',
      getDateTimeFormatters: () => ({
        date: new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }),
        time: new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      })
    };
    vm.runInNewContext(helperCode, sandbox);

    assert.equal(sandbox.maskCredential('1234'), '••••');
    assert.equal(sandbox.maskCredential('12345'), '••••');
    assert.equal(sandbox.maskCredential('123456'), '••••');
    assert.equal(sandbox.maskCredential('1234567'), '123…67');
    assert.equal(sandbox.maskCredential('abcdefghij'), 'abcd…ij');

    assert.deepEqual({ ...sandbox.formatDateTime(null) }, { ts: 0, text: 'Unbekannt' });
    assert.deepEqual({ ...sandbox.formatDateTime('') }, { ts: 0, text: 'Unbekannt' });
    assert.deepEqual({ ...sandbox.formatDateTime(false) }, { ts: 0, text: 'Unbekannt' });
    assert.ok(sandbox.formatDateTime(1700000000000).ts === 1700000000000);

    assert.equal(sandbox._clampHosterNumericField('retries', '-5'), 0);
    assert.equal(sandbox._clampHosterNumericField('retries', '9999'), 500);
    assert.equal(sandbox._clampHosterNumericField('parallelCount', '0'), 1);
    assert.equal(sandbox._clampHosterNumericField('parallelCount', '999999'), 100);
    assert.equal(sandbox._clampHosterNumericField('restartBelowKbs', '-10'), 0);
    assert.equal(sandbox._clampHosterNumericField('timeIntervalSec', '9999999'), 86400);
    assert.equal(sandbox._clampHosterNumericField('maxSpeedMbs', '1e306'), 100000000);
    assert.equal(sandbox._clampHosterNumericField('maxSizeGb', '1e306'), 10485760);
    assert.equal(sandbox._clampHosterNumericField('maxSizeGb', '1e309'), 0);

    assert.equal(sandbox.isRejectedConfigWrite(new Error('Upload-Log-Pfad ungültig: Datei und Ordner verwechselt.')), true);
    assert.equal(sandbox.isRejectedConfigWrite(new TypeError('bad payload')), true);
    assert.equal(sandbox.isRejectedConfigWrite(new Error('EBUSY: resource busy')), false);

    const ts = sandbox._formatCanonicalLogTimestamp(Date.UTC(2026, 4, 10, 12, 30, 45));
    const line = `${ts}|voe.sx|https://voe.sx/abc||Movie.mkv|`;
    const parsed = UploadLog.parseUploadLogLine(line);
    assert.ok(parsed);
    assert.equal(parsed.hoster, 'voe.sx');
    assert.equal(parsed.fileName, 'Movie.mkv');
    assert.equal(parsed.confirmed, true);
    assert.ok(Number.isFinite(parsed.ts));
  });

  it('wires global drop guard, restore preservation, auto-retry guards, MEGA modal cancel, focus trap, and i18n fixes', () => {
    assert.match(appSrc, /window\.addEventListener\('dragover'/);
    assert.match(appSrc, /event\.dataTransfer\.dropEffect = 'none'/);
    assert.match(appSrc, /updateUploadView\(\{ rebuildPreview: queueJobs\.length === 0 \}\)/);
    assert.match(appSrc, /interruptedJobIds\.has\(job\.id\)/);
    assert.match(appSrc, /_batchManuallyAborted/);
    assert.match(appSrc, /_cancelUploadGen/);
    assert.match(appSrc, /startSelectedUpload\(jobs, \{ silentAlert: true, _autoRetry: true \}\)/);
    assert.match(appSrc, /_deletedJobIds\.has\(data\.jobId\)/);
    assert.match(appSrc, /const dynSig = !canCache \? `\$\{key\}\|\$\{direction\}\|\$\{jobs\.length\}\|\$\{_queueStructureRev\}` : ''/);
    assert.match(appSrc, /const flushSettings = !skipDirtySettings && \(settingsDirty \|\| settingsSaveTimer !== null\)/);
    assert.match(appSrc, /password\.trim\(\)\.length < 8/);
    assert.match(appSrc, /window\.api\.cancelMegaResolveLinks\(\)/);
    assert.match(appSrc, /if \(session === _megaModalSession\)/);
    assert.match(appSrc, /if \(j\.status === 'error' \|\| j\.status === 'aborted'\)/);
    assert.match(appSrc, /for \(const id of \['queueBody', 'recentFilesBody', 'historyBody', 'queueHosterFilter', 'uploadSpeedValue'\]\)/);
    assert.doesNotMatch(appSrc, /\.upload-telemetry-value, \.upload-speed-sparkline/);
    assert.match(appSrc, /function _pushModalFocus\(/);
    assert.match(appSrc, /function _popModalFocus\(/);
    assert.match(appSrc, /function _getTopActiveModal\(/);
    assert.match(appSrc, /if \(_historyRetentionMenuOpen\) \{[\s\S]*?closeHistoryRetentionMenu\(true\)/);
    assert.match(appSrc, /LOCAL_STATE_RECOVERED:/);
    assert.match(appSrc, /REQUEST_ABORTED:/);
    assert.match(appSrc, /function _observeSidebarNavigation\(/);
    assert.match(appSrc, /function _syncAllActiveSidebarIndicators\(/);
    assert.match(appSrc, /button\.offsetParent === navigation/);
    assert.match(appSrc, /_sidebarIndicatorTransitionRafs/);
  });
});
