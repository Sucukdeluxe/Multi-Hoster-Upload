'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const fsp = fs.promises;
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const { formatUploadLogLine } = require('../lib/upload-log');
const { DEFAULT_CLOUDDROP_BRIDGE_SETTINGS, normalizeCloudDropBridgeSettings } = require('../lib/clouddrop-bridge');
const { normalizeAutomationSettings } = require('../lib/automation-control');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAIN_PATH = path.join(REPO_ROOT, 'main.js');

function createMockSafeStorage() {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(`dpapi:${value}`, 'utf8'),
    decryptStringAsync: async (buf) => {
      const raw = Buffer.from(buf).toString('utf8');
      return { result: raw.startsWith('dpapi:') ? raw.slice(6) : raw, shouldReEncrypt: false };
    }
  };
}

function createFakeApp(dir) {
  return {
    isPackaged: true,
    getPath: () => dir,
    commandLine: { hasSwitch: () => false }
  };
}

function withMockedConfigStore(fn) {
  const originalLoad = Module._load;
  const secretStorePath = require.resolve('../lib/secret-store');
  const configStorePath = require.resolve('../lib/config-store');
  const safeStorage = createMockSafeStorage();

  delete require.cache[secretStorePath];
  delete require.cache[configStorePath];
  Module._load = function mockedLoad(request) {
    if (request === 'electron') {
      return { safeStorage };
    }
    return originalLoad.apply(this, arguments);
  };

  const cleanup = () => {
    Module._load = originalLoad;
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
  };

  try {
    const ConfigStore = require('../lib/config-store');
    const result = fn({ ConfigStore });
    if (result && typeof result.then === 'function') {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `Missing ${signature}`);
  const openParen = source.indexOf('(', start);
  assert.notEqual(openParen, -1, `Missing opening paren for ${signature}`);
  let parenDepth = 0;
  let closeParen = -1;
  for (let i = openParen; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  assert.notEqual(closeParen, -1, `Missing closing paren for ${signature}`);
  const openBrace = source.indexOf('{', closeParen);
  assert.notEqual(openBrace, -1, `Missing opening brace for ${signature}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${signature}`);
}

function createEventTargetMock() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);
  return emitter;
}

