'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { fetch: undiciFetch, request: undiciRequest } = require('undici');

const { mergeAutomationCompletions } = require('../lib/automation-control');
const { UploadStatistics } = require('../lib/upload-statistics');
const { ClouddropLogApi, CloudLogError } = require('../lib/clouddrop-log-api');
const { CloudLogSync } = require('../lib/cloud-log-sync');
const { validateWebhookUrl, isDiscordWebhook, createSafeWebhookDispatcher } = require('../lib/webhook-notify');
const { McpUpdate } = require('../lib/mcp-update');
const { cleanText } = require('../lib/upload-diagnostics');
const { collectSecretValues, compileRedactor } = require('../lib/support-bundle');
const { selectOrphanTmps } = require('../lib/orphan-tmp');

function createMockSafeStorage(options = {}) {
  let encryptCalls = 0;
  let shouldReEncrypt = options.shouldReEncrypt === true;
  return {
    getEncryptCalls: () => encryptCalls,
    setShouldReEncrypt: (value) => { shouldReEncrypt = Boolean(value); },
    storage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (value) => {
        encryptCalls += 1;
        return Buffer.from(`dpapi:${value}`, 'utf8');
      },
      decryptStringAsync: async (buf) => {
        const raw = Buffer.from(buf).toString('utf8');
        if (!raw.startsWith('dpapi:')) throw new Error('bad ciphertext');
        return { result: raw.slice('dpapi:'.length), shouldReEncrypt };
      }
    }
  };
}