async function bootMainHarness(t) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-audit-main-'));
  const ipcHandlers = new Map();
  const ipcOnListeners = new Map();
  const appEvents = createEventTargetMock();
  const screenMock = createEventTargetMock();
  const powerMonitorMock = createEventTargetMock();
  const windows = [];
  let bridgeReconfigureCount = 0;
  let capturedConfigStore = null;

  screenMock.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } });
  screenMock.getAllDisplays = () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  screenMock.getDisplayMatching = () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } });

  function MockBrowserWindow(opts) {
    const winEvents = createEventTargetMock();
    const wcEvents = createEventTargetMock();
    let currentUrl = 'about:blank';
    let destroyed = false;
    let visible = true;
    const bounds = { x: opts?.x || 0, y: opts?.y || 0, width: opts?.width || 1100, height: opts?.height || 750 };
    const mainFrame = { get url() { return currentUrl; } };
    const webContents = Object.assign(wcEvents, {
      mainFrame,
      isDestroyed: () => destroyed,
      getURL: () => currentUrl,
      setBackgroundThrottling() {},
      setWindowOpenHandler() {},
      send() {},
      getZoomFactor: () => 1,
      executeJavaScript: async () => [bounds.width, bounds.height],
      capturePage: async () => ({ isEmpty: () => true }),
      reload() {}
    });
    const win = Object.assign(winEvents, {
      id: windows.length + 1,
      webContents,
      isDestroyed: () => destroyed,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      isVisible: () => visible,
      isResizable: () => true,
      show() { visible = true; this.emit('show'); },
      hide() { visible = false; },
      restore() {},
      focus() {},
      close() { destroyed = true; this.emit('closed'); },
      setAlwaysOnTop() {},
      isAlwaysOnTop: () => false,
      getBounds: () => ({ ...bounds }),
      setBounds() {},
      getContentSize: () => [bounds.width, bounds.height],
      loadFile(filePath) {
        currentUrl = pathToFileURL(filePath).toString();
        return Promise.resolve();
      }
    });
    windows.push(win);
    return win;
  }

  const appMock = Object.assign(appEvents, {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock() {},
    getName: () => 'Multi-Hoster-Upload',
    getVersion: () => '2.1.116',
    getPath: () => tmpDir,
    isHardwareAccelerationEnabled: () => true,
    getGPUFeatureStatus: () => ({}),
    getGPUInfo: async () => ({ gpuDevice: [] }),
    commandLine: { hasSwitch: (name) => name === 'user-data-dir', appendSwitch() {} },
    whenReady: () => Promise.resolve(),
    exit() {},
    quit() { appEvents.emit('will-quit'); },
    relaunch() {}
  });

  const electronMock = {
    app: appMock,
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      handle(channel, fn) { ipcHandlers.set(channel, fn); },
      on(channel, fn) { ipcOnListeners.set(channel, fn); }
    },
    dialog: {
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => ({ response: 0 })
    },
    clipboard: { writeText() {} },
    nativeTheme: { themeSource: 'dark' },
    Tray: function MockTray() {
      const ev = createEventTargetMock();
      return Object.assign(ev, {
        isDestroyed: () => false,
        setToolTip() {},
        setContextMenu() {},
        destroy() {}
      });
    },
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: { createFromPath: () => null, createEmpty: () => ({ isEmpty: () => true }) },
    powerMonitor: powerMonitorMock,
    powerSaveBlocker: { start: () => 42, stop() {}, isStarted: () => true },
    screen: screenMock,
    safeStorage: createMockSafeStorage()
  };

  const originalLoad = Module._load;
  const cachedKeys = [
    MAIN_PATH,
    require.resolve('../lib/config-store'),
    require.resolve('../lib/secret-store')
  ];
  for (const key of cachedKeys) delete require.cache[key];

  Module._load = function mockedLoad(request, parent) {
    if (request === 'electron') return electronMock;
    if (request === './lib/threadpool-relaunch') return { relaunchWithThreadpoolSize: () => false };
    if (request === './lib/config-store') {
      const ActualConfigStore = originalLoad.apply(this, [request, parent]);
      return class TrackedConfigStore extends ActualConfigStore {
        constructor(...args) {
          super(...args);
          capturedConfigStore = this;
        }
      };
    }
    if (request === './lib/clouddrop-bridge') {
      const actual = originalLoad.apply(this, [request, parent]);
      return {
        ...actual,
        CloudDropBridgeClient: class MockCloudDropBridgeClient extends EventEmitter {
          start() { return Promise.resolve(); }
          stop() {}
          reconfigure() { bridgeReconfigureCount += 1; }
          nudgeReconnect() {}
          getStatus() {
            return { enabled: false, state: 'disabled', hostersRev: 0, hostersUpdatedAt: null };
          }
          getHosters() { return []; }
        }
      };
    }
    if (request === './lib/updater') {
      return {
        checkForUpdate: async () => ({ available: false }),
        prepareUpdate: async () => ({}),
        verifyPreparedUpdate: async () => ({}),
        launchVerifiedUpdate: async () => {},
        launchPreparedUpdate: () => {},
        cleanupPreparedUpdate: async () => {},
        sweepStaleUpdateDirs: async () => {},
        abortUpdate: () => false,
        createUpdateAnnouncementState: () => ({ canAnnounce: () => false, markAnnounced() {}, reset() {} })
      };
    }
    if (request === './lib/mcp-service') {
      return {
        McpService: class {
          constructor() { this.active = false; this.connection = 'disabled'; this.store = { value: { grants: [] }, code: () => '' }; }
          async start() {}
          async stop() {}
          state() { return { available: true, connection: 'disabled' }; }
          capabilities() { return []; }
          configure() { return this.state(); }
        }
      };
    }
    if (request === './lib/system-metrics') {
      return {
        SystemMetrics: class {
          start() {}
          stop() {}
          snapshot() { return {}; }
        }
      };
    }
    return originalLoad.apply(this, [request, parent]);
  };

  t.after(async () => {
    try { appEvents.emit('will-quit'); } catch {}
    Module._load = originalLoad;
    for (const key of cachedKeys) delete require.cache[key];
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  require(MAIN_PATH);
  for (let i = 0; i < 60 && windows.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(windows.length >= 1);
  const mainWin = windows[0];
  const trustedEvent = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  if (ipcOnListeners.has('app:close-handshake-ready')) {
    ipcOnListeners.get('app:close-handshake-ready')(trustedEvent);
  }
  return {
    tmpDir,
    ipcHandlers,
    trustedEvent,
    getConfigStore: () => capturedConfigStore,
    getBridgeReconfigureCount: () => bridgeReconfigureCount,
    resetBridgeReconfigureCount: () => { bridgeReconfigureCount = 0; }
  };
}

test('U4a: ConfigStore.loadHistory caches unchanged large history, invalidates on local writes and external stat changes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-hist-cache-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  await withMockedConfigStore(async ({ ConfigStore }) => {
    const historyPath = path.join(tmpDir, 'electron-history.json');
    const batches = [];
    for (let b = 0; b < 25; b += 1) {
      const files = [];
      for (let f = 0; f < 40; f += 1) {
        files.push({
          name: `Episode.S01E${String(b * 40 + f).padStart(4, '0')}.1080p.mkv`,
          results: [
            { hoster: 'voe.sx', status: 'done', url: `https://voe.sx/e/code${b}_${f}` },
            { hoster: 'byse.sx', status: 'done', url: `https://byse.sx/e/code${b}_${f}` },
            { hoster: 'vidmoly.me', status: 'done', url: `https://vidmoly.me/w/code${b}_${f}` },
            { hoster: 'doodstream.com', status: 'done', url: `https://doodstream.com/d/code${b}_${f}` }
          ]
        });
      }
      batches.push({ id: `batch-${b}`, timestamp: new Date(1700000000000 + b * 60000).toISOString(), files });
    }
    await fsp.writeFile(historyPath, JSON.stringify(batches), 'utf8');

    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    assert.equal(store._historyMigrated, true);

    let historyReadCalls = 0;
    const origReadFile = fsp.readFile;
    fsp.readFile = async function wrappedReadFile(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(historyPath)) historyReadCalls += 1;
      return origReadFile.call(this, target, ...rest);
    };
    t.after(() => { fsp.readFile = origReadFile; });

    const first = await store.loadHistory();
    assert.equal(first.length, 25);
    assert.equal(historyReadCalls, 1);

    first.push({ id: 'caller-mutation' });

    for (let i = 0; i < 8; i += 1) {
      const hit = await store.loadHistory();
      assert.equal(hit.length, 25);
    }
    assert.equal(historyReadCalls, 1);

    store._invalidateHistoryCache();
    const concurrent = await Promise.all([
      store.loadHistory(),
      store.loadHistory(),
      store.loadHistory(),
      store.loadHistory()
    ]);
    assert.equal(historyReadCalls, 2);
    for (const list of concurrent) {
      assert.equal(list.length, 25);
    }

    const appended = { id: 'batch-new', timestamp: new Date(1700099999000).toISOString(), files: [] };
    await store.appendHistory(appended);
    const afterAppend = await store.loadHistory();
    assert.equal(afterAppend.length, 26);
    assert.equal(afterAppend[25].id, 'batch-new');
    assert.equal(historyReadCalls, 2);

    const pruneRes = await store.pruneHistory('100', { dryRun: false });
    assert.ok(pruneRes.removedBatches > 0);
    const afterPrune = await store.loadHistory();
    assert.equal(afterPrune.length, pruneRes.keptBatches);
    assert.equal(historyReadCalls, 2);

    const externalBatches = [{ id: 'external-1', timestamp: '2026-12-14T12:00:00.000Z', files: [] }];
    await fsp.writeFile(historyPath, JSON.stringify(externalBatches), 'utf8');
    const afterExternal = await store.loadHistory();
    assert.equal(afterExternal.length, 1);
    assert.equal(afterExternal[0].id, 'external-1');
    assert.equal(historyReadCalls, 3);

    const afterExternalHit = await store.loadHistory();
    assert.equal(afterExternalHit.length, 1);
    assert.equal(historyReadCalls, 3);

    await store.clearHistory();
    const afterClear = await store.loadHistory();
    assert.deepEqual(afterClear, []);
    assert.equal(historyReadCalls, 3);

    await fsp.writeFile(historyPath, '{corrupt-json', 'utf8');
    await assert.rejects(() => store.loadHistory(), err => err && err.code === 'HISTORY_CORRUPT');
  });
});