function withMockedConfigAndSecrets(safeStorage, fn) {
  const originalLoad = Module._load;
  const secretStorePath = require.resolve('../lib/secret-store');
  const configStorePath = require.resolve('../lib/config-store');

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
    const secretStore = require('../lib/secret-store');
    const ConfigStore = require('../lib/config-store');
    const result = fn({ secretStore, ConfigStore });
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

function loadUpdaterWithMockedElectron(tempDir, version = '2.1.109') {
  const updaterPath = require.resolve('../lib/updater');
  const originalLoad = Module._load;
  delete require.cache[updaterPath];
  Module._load = function mockedLoad(request) {
    if (request === 'electron') {
      return {
        app: {
          getVersion: () => version,
          getPath: () => tempDir
        }
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require(updaterPath);
  } finally {
    Module._load = originalLoad;
  }
}

function createFakeApp(dir) {
  return {
    isPackaged: true,
    getPath: () => dir,
    commandLine: { hasSwitch: () => false }
  };
}

test('ConfigStore deleting last account and importing 0-account backup never resurrects deleted accounts', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-delacc-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const mock = createMockSafeStorage();

  await withMockedConfigAndSecrets(mock.storage, async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();

    await store.save({
      hosters: {
        'doodstream.com': [],
        'voe.sx': [{ id: 'voe-1', enabled: true, authType: 'api', apiKey: 'voe-secret-key-123' }],
        'vidmoly.me': [],
        'byse.sx': [],
        'clouddrop.cc': []
      }
    });
    assert.equal(store.load().hosters['voe.sx'].length, 1);

    await store.save({
      hosters: {
        'doodstream.com': [],
        'voe.sx': [],
        'vidmoly.me': [],
        'byse.sx': [],
        'clouddrop.cc': []
      }
    });
    assert.equal(store.load().hosters['voe.sx'].length, 0);

    await store.savePendingQueue({ queueJobs: [{ id: 'q-1', status: 'preview' }] });
    await store.saveLastBrowseDirectory('C:\\Videos');
    await store.updateGlobalSettings(gs => ({ ...gs, alwaysOnTop: true }));
    await store.saveMegaSettings({ downloadMode: 'hybrid' });

    assert.equal(store.load().hosters['voe.sx'].length, 0);

    const reloaded = new ConfigStore(createFakeApp(tmpDir));
    await reloaded.init();
    assert.equal(reloaded.load().hosters['voe.sx'].length, 0);

    await reloaded.save({
      hosters: {
        'doodstream.com': [],
        'voe.sx': [{ id: 'voe-2', enabled: true, authType: 'api', apiKey: 'voe-secret-key-456' }],
        'vidmoly.me': [],
        'byse.sx': [],
        'clouddrop.cc': []
      }
    });
    await reloaded.replaceSettings({
      hosters: {
        'doodstream.com': [],
        'voe.sx': [],
        'vidmoly.me': [],
        'byse.sx': [],
        'clouddrop.cc': []
      },
      hosterSettings: {},
      globalSettings: { language: 'de' }
    });
    await reloaded.savePendingQueue({ queueJobs: [] });
    await reloaded.saveLastBrowseDirectory('D:\\Media');
    assert.equal(reloaded.load().hosters['voe.sx'].length, 0);

    await reloaded.save({
      hosters: {
        'doodstream.com': [],
        'voe.sx': [{ id: 'voe-bak', enabled: true, authType: 'api', apiKey: 'voe-bak-key' }],
        'vidmoly.me': [],
        'byse.sx': [],
        'clouddrop.cc': []
      }
    });
    await reloaded.saveLastBrowseDirectory('E:\\KeepBak');
    await fsp.writeFile(reloaded.filePath, '{broken-primary', 'utf8');
    const recoveredStore = new ConfigStore(createFakeApp(tmpDir));
    await recoveredStore.init();
    assert.equal(recoveredStore.load().hosters['voe.sx'][0].id, 'voe-bak');
  });
});

test('ConfigStore validates malformed hosters, filters null elements, normalizes clouddrop.cc, and clamps hosterSettings', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-norm-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const mock = createMockSafeStorage();

  await withMockedConfigAndSecrets(mock.storage, async ({ ConfigStore }) => {
    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();

    await store.save({
      hosters: {
        'voe.sx': [{ id: 'v1', enabled: true, authType: 'api', apiKey: 'k1' }]
      }
    });

    await assert.rejects(() => store.save({ hosters: [] }), TypeError);
    assert.equal(store.load().hosters['voe.sx'].length, 1);

    await fsp.writeFile(store.filePath, JSON.stringify({
      hosters: {
        'voe.sx': [null, 'bad', [], { id: 'v-good', enabled: true, apiKey: 'k2' }],
        'clouddrop.cc': [{ id: 'cd-1', enabled: true, apiKey: 'cd_key' }]
      },
      hosterSettings: {
        'voe.sx': {
          retries: -5,
          parallelCount: 999999,
          restartBelowKbs: -10,
          timeIntervalSec: 9999999,
          maxSpeedKbs: 1e308,
          maxSizeMb: Infinity
        }
      },
      globalSettings: {
        mega: 'not-an-object',
        folderMonitor: null
      }
    }), 'utf8');

    const freshStore = new ConfigStore(createFakeApp(tmpDir));
    await freshStore.init();
    const cfg = freshStore.load();
    assert.equal(cfg.hosters['voe.sx'].length, 1);
    assert.equal(cfg.hosters['voe.sx'][0].id, 'v-good');
    assert.equal(cfg.hosters['clouddrop.cc'][0].authType, 'api');
    assert.equal(cfg.hosterSettings['voe.sx'].retries, 0);
    assert.equal(cfg.hosterSettings['voe.sx'].parallelCount, 100);
    assert.equal(cfg.hosterSettings['voe.sx'].restartBelowKbs, 0);
    assert.equal(cfg.hosterSettings['voe.sx'].timeIntervalSec, 86400);
    assert.equal(cfg.hosterSettings['voe.sx'].maxSpeedKbs, 100000000);
    assert.equal(cfg.hosterSettings['voe.sx'].maxSizeMb, 0);
    assert.equal(typeof cfg.globalSettings.mega, 'object');
    assert.equal(typeof cfg.globalSettings.folderMonitor, 'object');

    const clamped = ConfigStore.normalizeHosterSettingsEntry({
      retries: 999,
      parallelCount: 0,
      maxSpeedKbs: NaN,
      maxSizeMb: 20000000
    });
    assert.equal(clamped.retries, 500);
    assert.equal(clamped.parallelCount, 1);
    assert.equal(clamped.maxSpeedKbs, 0);
    assert.equal(clamped.maxSizeMb, 10485760);
  });
});

test('ConfigStore isolates pendingQueue into pending-queue.json, caches DPAPI secrets, tracks getSecretRevision, and exposes getHosters', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-pq-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const mock = createMockSafeStorage();

  await withMockedConfigAndSecrets(mock.storage, async ({ ConfigStore }) => {
    const legacyQueue = { queueJobs: [{ id: 'legacy-1', status: 'preview' }] };
    const cfgPath = path.join(tmpDir, 'electron-config.json');
    await fsp.writeFile(cfgPath, JSON.stringify({
      hosters: {
        'byse.sx': [{ id: 'b1', enabled: true, authType: 'api', apiKey: 'byse-key-initial' }]
      },
      hosterSettings: {},
      globalSettings: {
        language: 'de',
        pendingQueue: legacyQueue,
        mega: {
          customProxiesEnc: 'user1:pass1@198.51.100.1:8080\nuser2:pass2@198.51.100.2:8080'
        }
      },
      history: []
    }), 'utf8');

    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    assert.deepEqual(store.load().globalSettings.pendingQueue, legacyQueue);
    assert.equal(fs.existsSync(store.pendingQueuePath), true);

    await store.saveLastBrowseDirectory('C:\\FirstEncrypt');
    const encryptsAfterInitialSave = mock.getEncryptCalls();
    assert.ok(encryptsAfterInitialSave > 0);

    const revBeforeQueue = store.getSecretRevision();
    const cacheRefBeforeQueue = store._cache;
    const configBeforeQueue = await fsp.readFile(store.filePath, 'utf8');

    const nextQueue = { queueJobs: [{ id: 'new-1', status: 'queued' }, { id: 'new-2', status: 'preview' }] };
    await store.savePendingQueue(nextQueue);

    assert.equal(mock.getEncryptCalls(), encryptsAfterInitialSave);
    assert.equal(store._cache, cacheRefBeforeQueue);
    assert.equal(store.getSecretRevision(), revBeforeQueue);
    assert.equal(await fsp.readFile(store.filePath, 'utf8'), configBeforeQueue);
    assert.deepEqual(store.load().globalSettings.pendingQueue, nextQueue);
    assert.deepEqual(store.getGlobalSetting('pendingQueue'), nextQueue);

    await store.saveLastBrowseDirectory('C:\\SecondNoReEncrypt');
    assert.equal(mock.getEncryptCalls(), encryptsAfterInitialSave);
    assert.equal(store.getSecretRevision(), revBeforeQueue);

    await store.saveMegaSettings({ realDebridApiKey: 'rd-new-secret-999' });
    assert.equal(store.getSecretRevision(), revBeforeQueue + 1);
    assert.equal(mock.getEncryptCalls(), encryptsAfterInitialSave + 1);

    const hostersCopy = store.getHosters();
    assert.equal(hostersCopy['byse.sx'][0].id, 'b1');
    hostersCopy['byse.sx'].push({ id: 'mutated' });
    assert.equal(store.getHosters()['byse.sx'].length, 1);

    const completionRes = await store.saveAutomationCompletions([{
      path: 'C:\\Watch\\a.mkv',
      size: 100,
      mtimeMs: 1000,
      hoster: 'byse.sx',
      completedAt: 2000
    }]);
    assert.equal(completionRes, undefined);

    const reloaded = new ConfigStore(createFakeApp(tmpDir));
    await reloaded.init();
    assert.deepEqual(reloaded.load().globalSettings.pendingQueue, nextQueue);
  });
});

test('ConfigStore never splits history back to config or raw-splices onto corrupt history JSON', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-hist-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const mock = createMockSafeStorage();

  await withMockedConfigAndSecrets(mock.storage, async ({ ConfigStore }) => {
    const historyPath = path.join(tmpDir, 'electron-history.json');
    await fsp.writeFile(historyPath, '[{"id":"1"}, CORRUPT, {"id":"2"}]', 'utf8');

    const store = new ConfigStore(createFakeApp(tmpDir));
    await store.init();
    assert.equal(store._historyMigrated, true);
    await assert.rejects(() => store.loadHistory(), err => err && err.code === 'HISTORY_CORRUPT');
    await assert.rejects(
      () => store.appendHistory({ id: '3', timestamp: new Date().toISOString(), files: [] }),
      err => err && err.code === 'HISTORY_CORRUPT'
    );
    assert.equal(await fsp.readFile(historyPath, 'utf8'), '[{"id":"1"}, CORRUPT, {"id":"2"}]');

    await store.clearHistory();
    assert.deepEqual(await store.loadHistory(), []);
    await store.appendHistory({ id: '4', timestamp: new Date().toISOString(), files: [] });
    assert.equal((await store.loadHistory()).length, 1);

    await fsp.writeFile(historyPath, '{broken-head', 'utf8');
    const store2 = new ConfigStore(createFakeApp(tmpDir));
    await store2.init();
    assert.equal(store2._historyMigrated, true);
    await assert.rejects(() => store2.loadHistory(), err => err && err.code === 'HISTORY_CORRUPT');

    const malformedCount = ConfigStore.countHistoryRows([
      null,
      { files: null },
      { files: [null, { results: null }, { results: [{ status: 'done' }] }] }
    ]);
    assert.equal(malformedCount, 1);
  });
});