test('U4b: clearAutomationCompletions skips cloning remaining array and skips no-op disk writes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-clear-comp-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  await withMockedConfigStore(async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();

    const rows = [];
    for (let i = 0; i < 4000; i += 1) {
      rows.push({
        path: path.join(tmpDir, `video-${i}.mkv`),
        size: 1024 + i,
        mtimeMs: 1700000000000 + i,
        hoster: i % 2 === 0 ? 'voe.sx' : 'byse.sx',
        completedAt: 1700000000000 + i
      });
    }
    await store.saveAutomationCompletions(rows);

    const clonedArraySizes = [];
    const origClone = store._clone.bind(store);
    store._clone = (value) => {
      if (Array.isArray(value)) clonedArraySizes.push(value.length);
      return origClone(value);
    };

    let writeCalls = 0;
    const origWrite = store._writeAutomationCompletionFile.bind(store);
    store._writeAutomationCompletionFile = async (entries) => {
      writeCalls += 1;
      return origWrite(entries);
    };

    const removeResult = await store.clearAutomationCompletions([{ path: path.join(tmpDir, 'video-0.mkv') }]);
    assert.equal(Array.isArray(removeResult), false);
    assert.equal(removeResult.removed, 1);
    assert.equal(removeResult.remaining, 3999);
    assert.equal(writeCalls, 1);
    assert.equal(clonedArraySizes.some(size => size > 10), false);

    const noopResult = await store.clearAutomationCompletions([{ path: path.join(tmpDir, 'does-not-exist.mkv') }]);
    assert.equal(noopResult.removed, 0);
    assert.equal(noopResult.remaining, 3999);
    assert.equal(writeCalls, 1);

    clonedArraySizes.length = 0;
    const readOnlyRows = await store.loadAutomationCompletions({ clone: false });
    assert.equal(readOnlyRows.length, 3999);
    assert.equal(clonedArraySizes.length, 0);
  });
});