test('mergeAutomationCompletions evicts oldest completedAt entries instead of throwing at cap', () => {
  const rows = [
    { path: 'C:\\a\\1.mkv', size: 1, mtimeMs: 1, hoster: 'voe.sx', completedAt: 300 },
    { path: 'C:\\a\\2.mkv', size: 1, mtimeMs: 1, hoster: 'voe.sx', completedAt: 100 },
    { path: 'C:\\a\\3.mkv', size: 1, mtimeMs: 1, hoster: 'voe.sx', completedAt: 400 },
    { path: 'C:\\a\\4.mkv', size: 1, mtimeMs: 1, hoster: 'voe.sx', completedAt: 200 }
  ];
  const merged = mergeAutomationCompletions(rows, [
    { path: 'C:\\a\\5.mkv', size: 1, mtimeMs: 1, hoster: 'voe.sx', completedAt: 500 }
  ], 3);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map(r => r.completedAt), [300, 400, 500]);
});

test('UploadStatistics initializes on corrupt history, guards malformed entries, rejects pre-2000 timestamps, and handles snapshot(null)', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-stats-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 13, 12, 0, 0);

  const statsPath1 = path.join(tmpDir, 'stats-corrupt-hist.json');
  const stats1 = new UploadStatistics(statsPath1, { now: () => nowMs });
  await stats1.init(async () => {
    const err = new Error('corrupt history');
    err.code = 'HISTORY_CORRUPT';
    throw err;
  });
  assert.equal(stats1.ready, true);
  assert.ok(stats1.error.length > 0);
  stats1.transfer('voe.sx', 1024);
  stats1.outcome({ id: 'j1', hoster: 'voe.sx', status: 'done' });
  const snapNull = stats1.snapshot(null);
  assert.equal(snapNull.range, 'session');
  assert.equal(snapNull.bytes, 1024);
  assert.equal(snapNull.completed, 1);

  const statsPath2 = path.join(tmpDir, 'stats-malformed.json');
  await fsp.writeFile(statsPath2, '{corrupt', 'utf8');
  const stats2 = new UploadStatistics(statsPath2, { now: () => nowMs });
  await stats2.init([
    null,
    { timestamp: '1969-01-01T00:00:00.000Z', files: [{ size: 500, results: [{ hoster: 'voe.sx', status: 'done' }] }] },
    { timestamp: '1999-12-31T23:59:59.000Z', files: [{ size: 500, results: [{ hoster: 'voe.sx', status: 'done' }] }] },
    { timestamp: new Date(nowMs - 30000).toISOString(), files: [null, { size: '2048', results: [null, { hoster: 'byse.sx', status: 'done' }] }] },
    { timestamp: new Date(nowMs - 20000).toISOString(), files: {} }
  ]);
  assert.equal(stats2.ready, true);
  assert.equal(stats2.snapshot('all').completed, 1);
  assert.equal(stats2.snapshot('all').bytes, 2048);
  assert.ok(stats2.snapshot('all').startedAt >= Date.UTC(2000, 0, 1));
  assert.ok(stats2.error.length > 0);
  await stats2.flush();
  assert.equal(stats2.error, '');
});

test('CloudLogSync preserves concurrent appends during _sync and on evicted docs, recovers 404, persists conflictCode, aborts configure cleanly, and handles close/reopen', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-cloudlog-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const validKeyA = `cd_${'a'.repeat(32)}`;
  const validKeyB = `cd_${'b'.repeat(32)}`;
  const remoteFiles = new Map();
  let fileSeq = 0;
  let holdFirstDocWrite = null;
  let releaseFirstDocWrite = null;
  let writePaused = false;
  let forceConflictOnce = false;
  let blockSlowIdentify = false;
  let identifyAborted = false;

  const makeApi = (key) => ({
    async identify(signal) {
      if (blockSlowIdentify) {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            identifyAborted = true;
            reject(new CloudLogError('REQUEST_ABORTED'));
          }, { once: true });
        });
      }
      if (key === validKeyB) {
        throw new CloudLogError('UNRESTRICTED_KEY_REQUIRED', 403);
      }
      return { accountId: 'acc_sync', folderName: '203.0.113.10', ip: '203.0.113.10' };
    },
    async ensureFolder() {
      return 'fld_sync';
    },
    async createFile(_folderId, filename) {
      fileSeq += 1;
      const id = `rem_${fileSeq}`;
      remoteFiles.set(id, { filename, content: '' });
      return id;
    },
    async writeFile(remoteId, content) {
      if (!remoteFiles.has(remoteId)) {
        throw new CloudLogError('REMOTE_NOT_FOUND', 404);
      }
      if (forceConflictOnce && !remoteFiles.get(remoteId).filename.startsWith('fileuploader-connection')) {
        forceConflictOnce = false;
        throw new CloudLogError('REMOTE_CONTENT_CHANGED', 409);
      }
      if (holdFirstDocWrite && content.includes('LINE_1') && !writePaused) {
        writePaused = true;
        holdFirstDocWrite();
        await new Promise(resolve => { releaseFirstDocWrite = resolve; });
      }
      remoteFiles.get(remoteId).content = content;
    },
    async readFile(remoteId) {
      const entry = remoteFiles.get(remoteId);
      if (!entry) throw new CloudLogError('REMOTE_NOT_FOUND', 404);
      return { content: entry.content };
    }
  });

  let settings = { enabled: false, apiKey: '', accountId: '', ip: '', folderId: '' };
  let saveCallsAfterClose = 0;
  let closedFlag = false;
  const sync = new CloudLogSync({
    directory: tmpDir,
    delayMs: 20,
    loadSettings: () => settings,
    saveSettings: async next => {
      if (closedFlag) saveCallsAfterClose += 1;
      settings = { ...next };
    },
    apiFactory: makeApi
  });

  await sync.configure({ apiKey: validKeyA, enabled: true });
  assert.equal(sync.phase, 'ready');

  await assert.rejects(
    () => sync.configure({ apiKey: validKeyB, enabled: true }),
    err => err instanceof CloudLogError && err.code === 'UNRESTRICTED_KEY_REQUIRED'
  );
  assert.equal(sync.phase, 'ready');
  assert.equal(sync.retryBlocked, false);
  assert.ok(sync.connection);

  let writeStarted = false;
  holdFirstDocWrite = () => { writeStarted = true; };
  await sync.append('C:\\logs\\session-a.log', 'LINE_1\n');
  const waitUntil = async (fn, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.fail('Timed out waiting for condition');
  };
  await waitUntil(() => writeStarted);

  await sync.append('C:\\logs\\session-a.log', 'LINE_2\n');
  await sync.flushLocal();
  releaseFirstDocWrite();
  await waitUntil(() => {
    const doc = [...sync.documents.values()].find(d => d.filename.startsWith('session-a'));
    return doc && doc.syncedHash === doc.contentHash;
  });
  const sessionDoc = [...sync.documents.values()].find(d => d.filename.startsWith('session-a'));
  const diskDoc = JSON.parse(await fsp.readFile(path.join(tmpDir, `${sessionDoc.id}.json`), 'utf8'));
  assert.equal(diskDoc.content, 'LINE_1\nLINE_2\n');

  remoteFiles.delete(sessionDoc.remoteId);
  await sync.append('C:\\logs\\session-a.log', 'LINE_3\n');
  await waitUntil(() => sessionDoc.syncedHash === sessionDoc.contentHash);
  assert.equal(remoteFiles.get(sessionDoc.remoteId).content, 'LINE_1\nLINE_2\nLINE_3\n');

  sessionDoc.content = null;
  sessionDoc.contentEvicted = true;
  await Promise.all([
    sync.append('C:\\logs\\session-a.log', 'CONC_A\n'),
    sync.append('C:\\logs\\session-a.log', 'CONC_B\n')
  ]);
  await sync.flushLocal();
  assert.ok(sessionDoc.content.includes('CONC_A\n'));
  assert.ok(sessionDoc.content.includes('CONC_B\n'));

  await sync.append('C:\\logs\\session-b.log', 'OTHER_SESSION\n');
  await waitUntil(() => {
    const docs = [...sync.documents.values()].filter(d => !d.filename.startsWith('fileuploader-connection'));
    return docs.every(d => d.syncedHash === d.contentHash);
  });
  assert.equal(sessionDoc.content, null);
  assert.equal(sessionDoc.contentEvicted, true);

  forceConflictOnce = true;
  await sync.append('C:\\logs\\session-b.log', 'CONFLICT_LINE\n');
  await waitUntil(() => {
    const docB = [...sync.documents.values()].find(d => d.filename.startsWith('session-b'));
    return docB && docB.conflictCode === 'REMOTE_CONTENT_CHANGED' && sync.errorCode === 'REMOTE_CONTENT_CHANGED';
  });
  const docB = [...sync.documents.values()].find(d => d.filename.startsWith('session-b'));
  const savedDocB = JSON.parse(await fsp.readFile(path.join(tmpDir, `${docB.id}.json`), 'utf8'));
  assert.equal(savedDocB.conflictCode, 'REMOTE_CONTENT_CHANGED');

  const probeDoc = [...sync.documents.values()].find(d => d.filename.startsWith('fileuploader-connection'));
  remoteFiles.delete(probeDoc.remoteId);
  await sync.configure({ apiKey: validKeyA, enabled: true });
  assert.equal(sync.phase, 'ready');
  assert.ok(remoteFiles.has(probeDoc.remoteId));

  blockSlowIdentify = true;
  const slowCfg = sync.configure({ apiKey: validKeyA, enabled: true });
  await new Promise(r => setTimeout(r, 20));
  const closePromise = sync.close();
  await assert.rejects(() => slowCfg);
  await closePromise;
  closedFlag = true;
  assert.equal(identifyAborted, true);
  assert.equal(saveCallsAfterClose, 0);

  closedFlag = false;
  blockSlowIdentify = false;
  sync.reopen();
  assert.equal(sync.closed, false);
  await sync.append('C:\\logs\\session-c.log', 'AFTER_REOPEN\n');
  await waitUntil(() => {
    const docC = [...sync.documents.values()].find(d => d.filename.startsWith('session-c'));
    return docC && docC.syncedHash === docC.contentHash;
  });
  await sync.close();
});