test('U4b: pruneMissingAutomationCompletions prunes stale missing entries in async chunks while preserving existing, recent, active, EACCES, concurrent and offline-folder entries', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-prune-comp-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const watchDir = path.join(tmpDir, 'watch');
  const emptyWatchDir = path.join(tmpDir, 'empty-watch');
  const missingWatchDir = path.join(tmpDir, 'offline-watch');
  await fsp.mkdir(watchDir, { recursive: true });
  await fsp.mkdir(emptyWatchDir, { recursive: true });

  const existingOldFile = path.join(watchDir, 'still-here-old.mkv');
  await fsp.writeFile(existingOldFile, Buffer.from('keep-me'));

  const recentMissingFile = path.join(watchDir, 'recent-missing.mkv');
  const activeMissingFile = path.join(watchDir, 'active-missing.mkv');
  const eaccesMissingFile = path.join(watchDir, 'eacces-file.mkv');
  const concurrentRefreshFile = path.join(watchDir, 'raced-refresh.mkv');
  const offlineFolderFile = path.join(missingWatchDir, 'offline-old.mkv');
  const emptyDirOldFile = path.join(emptyWatchDir, 'empty-watch-old.mkv');

  await withMockedConfigStore(async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    assert.equal(typeof store.pruneMissingAutomationCompletions, 'function');

    const nowMs = 1750000000000;
    const oldTs = nowMs - (48 * 60 * 60 * 1000);
    const recentTs = nowMs - (2 * 60 * 60 * 1000);
    const hosters = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];

    const seed = [];
    for (let i = 0; i < 160; i += 1) {
      const deadFile = path.join(watchDir, `dead-${i}.mkv`);
      for (const hoster of hosters) {
        seed.push({ path: deadFile, size: 500, mtimeMs: oldTs, hoster, completedAt: oldTs });
      }
    }
    seed.push({ path: existingOldFile, size: 7, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs });
    seed.push({ path: recentMissingFile, size: 500, mtimeMs: recentTs, hoster: 'voe.sx', completedAt: recentTs });
    seed.push({ path: activeMissingFile, size: 500, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs });
    seed.push({ path: eaccesMissingFile, size: 500, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs });
    seed.push({ path: concurrentRefreshFile, size: 500, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs });

    await store.saveAutomationCompletions(seed);

    let yieldCount = 0;
    let refreshedDuringPrune = false;
    const statCalls = new Map();
    const statWithEacces = async (target) => {
      const resolved = path.resolve(target);
      statCalls.set(resolved, (statCalls.get(resolved) || 0) + 1);
      if (resolved === path.resolve(eaccesMissingFile)) {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return fsp.stat(target);
    };
    const isActiveCheck = (p) => path.resolve(p) === path.resolve(activeMissingFile);
    const result = await store.pruneMissingAutomationCompletions({
      nowMs,
      minAgeMs: 24 * 60 * 60 * 1000,
      chunkSize: 32,
      watchFolderPath: watchDir,
      isActivePath: isActiveCheck,
      statFn: statWithEacces,
      yieldFn: async () => {
        yieldCount += 1;
        if (!refreshedDuringPrune) {
          refreshedDuringPrune = true;
          await store.saveAutomationCompletions([{
            path: concurrentRefreshFile,
            size: 999,
            mtimeMs: nowMs,
            hoster: 'voe.sx',
            completedAt: nowMs
          }]);
        }
        await new Promise(resolve => setImmediate(resolve));
      }
    });

    assert.equal(result.removed, 160 * 4);
    assert.equal(result.remaining, 5);
    assert.ok(yieldCount >= 4);
    assert.equal(statCalls.get(path.resolve(path.join(watchDir, 'dead-0.mkv'))), 1);

    const remainingRows = await store.loadAutomationCompletions();
    const remainingPaths = new Set(remainingRows.map(r => path.resolve(r.path)));
    assert.equal(remainingPaths.has(path.resolve(existingOldFile)), true);
    assert.equal(remainingPaths.has(path.resolve(recentMissingFile)), true);
    assert.equal(remainingPaths.has(path.resolve(activeMissingFile)), true);
    assert.equal(remainingPaths.has(path.resolve(eaccesMissingFile)), true);
    assert.equal(remainingPaths.has(path.resolve(concurrentRefreshFile)), true);

    await store.saveAutomationCompletions([
      { path: offlineFolderFile, size: 500, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs }
    ]);
    const offlineRes = await store.pruneMissingAutomationCompletions({
      nowMs,
      minAgeMs: 24 * 60 * 60 * 1000,
      watchFolderPath: missingWatchDir,
      isActivePath: isActiveCheck,
      statFn: statWithEacces
    });
    assert.equal(offlineRes.removed, 0);
    const afterOffline = await store.loadAutomationCompletions();
    assert.equal(afterOffline.some(r => path.resolve(r.path) === path.resolve(offlineFolderFile)), true);

    await store.clearAutomationCompletions([{ path: offlineFolderFile }]);
    const thirtyMinAgo = nowMs - (30 * 60 * 1000);
    await store.saveAutomationCompletions([
      { path: emptyDirOldFile, size: 500, mtimeMs: thirtyMinAgo, hoster: 'voe.sx', completedAt: thirtyMinAgo }
    ]);
    const emptyRes = await store.pruneMissingAutomationCompletions({
      nowMs,
      minAgeMs: 24 * 60 * 60 * 1000,
      emptyFolderMinAgeMs: 10 * 60 * 1000,
      watchFolderPath: emptyWatchDir,
      isActivePath: isActiveCheck,
      statFn: statWithEacces
    });
    assert.equal(emptyRes.watchFolderEmpty, true);
    assert.equal(emptyRes.removed, 1);
    const afterEmpty = await store.loadAutomationCompletions();
    assert.equal(afterEmpty.some(r => path.resolve(r.path) === path.resolve(emptyDirOldFile)), false);

    const largeStoreDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-prune-10k-'));
    t.after(() => fsp.rm(largeStoreDir, { recursive: true, force: true }));
    const largeWatchDir = path.join(largeStoreDir, 'watch');
    await fsp.mkdir(largeWatchDir, { recursive: true });
    const largeStore = new ConfigStore(createFakeApp(largeStoreDir));
    await largeStore.init();
    const bulkRows = [];
    for (let i = 0; i < 2500; i += 1) {
      const deadPath = path.join(largeWatchDir, `bulk-${i}.mkv`);
      for (const hoster of hosters) {
        bulkRows.push({ path: deadPath, size: 1000, mtimeMs: oldTs, hoster, completedAt: oldTs });
      }
    }
    const alivePath = path.join(largeWatchDir, 'alive-0.mkv');
    await fsp.writeFile(alivePath, Buffer.from('alive'));
    bulkRows.push({ path: alivePath, size: 5, mtimeMs: oldTs, hoster: 'voe.sx', completedAt: oldTs });
    await largeStore.saveAutomationCompletions(bulkRows);

    let bulkYields = 0;
    let bulkStatCount = 0;
    const bulkRes = await largeStore.pruneMissingAutomationCompletions({
      nowMs,
      minAgeMs: 24 * 60 * 60 * 1000,
      chunkSize: 64,
      watchFolderPath: largeWatchDir,
      statFn: async (target) => {
        bulkStatCount += 1;
        if (path.resolve(target) === path.resolve(largeWatchDir)) return { isDirectory: () => true };
        if (path.resolve(target) === path.resolve(alivePath)) return { isFile: () => true };
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      readdirFn: async () => ['alive-0.mkv'],
      yieldFn: async () => {
        bulkYields += 1;
        await new Promise(resolve => setImmediate(resolve));
      }
    });
    assert.equal(bulkRes.scanned, 10001);
    assert.equal(bulkRes.removed, 10000);
    assert.equal(bulkRes.remaining, 1);
    assert.equal(bulkStatCount, 2502);
    assert.ok(bulkYields >= 35);
  });
});