test('ClouddropLogApi maps HTTP 404 to REMOTE_NOT_FOUND and rejects top-level created.parentId in ensureFolder', async (t) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/cloud/files/missing/content') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (url.pathname === '/api/cloud/folders') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (url.pathname === '/api/cloud/folder' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'fld_sub', parentId: 'restricted_parent' }));
      return;
    }
    res.writeHead(500);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const { port } = server.address();
  const routedRequest = (targetUrl, opts) => {
    const parsed = new URL(targetUrl);
    return undiciRequest(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, opts);
  };
  const api = new ClouddropLogApi(`cd_${'1'.repeat(32)}`, { request: routedRequest });

  await assert.rejects(
    () => api.readFile('missing'),
    err => err instanceof CloudLogError && err.code === 'REMOTE_NOT_FOUND' && err.status === 404
  );
  await assert.rejects(
    () => api.ensureFolder('203.0.113.10'),
    err => err instanceof CloudLogError && err.code === 'UNRESTRICTED_KEY_REQUIRED'
  );
});

test('webhook-notify blocks trailing-dot Discord HTTP bypass and createSafeWebhookDispatcher rejects private DNS resolution', async (t) => {
  const httpTrailingDot = validateWebhookUrl('http://discord.com./api/webhooks/123456789/tok_abc');
  assert.equal(httpTrailingDot.ok, false);
  assert.equal(httpTrailingDot.isDiscord, false);

  const httpsTrailingDot = validateWebhookUrl('https://discord.com./api/webhooks/123456789/tok_abc');
  assert.equal(httpsTrailingDot.ok, true);
  assert.equal(httpsTrailingDot.isDiscord, true);
  assert.equal(isDiscordWebhook('https://discord.com./api/webhooks/123456789/tok_abc'), true);

  let serverHits = 0;
  const server = http.createServer((_req, res) => {
    serverHits += 1;
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const { port } = server.address();

  for (const resolvedIp of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1']) {
    const dispatcher = createSafeWebhookDispatcher({
      lookup: (_host, opts, cb) => {
        const family = resolvedIp.includes(':') ? 6 : 4;
        if (opts && opts.all) cb(null, [{ address: resolvedIp, family }]);
        else cb(null, resolvedIp, family);
      }
    });
    t.after(() => dispatcher.close());
    await assert.rejects(
      () => undiciFetch(`http://rebind.example.invalid:${port}/hook`, { method: 'POST', dispatcher }),
      err => {
        const code = err?.code || err?.cause?.code;
        return code === 'WEBHOOK_SSRF_BLOCKED';
      }
    );
  }
  assert.equal(serverHits, 0);
});

test('updater falls back to GitHub Releases, coalesces in-flight checks, strips BOM in parseLatestYml, and launches NSIS with verbatim unquoted /D=', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-upd-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const updater = loadUpdaterWithMockedElectron(tmpDir, '2.1.109');

  const bomYml = `\uFEFFversion: 2.1.110\nfiles:\n  - url: Setup-2.1.110.exe\n    sha512: ${'A'.repeat(86)}==\n    size: 204800\npath: Setup-2.1.110.exe\nsha512: ${'A'.repeat(86)}==\n`;
  const parsed = await updater.parseLatestYml(
    'https://example.invalid/latest.yml',
    { version: '2.1.110', assetName: 'Setup-2.1.110.exe', assetSize: 204800 },
    async () => ({ ok: true, status: 200, text: async () => bomYml })
  );
  assert.equal(parsed.version, '2.1.110');
  assert.equal(parsed.size, 204800);

  let forgejoCalls = 0;
  let githubCalls = 0;
  const fallbackFetch = async (url) => {
    const s = String(url);
    if (s.includes('/api/v1/repos/')) {
      forgejoCalls += 1;
      await new Promise(r => setTimeout(r, 25));
      return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    }
    if (s.includes('api.github.com')) {
      githubCalls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([{
          tag_name: 'v2.1.110',
          draft: false,
          prerelease: false,
          body: 'GitHub release notes',
          html_url: 'https://github.com/Sucukdeluxe/Multi-Hoster-Upload/releases/tag/v2.1.110',
          published_at: '2026-12-13T18:00:00Z',
          assets: [
            { name: 'Multi-Hoster-Upload-Setup-2.1.110.exe', size: 204800, browser_download_url: 'https://github.com/dl/setup.exe' },
            { name: 'latest.yml', size: 300, browser_download_url: 'https://github.com/dl/latest.yml' }
          ]
        }])
      };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const [r1, r2] = await Promise.all([
    updater.checkForUpdate({ forceRefresh: true, fetchImpl: fallbackFetch }),
    updater.checkForUpdate({ forceRefresh: true, fetchImpl: fallbackFetch })
  ]);
  assert.equal(r1.available, true);
  assert.equal(r1.remoteVersion, '2.1.110');
  assert.equal(r2.remoteVersion, '2.1.110');
  assert.equal(r1.releaseNotes, 'GitHub release notes');
  assert.equal(forgejoCalls, 1);
  assert.equal(githubCalls, 1);

  const fakeInstaller = path.join(tmpDir, 'Multi-Hoster-Upload Setup 2.1.110.exe');
  const payload = Buffer.alloc(140 * 1024, 0x41);
  payload[0] = 0x4d;
  payload[1] = 0x5a;
  await fsp.writeFile(fakeInstaller, payload);
  const sha512 = crypto.createHash('sha512').update(payload).digest('base64');

  const spawnCalls = [];
  const fakeSpawn = (exe, args, opts) => {
    spawnCalls.push({ exe, args, opts });
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('spawn'));
    return child;
  };

  await updater.launchVerifiedUpdate(
    { installerPath: fakeInstaller, sha512, size: payload.length, sha512Verified: true },
    'C:\\Program Files\\Multi-Hoster-Upload\\',
    { spawnImpl: fakeSpawn, platform: 'win32' }
  );
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0].args, ['/S', '--updated', '--force-run', '/D=C:\\Program Files\\Multi-Hoster-Upload']);
  assert.equal(spawnCalls[0].opts.windowsVerbatimArguments, true);
  assert.equal(spawnCalls[0].opts.argv0, `"${fakeInstaller}"`);

  const fakeInstaller2 = path.join(tmpDir, 'Setup-2.exe');
  updater.launchPreparedUpdate(
    { installerPath: fakeInstaller2 },
    { installDir: 'C:\\Program Files\\"Evil"\r\n\\Multi-Hoster-Upload\\', spawnImpl: fakeSpawn, platform: 'win32' }
  );
  assert.equal(spawnCalls.length, 2);
  assert.deepEqual(spawnCalls[1].args, ['/S', '--updated', '--force-run', '/D=C:\\Program Files\\Evil\\Multi-Hoster-Upload']);
  assert.equal(spawnCalls[1].opts.windowsVerbatimArguments, true);

  if (process.platform === 'win32') {
    const spaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu nsis '));
    t.after(() => fsp.rm(spaceDir, { recursive: true, force: true }));
    const probeJs = path.join(spaceDir, 'probe.js');
    await fsp.writeFile(probeJs, `
      const cp = require('node:child_process');
      const cmd = cp.execFileSync('C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + process.pid + '").CommandLine'
      ], { encoding: 'utf8', windowsHide: true });
      process.stdout.write(cmd.trim());
    `);
    const result = await new Promise((resolve, reject) => {
      const child = cp.spawn(process.execPath, [`"${probeJs}"`, '/S', '--updated', '--force-run', '/D=C:\\Program Files\\Multi-Hoster-Upload'], {
        argv0: `"${process.execPath}"`,
        windowsVerbatimArguments: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(stdout));
    });
    assert.equal(result.endsWith('/S --updated --force-run /D=C:\\Program Files\\Multi-Hoster-Upload'), true);
    assert.equal(result.includes('"/D='), false);
  }
});