test('U4a: main.js _getCachedOwnUploadLog caches by stat across >5s TTL and refreshes immediately on append', async (t) => {
  const harness = await bootMainHarness(t);
  const { tmpDir, ipcHandlers, trustedEvent } = harness;

  const logPath = path.join(tmpDir, 'fileuploader.log');
  const line1 = formatUploadLogLine(new Date('2026-12-14T10:00:00Z'), 'voe.sx', 'https://voe.sx/e/abc12345', 'Movie.A.mkv');
  await fsp.writeFile(logPath, line1, 'utf8');

  let streamOpenCount = 0;
  const origCreateReadStream = fs.createReadStream;
  fs.createReadStream = function wrappedCreateReadStream(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(logPath)) streamOpenCount += 1;
    return origCreateReadStream.call(this, target, ...rest);
  };
  t.after(() => { fs.createReadStream = origCreateReadStream; });

  const readLog = ipcHandlers.get('read-own-upload-log');
  const entries1 = await readLog(trustedEvent);
  assert.equal(entries1.length, 1);
  assert.equal(entries1[0].fileName, 'Movie.A.mkv');
  assert.equal(streamOpenCount, 1);

  const origNow = Date.now;
  let clockOffset = 60000;
  Date.now = () => origNow() + clockOffset;
  t.after(() => { Date.now = origNow; });

  const entries2 = await readLog(trustedEvent);
  assert.equal(entries2.length, 1);
  assert.equal(streamOpenCount, 1);

  clockOffset += 10;
  const line2 = formatUploadLogLine(new Date('2026-12-14T10:05:00Z'), 'byse.sx', 'https://byse.sx/e/xyz98765', 'Movie.B.mkv');
  await fsp.appendFile(logPath, line2, 'utf8');

  const entries3 = await readLog(trustedEvent);
  assert.equal(entries3.length, 2);
  assert.equal(streamOpenCount, 2);
});