test('McpUpdate.save retries transient EBUSY/EPERM/EACCES rename failures', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-qa-mcpupd-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const transientCodes = ['EBUSY', 'EPERM', 'EACCES'];
  let renameAttempts = 0;
  const mcpUpdate = new McpUpdate({
    directory: tmpDir,
    canUpdate: () => true,
    version: () => '2.1.109',
    renameRetryDelaysMs: [5, 5, 5, 5],
    renameImpl: async (src, dest) => {
      renameAttempts += 1;
      if (renameAttempts <= transientCodes.length) {
        const err = new Error(`Transient ${transientCodes[renameAttempts - 1]}`);
        err.code = transientCodes[renameAttempts - 1];
        throw err;
      }
      return fsp.rename(src, dest);
    }
  });
  await mcpUpdate.load();
  await mcpUpdate.save();
  assert.equal(renameAttempts, 4);
  const saved = JSON.parse(await fsp.readFile(mcpUpdate.file, 'utf8'));
  assert.equal(saved.version, 1);
});

test('upload-diagnostics cleanText redacts socks4/socks5/socks5h credentials', () => {
  const out = cleanText('Proxy failed: socks5://proxyuser:SuperSecretPass99@203.0.113.10:1080 and socks5h://u2:AnotherSecret88@proxy.example:1080 and socks4://u3:Socks4Pass77@1.2.3.4:1080');
  assert.equal(out.includes('SuperSecretPass99'), false);
  assert.equal(out.includes('AnotherSecret88'), false);
  assert.equal(out.includes('Socks4Pass77'), false);
  assert.equal(out.includes('203.0.113.10:1080'), true);
});

test('support-bundle avoids per-host proxy trie bloat on 5,000 proxies while redacting inline and standalone secrets', () => {
  const sharedPass = 'WebshareSharedPass_998877';
  const lines = Array.from({ length: 5000 }, (_, i) => (
    `http://wsuser:${sharedPass}@198.51.${Math.floor(i / 250)}.${(i % 250) + 1}:8080`
  ));
  const config = {
    hosters: {
      'voe.sx': [{ id: 'a1', password: 'HosterPassword_123456' }]
    },
    globalSettings: {
      mega: {
        customProxiesEnc: lines.join('\n')
      }
    }
  };

  const t0 = performance.now();
  const secrets = collectSecretValues(config);
  const redact = compileRedactor(secrets);
  const elapsedMs = performance.now() - t0;

  assert.ok(secrets.length < 20, `Expected deduplicated secret list < 20, got ${secrets.length}`);
  assert.ok(elapsedMs < 150, `Expected fast compile < 150ms, got ${elapsedMs.toFixed(1)}ms`);

  const sample = `Failed http://wsuser:${sharedPass}@198.51.1.2:8080 with standalone ${sharedPass} and HosterPassword_123456`;
  const redacted = redact(sample);
  assert.equal(redacted.includes(sharedPass), false);
  assert.equal(redacted.includes('HosterPassword_123456'), false);
});

test('selectOrphanTmps matches actual unstamped and PID-tagged .tmp files while preserving active PIDs and unrelated files', () => {
  const candidates = [
    'electron-config.json.tmp',
    'electron-config.json.bak.tmp',
    'electron-config.json.99999.tmp',
    'electron-config.json.99999.1700000000000.1.tmp',
    'electron-config.json.bak.99999.1700000000000.2.tmp',
    'electron-config.json.4242.1700000000000.3.tmp',
    'electron-config.json.5555.tmp',
    'electron-history.json.tmp',
    'pending-queue.json.tmp',
    'automation-completions.json.tmp',
    'upload-statistics.json.99999.1700000000000.4.tmp',
    'upload-statistics.json.4242.1700000000000.5.tmp',
    'unrelated.json.tmp',
    'electron-config.json'
  ];

  const selected = selectOrphanTmps(candidates, {
    baseName: 'electron-config.json',
    currentPid: 4242,
    isAlive: pid => pid === 5555
  });

  assert.deepEqual(selected, [
    'electron-config.json.tmp',
    'electron-config.json.bak.tmp',
    'electron-config.json.99999.tmp',
    'electron-config.json.99999.1700000000000.1.tmp',
    'electron-config.json.bak.99999.1700000000000.2.tmp',
    'electron-history.json.tmp',
    'pending-queue.json.tmp',
    'automation-completions.json.tmp',
    'upload-statistics.json.99999.1700000000000.4.tmp'
  ]);
});