test('U4a: main.js save-global-settings skips disk write, fsync and reconfigureCloudDropBridge on no-op update', async (t) => {
  const harness = await bootMainHarness(t);
  const { ipcHandlers, trustedEvent, getConfigStore, getBridgeReconfigureCount, resetBridgeReconfigureCount } = harness;
  const store = getConfigStore();
  assert.ok(store);

  const saveGlobal = ipcHandlers.get('save-global-settings');
  const initialSave = await saveGlobal(trustedEvent, {
    language: 'de',
    alwaysOnTop: false,
    folderMonitor: {
      enabled: false,
      folderPath: '',
      delaySec: 5
    }
  });
  assert.equal(initialSave, true);

  let commitCount = 0;
  const origCommit = store._commit.bind(store);
  store._commit = async (...args) => {
    commitCount += 1;
    return origCommit(...args);
  };
  resetBridgeReconfigureCount();

  const noopRes1 = await saveGlobal(trustedEvent, {
    language: 'de',
    alwaysOnTop: false,
    folderMonitor: {
      delaySec: 5,
      folderPath: '',
      enabled: false
    }
  });
  assert.equal(noopRes1, true);
  assert.equal(commitCount, 0);
  assert.equal(getBridgeReconfigureCount(), 0);

  const noopRes2 = await saveGlobal(trustedEvent, {});
  assert.equal(noopRes2, true);
  assert.equal(commitCount, 0);
  assert.equal(getBridgeReconfigureCount(), 0);

  const realChangeRes = await saveGlobal(trustedEvent, { alwaysOnTop: true });
  assert.equal(realChangeRes, true);
  assert.equal(commitCount, 1);
  assert.equal(getBridgeReconfigureCount(), 1);
  assert.equal(store.getGlobalSetting('alwaysOnTop'), true);
});

test('U7: ConfigStore lightweight getters and main.js hot-paths avoid configStore.load() and never clone pendingQueue or 64 KB customProxiesEnc', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-u7-hotpath-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const largeProxies = Array.from({ length: 1600 }, (_, i) => `user${i}:pass${i}@198.51.100.${(i % 250) + 1}:8080`).join('\n');
  assert.ok(largeProxies.length > 50000);
  const largePendingQueue = {
    queueJobs: Array.from({ length: 700 }, (_, i) => ({
      id: `job-${i}`,
      file: `C:\\Watch\\clip-${i}.mkv`,
      hoster: 'voe.sx',
      status: 'preview'
    })),
    selectedFiles: []
  };

  await withMockedConfigStore(async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    await store.save({
      hosters: {
        'voe.sx': [{ id: 'v1', enabled: true, authType: 'api', apiKey: 'voe-key-1' }],
        'byse.sx': [{ id: 'b1', enabled: true, authType: 'api', apiKey: 'byse-key-1' }]
      },
      globalSettings: {
        deleteSourceAfterSuccessfulUpload: true,
        folderMonitor: {
          enabled: true,
          folderPath: tmpDir,
          hosters: ['voe.sx'],
          recursive: false
        },
        mega: {
          customProxiesEnc: largeProxies,
          cloudDropBridge: {
            enabled: true,
            baseUrl: 'https://clouddrop.cc',
            clientName: 'VodServer-Test',
            hosters: ['voe.sx']
          }
        }
      }
    });
    await store.savePendingQueue(largePendingQueue);

    let loadCalls = 0;
    const origLoad = store.load.bind(store);
    store.load = (...args) => {
      loadCalls += 1;
      return origLoad(...args);
    };

    const clonedHeavyValues = [];
    const origClone = store._clone.bind(store);
    store._clone = (val) => {
      if (val && typeof val === 'object') {
        if (Array.isArray(val.queueJobs) && val.queueJobs.length >= 700) clonedHeavyValues.push('pendingQueue');
        if (typeof val.customProxiesEnc === 'string' && val.customProxiesEnc.length > 50000) clonedHeavyValues.push('customProxiesEnc');
        if (val.mega && typeof val.mega.customProxiesEnc === 'string' && val.mega.customProxiesEnc.length > 50000) clonedHeavyValues.push('globalSettings.mega.customProxiesEnc');
      }
      return origClone(val);
    };

    const mainSrc = await fsp.readFile(MAIN_PATH, 'utf8');
    const getAvailSrc = extractFunctionSource(mainSrc, 'function getCloudDropBridgeAvailableHosters(cfg)');
    const getBridgeSrc = extractFunctionSource(mainSrc, 'function getCloudDropBridgeSettings(cfg)');
    const buildHostersSrc = extractFunctionSource(mainSrc, 'function buildCloudDropBridgeHostersState(cfg)');
    const autoSnapSrc = extractFunctionSource(mainSrc, 'function automationStatusSnapshot()');
    const selfHealSrc = extractFunctionSource(mainSrc, 'async function runCompletedOrphanSelfHeal()');

    const pendingCandidates = new Map([[path.join(tmpDir, 'file-1.mkv').toLowerCase(), { path: path.join(tmpDir, 'file-1.mkv') }]]);
    const context = {
      os,
      configStore: store,
      DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
      normalizeCloudDropBridgeSettings,
      CLOUDDROP_BRIDGE_HOSTER_ORDER: ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'],
      buildAccountPools: (cfg) => {
        const pools = {};
        for (const [hoster, accounts] of Object.entries(cfg?.hosters || {})) {
          if (Array.isArray(accounts) && accounts.length > 0) pools[hoster] = accounts;
        }
        return pools;
      },
      resolveBridgeSelectedHosters: (selected, active) => (Array.isArray(selected) && selected.length ? selected.filter(h => active.includes(h)) : active),
      buildBridgeHosterLabels: (active) => Object.fromEntries(active.map(h => [h, h])),
      cloudDropBridge: { getStatus: () => ({ hostersRev: 2, hostersUpdatedAt: '2026-12-14T10:00:00Z' }) },
      normalizeAutomationSettings,
      folderMonitor: { status: () => ({ running: true, watchedPath: tmpDir }) },
      isAutomationPaused: () => false,
      automationPauseIntent: null,
      _selfHealRunning: false,
      _lastSelfHealAt: 0,
      completedSourceSelfHealer: { healCandidates: async () => ({ deleted: [], skipped: [] }) },
      _pendingSelfHealCandidates: pendingCandidates,
      closeFlushRequested: false,
      quitTeardownStarted: false,
      settingsImportGate: { canStartUpload: () => true },
      mcpUpdate: { blocksTransfers: () => false },
      mcpUpdateResuming: false,
      canonicalLocalPath: (p) => String(p || '').toLowerCase(),
      hasActiveLocalUploadPath: () => false,
      requestQueuePersist: async () => false,
      debugLog() {},
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Date
    };

    vm.runInNewContext([
      getAvailSrc,
      getBridgeSrc,
      buildHostersSrc,
      autoSnapSrc,
      selfHealSrc,
      'this.getCloudDropBridgeSettings = getCloudDropBridgeSettings;',
      'this.buildCloudDropBridgeHostersState = buildCloudDropBridgeHostersState;',
      'this.automationStatusSnapshot = automationStatusSnapshot;',
      'this.runCompletedOrphanSelfHeal = runCompletedOrphanSelfHeal;'
    ].join('\n'), context);

    const bridgeCfg = context.getCloudDropBridgeSettings();
    assert.equal(bridgeCfg.clientName, 'VodServer-Test');
    assert.equal(bridgeCfg.enabled, true);

    const hostersState = context.buildCloudDropBridgeHostersState();
    assert.deepEqual(hostersState.activeHosters, ['voe.sx', 'byse.sx']);
    assert.deepEqual(hostersState.selectedHosters, ['voe.sx']);

    const autoStatus = context.automationStatusSnapshot();
    assert.equal(autoStatus.enabled, true);
    assert.equal(autoStatus.configured, true);

    await context.runCompletedOrphanSelfHeal();

    assert.equal(loadCalls, 0);
    assert.deepEqual(clonedHeavyValues, []);
  });
});

test('U9b: rotLog and rot-log listener sanitize raw CR/LF/Unicode newlines into a single structured log line', async () => {
  const mainSrc = await fsp.readFile(MAIN_PATH, 'utf8');
  const rotLogSrc = extractFunctionSource(mainSrc, 'function rotLog(msg, ts)');
  const hasSanitizerHelper = mainSrc.includes('function sanitizeSingleLogLine');
  const sanitizerSrc = hasSanitizerHelper ? extractFunctionSource(mainSrc, 'function sanitizeSingleLogLine') : '';

  const rotBuf = [];
  const debugBuf = [];
  const ctx = {
    _rotLogBuffer: rotBuf,
    _debugLogBuffer: debugBuf,
    _rotLogFlushTimer: {},
    _debugLogFlushTimer: {},
    _flushRotLog() {},
    _flushDebugLog() {},
    setTimeout,
    Date,
    String
  };

  vm.runInNewContext(`${sanitizerSrc}\n${rotLogSrc}\nthis.rotLog = rotLog;`, ctx);

  const multilineError = 'VOE: Upload-Server Antwort war kein JSON (HTTP 503): <html>\r\n<html lang="en">\n<head><title>503</title></head>\r<body>Service\u2028Unavailable\u2029</body></html>';
  ctx.rotLog(`[upload-failure] hoster=voe.sx error=${multilineError} fileRejected=false accountError=false`, Date.UTC(2026, 11, 14, 3, 22, 0));

  assert.equal(rotBuf.length, 1);
  assert.equal(debugBuf.length, 1);

  for (const rawLine of [rotBuf[0], debugBuf[0]]) {
    assert.equal(rawLine.endsWith('\n'), true);
    const body = rawLine.slice(0, -1);
    assert.equal(/[\r\n\u2028\u2029]/.test(body), false);
    assert.equal(body.includes('fileRejected=false accountError=false'), true);
    assert.equal(body.includes('HTTP 503'), true);
  }

  const listenerSrc = extractFunctionSource(mainSrc, "uploadManager.on('rot-log'");
  const fakeManager = new EventEmitter();
  const listenerRotBuf = [];
  const listenerDebugBuf = [];
  const listenerCtx = {
    uploadManager: fakeManager,
    ROT_LOG_RENDERER_EVENTS: new Set(),
    _rotLogBuffer: listenerRotBuf,
    _debugLogBuffer: listenerDebugBuf,
    _rotLogFlushTimer: {},
    _debugLogFlushTimer: {},
    _flushRotLog() {},
    _flushDebugLog() {},
    _appendJobLog() {},
    safeSend() {},
    debugLog() {},
    setTimeout,
    Date,
    String,
    Object,
    JSON
  };
  vm.runInNewContext(`${sanitizerSrc}\n${rotLogSrc}\n${listenerSrc});`, listenerCtx);
  fakeManager.emit('rot-log', {
    ts: Date.UTC(2026, 11, 14, 3, 25, 0),
    event: 'upload-failure',
    hoster: 'voe.sx',
    error: multilineError,
    fileRejected: false,
    accountError: false
  });
  assert.equal(listenerRotBuf.length, 1);
  assert.equal(listenerDebugBuf.length, 1);
  for (const rawLine of [listenerRotBuf[0], listenerDebugBuf[0]]) {
    assert.equal(rawLine.endsWith('\n'), true);
    const body = rawLine.slice(0, -1);
    assert.equal(/[\r\n\u2028\u2029]/.test(body), false);
    assert.equal(body.includes('[upload-failure]'), true);
    assert.equal(body.includes('fileRejected=false accountError=false'), true);
  }
});
