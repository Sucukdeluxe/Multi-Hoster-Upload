'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { MegaSmartProxyManager } = require('../lib/mega-smart-proxy');
const { downloadMegaFileToPath, ivForOffset, closeDirectAgent } = require('../lib/mega-downloader');
const { MegaStageCoordinator } = require('../lib/mega-stage-coordinator');
const UploadManager = require('../lib/upload-manager');
const Semaphore = require('../lib/semaphore');
const Throttle = require('../lib/throttle');
const { createSerializedRunner, createReadySerializedRunner } = require('../lib/serialized-runner');
const { createSourceFileCleanup } = require('../lib/source-file-cleanup');
const { prepareGroups, normalizeFile } = require('../lib/source-cleanup-policy');
const { probeFileHead } = require('../lib/file-probe');
const { maybeRotateLogFile, getRotatedLogPath } = require('../lib/log-rotation');
const { CloudLogSync } = require('../lib/cloud-log-sync');
const { UploadStatistics } = require('../lib/upload-statistics');
const { BackgroundDiskReader } = require('../lib/system-metrics-reader');
const ConfigStore = require('../lib/config-store');

function createTrackedHttpServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    }),
    close: () => new Promise((resolve) => {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.close(() => resolve());
    })
  };
}

function createEncryptedMegaFixture(totalBytes, seed = 3) {
  const fileKey16 = Buffer.alloc(16, seed);
  const nonce8 = Buffer.alloc(8, seed + 5);
  const plain = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) {
    plain[i] = (i * 17 + seed) & 0xff;
  }
  const cipher = crypto.createCipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, 0));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    plain,
    encrypted,
    meta: {
      nodeId: `NODE${seed}`,
      fileName: `mega_${seed}.bin`,
      fileSize: totalBytes,
      sourceKind: 'file',
      fileKey16,
      nonce8
    }
  };
}

function loadUpdaterWithMockedElectron(tempDir) {
  const updaterPath = require.resolve('../lib/updater');
  const originalLoad = Module._load;
  const cached = require.cache[updaterPath];
  delete require.cache[updaterPath];
  Module._load = function mockedLoad(requestName, parent, isMain) {
    if (requestName === 'electron') {
      return {
        app: {
          getVersion: () => '2.1.107',
          getPath: () => tempDir
        }
      };
    }
    return originalLoad.call(this, requestName, parent, isMain);
  };
  try {
    return require(updaterPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[updaterPath] = cached;
    else delete require.cache[updaterPath];
  }
}

async function loadConfigStoreWithMockedSafeStorage(safeStorageImpl) {
  const storePath = require.resolve('../lib/config-store');
  const secretPath = require.resolve('../lib/secret-store');
  const originalLoad = Module._load;
  const cachedStore = require.cache[storePath];
  const cachedSecret = require.cache[secretPath];
  delete require.cache[storePath];
  delete require.cache[secretPath];
  Module._load = function mockedLoad(requestName, parent, isMain) {
    if (requestName === 'electron') {
      return { safeStorage: safeStorageImpl };
    }
    return originalLoad.call(this, requestName, parent, isMain);
  };
  try {
    const mockedSecret = require(secretPath);
    await mockedSecret.encryptField('prime-safe-storage');
    return require(storePath);
  } finally {
    Module._load = originalLoad;
    if (cachedStore) require.cache[storePath] = cachedStore;
    else delete require.cache[storePath];
    if (cachedSecret) require.cache[secretPath] = cachedSecret;
    else delete require.cache[secretPath];
  }
}

test('MegaSmartProxyManager._maybeTriggerPublicFallback enforces single-flight _publicLoadingPromise without fetch storm', async (t) => {
  let fetchHits = 0;
  const server = createTrackedHttpServer((req, res) => {
    fetchHits += 1;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('10.10.0.1:8080\n10.10.0.2:8080\n10.10.0.3:8080\n');
    }, 40);
  });
  const port = await server.listen();
  t.after(() => server.close());

  const manager = new MegaSmartProxyManager({
    usePublicProxyFallback: true
  });
  manager.publicListUrls = [`http://127.0.0.1:${port}/public.txt`];
  t.after(() => manager.close());

  for (let i = 0; i < 25; i += 1) {
    manager._maybeTriggerPublicFallback();
  }
  const inFlight = manager._publicLoadingPromise;
  assert.ok(inFlight instanceof Promise);
  await inFlight;

  assert.equal(fetchHits, 1);
  assert.equal(manager._publicLoadingPromise, null);
  assert.equal(manager.proxies.size, 3);
});

test('MegaSmartProxyManager.openProxyChunkStream releases inFlightCounts on pre-stream throw', async (t) => {
  const manager = new MegaSmartProxyManager({
    rawProxyConfig: 'http://127.0.0.1:1',
    useDefaultProxyLists: false,
    usePublicProxyFallback: false
  });
  t.after(() => manager.close());

  const proxy1 = manager.acquireProxy();
  assert.ok(proxy1);
  assert.equal(manager.inFlightCounts.get(proxy1.key), 1);

  await assert.rejects(() => manager.openProxyChunkStream('not-a-valid-url', proxy1));
  assert.equal(manager.inFlightCounts.get(proxy1.key) || 0, 0);
  assert.equal(manager._activeInFlightTotal, 0);

  const proxy2 = manager.acquireProxy();
  assert.ok(proxy2);
  assert.equal(manager.inFlightCounts.get(proxy2.key), 1);

  await assert.rejects(
    () => manager.openProxyChunkStream('http://127.0.0.1:9/chunk', proxy2, { signal: AbortSignal.abort() })
  );
  assert.equal(manager.inFlightCounts.get(proxy2.key) || 0, 0);
  assert.equal(manager._activeInFlightTotal, 0);
});

test('MegaSmartProxyManager.prewarm does not mass-ban healthy proxies on expired non-auth 403/410 gUrl', async (t) => {
  let responseStatus = 403;
  const mockProxies = [];
  const ports = [];
  for (let i = 0; i < 4; i += 1) {
    const srv = createTrackedHttpServer((req, res) => {
      res.writeHead(responseStatus, { 'Content-Type': 'text/plain' });
      res.end(responseStatus === 403 ? 'Expired download URL' : 'Gone');
    });
    const port = await srv.listen();
    mockProxies.push(srv);
    ports.push(port);
  }
  t.after(async () => {
    for (const srv of mockProxies) await srv.close();
  });

  const manager = new MegaSmartProxyManager({
    rawProxyConfig: ports.map((p) => `http://127.0.0.1:${p}`).join('\n'),
    useDefaultProxyLists: false,
    usePublicProxyFallback: false,
    maxPortsPerIp: 10,
    prewarmCooldownMs: 0
  });
  t.after(() => manager.close());

  const res403 = await manager.prewarm('http://cdn.test/expired-gurl', null, {
    totalBytes: 512 * 1024,
    probeConcurrency: 2
  });
  assert.equal(res403.blocked, 0);
  assert.equal(manager.blockedUntil.size, 0);
  assert.equal(manager.authErrorDetected, false);
  assert.equal(manager._lastPrewarmUrl, null);

  responseStatus = 410;
  const res410 = await manager.prewarm('http://cdn.test/gone-gurl', null, {
    totalBytes: 512 * 1024,
    probeConcurrency: 2
  });
  assert.equal(res410.blocked, 0);
  assert.equal(manager.blockedUntil.size, 0);
  assert.equal(manager.authErrorDetected, false);
});

test('mega-downloader ENOSPC disk write error fails fatally without poisoning proxies', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-enospc-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  t.after(() => closeDirectAgent());

  const fixture = createEncryptedMegaFixture(128 * 1024, 9);
  const destPath = path.join(tmpDir, 'out.bin');
  const partPath = `${destPath}.part`;

  const proxyServer = createTrackedHttpServer((req, res) => {
    const match = /\/(\d+)-(\d+)$/.exec(String(req.url));
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : fixture.encrypted.length - 1;
    const slice = fixture.encrypted.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(slice.length)
    });
    res.end(slice);
  });
  const proxyPort = await proxyServer.listen();
  t.after(() => proxyServer.close());

  const proxyManager = new MegaSmartProxyManager({
    rawProxyConfig: `http://127.0.0.1:${proxyPort}`,
    useDefaultProxyLists: false,
    usePublicProxyFallback: false,
    maxPortsPerIp: 4
  });
  t.after(() => proxyManager.close());

  const originalOpen = fs.promises.open;
  fs.promises.open = async (targetPath, flags, mode) => {
    const realHandle = await originalOpen.call(fs.promises, targetPath, flags, mode);
    if (path.resolve(String(targetPath)) !== path.resolve(partPath)) {
      return realHandle;
    }
    return new Proxy(realHandle, {
      get(target, prop, receiver) {
        if (prop === 'write') {
          return async () => {
            const err = new Error('ENOSPC: no space left on device');
            err.code = 'ENOSPC';
            throw err;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  };
  t.after(() => { fs.promises.open = originalOpen; });

  await assert.rejects(
    () => downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'proxy-swarm',
      proxyManager,
      proxyMaxParallelSlots: 1,
      proxyChunkSizeBytes: fixture.plain.length,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn.local.test/dl/enospc',
        size: fixture.plain.length
      })
    }),
    (err) => {
      assert.equal(err.code, 'ENOSPC');
      assert.equal(err.isDiskWriteError, true);
      return true;
    }
  );

  assert.equal(proxyManager.blockedUntil.size, 0);
  assert.equal(proxyManager.softExcludedUntil.size, 0);
  assert.equal(fs.existsSync(partPath), false);
});

test('MegaStageCoordinator.cleanupBatch removes batchDir cleanly even if download hangs', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-hang-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const coordinator = new MegaStageCoordinator({
    tempRoot: tmpDir,
    batchId: 'hang-batch-01',
    cleanupTimeoutMs: 120
  });

  let resolveFileCreated;
  const fileCreated = new Promise((resolve) => { resolveFileCreated = resolve; });

  coordinator.registerFilePlan('mega://hang-item', { fileName: 'hang.mkv', fileSize: 1024 }, ['byse.sx']);
  const hangingAcquire = coordinator.acquireStagedFile('mega://hang-item', async (destPath) => {
    await fsp.writeFile(`${destPath}.part`, Buffer.from('stuck-partial-data'));
    resolveFileCreated();
    return new Promise(() => {});
  });
  hangingAcquire.catch(() => {});

  await fileCreated;
  assert.equal(fs.existsSync(coordinator.batchDir), true);

  const startedAt = Date.now();
  await coordinator.cleanupBatch();
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1500);
  assert.equal(fs.existsSync(coordinator.batchDir), false);
});

test('UploadManager fast-fails remaining jobs when all accounts failed without hammering dead accounts', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-um-fastfail-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 5; i += 1) {
    const fp = path.join(tmpDir, `clip-${i}.mkv`);
    await fsp.writeFile(fp, Buffer.from(`video-${i}`));
    files.push(fp);
  }

  let uploadCalls = 0;
  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 3 } },
    {},
    { 'byse.sx': [{ id: 'dead-acc-1', enabled: true, authType: 'api', apiKey: 'dead-key' }] },
    {
      prefetchBaseline: async () => new Set(),
      uploadFile: async () => {
        uploadCalls += 1;
        const err = new Error('401 Invalid API key');
        err.accountError = true;
        throw err;
      }
    }
  );

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });

  const tasks = files.map((file, idx) => ({
    jobId: `job-${idx + 1}`,
    hoster: 'byse.sx',
    accountId: 'dead-acc-1',
    authType: 'api',
    apiKey: 'dead-key',
    file
  }));

  await manager.startBatch(tasks);

  assert.equal(uploadCalls, 1);
  assert.ok(summary);
  assert.equal(summary.succeeded, 0);
  assert.equal(summary.failed, 5);
  const fastFailedCount = summary.files
    .flatMap((f) => f.results)
    .filter((r) => r.attempt === 0 && /Alle Accounts für byse\.sx/.test(String(r.error || '')))
    .length;
  assert.equal(fastFailedCount, 4);
});

test('Semaphore enforces double-release guard and O(1) bulk cancel', async () => {
  const sem = new Semaphore(2);
  await sem.acquire();
  assert.equal(sem.active, 1);
  sem.release();
  sem.release();
  sem.release();
  sem.release();
  assert.equal(sem.active, 0);

  await sem.acquire();
  await sem.acquire();
  assert.equal(sem.active, 2);

  const ac = new AbortController();
  const waiters = [];
  for (let i = 0; i < 2000; i += 1) {
    waiters.push(sem.acquire(ac.signal));
  }
  assert.equal(sem.pending, 2000);

  const t0 = performance.now();
  ac.abort();
  const settled = await Promise.allSettled(waiters);
  const elapsedMs = performance.now() - t0;

  assert.equal(sem.pending, 0);
  assert.ok(elapsedMs < 200);
  assert.equal(settled.every((r) => r.status === 'rejected' && r.reason.message === 'Aborted'), true);

  sem.release();
  sem.release();
  assert.equal(sem.active, 0);
  await sem.acquire();
  assert.equal(sem.active, 1);
  sem.release();
});

test('Throttle.updateRate(0) immediately wakes blocked waiters', async () => {
  const throttle = new Throttle(1000, { burstMs: 0 });
  await throttle.consume(5000);

  const waiters = [
    throttle.consume(1000),
    throttle.consume(1000),
    throttle.consume(1000)
  ];

  const t0 = performance.now();
  throttle.updateRate(0);
  await Promise.all(waiters);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 100);
});

test('SerializedRunner.flush() does not re-throw prior handled errors and keeps chain healthy', async () => {
  const runner = createSerializedRunner(async (value) => {
    if (value === 'fail') throw new Error('expected-failure');
    return `ok:${value}`;
  });

  await assert.rejects(() => runner.run('fail'), /expected-failure/);
  await assert.doesNotReject(() => runner.flush());
  assert.equal(await runner.run('after'), 'ok:after');
  await assert.doesNotReject(() => runner.flush());

  const readyRunner = createReadySerializedRunner(async (value) => value * 2);
  const queued = readyRunner.run(21);
  readyRunner.fail(new Error('boot-failed'));
  await assert.rejects(() => queued, /boot-failed/);
  await assert.doesNotReject(() => readyRunner.flush());
});

test('source-file-cleanup and source-cleanup-policy guard empty hosters, pending duplicates, mega-stage paths, concurrent mutex, win32 case-insensitivity, and probeFileHead zero FD leak', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-src-cleanup-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const makeJournal = () => {
    const entries = new Map();
    return {
      async plan(entry) { entries.set(entry.token, entry); },
      async clear(token) { entries.delete(token); }
    };
  };

  const emptyFile = path.join(tmpDir, 'empty-hosters.mkv');
  await fsp.writeFile(emptyFile, Buffer.from('keep-me-1'));
  const auditsEmpty = [];
  const cleanupEmpty = createSourceFileCleanup({
    fs,
    path,
    isEnabled: () => true,
    audit: (ev) => { auditsEmpty.push(ev); return true; },
    journal: makeJournal()
  });
  await cleanupEmpty.registerGroups([{ token: 'tok-empty', file: emptyFile, requiredHosters: [], jobs: [] }]);
  await cleanupEmpty.finishBatch({ historyPersisted: true, queuePersisted: true });
  assert.equal(fs.existsSync(emptyFile), true);
  assert.equal(auditsEmpty.some((a) => a.outcome === 'blocked' && a.trigger === 'no-required-hosters'), true);

  const dupFile = path.join(tmpDir, 'dup-pending.mkv');
  await fsp.writeFile(dupFile, Buffer.from('keep-me-2'));
  const auditsDup = [];
  const cleanupDup = createSourceFileCleanup({
    fs,
    path,
    isEnabled: () => true,
    audit: (ev) => { auditsDup.push(ev); return true; },
    journal: makeJournal()
  });
  await cleanupDup.registerGroups([{
    token: 'tok-dup',
    file: dupFile,
    requiredHosters: ['byse.sx'],
    jobs: [
      { jobId: 'dup-1', hoster: 'byse.sx', status: 'pending' },
      { jobId: 'dup-2', hoster: 'byse.sx', status: 'pending' }
    ]
  }]);
  cleanupDup.settle({ token: 'tok-dup', jobId: 'dup-1', hoster: 'byse.sx', file: dupFile, status: 'done' });
  await cleanupDup.finishBatch({ historyPersisted: true, queuePersisted: true });
  assert.equal(fs.existsSync(dupFile), true);
  assert.equal(auditsDup.some((a) => a.outcome === 'blocked' && a.trigger === 'pending-jobs-remaining'), true);

  const stageDir = path.join(tmpDir, '.mhu-mega-stage', 'batch-1', 'node-1');
  await fsp.mkdir(stageDir, { recursive: true });
  const stageFile = path.join(stageDir, 'staged.mkv');
  await fsp.writeFile(stageFile, Buffer.from('keep-stage-file'));
  const auditsStage = [];
  const cleanupStage = createSourceFileCleanup({
    fs,
    path,
    isEnabled: () => true,
    audit: (ev) => { auditsStage.push(ev); return true; },
    journal: makeJournal()
  });
  await cleanupStage.registerGroups([{
    token: 'tok-stage',
    file: stageFile,
    requiredHosters: ['byse.sx'],
    jobs: [{ jobId: 'st-1', hoster: 'byse.sx', status: 'pending' }]
  }]);
  cleanupStage.settle({ token: 'tok-stage', jobId: 'st-1', hoster: 'byse.sx', file: stageFile, status: 'done' });
  await cleanupStage.finishBatch({ historyPersisted: true, queuePersisted: true });
  assert.equal(fs.existsSync(stageFile), true);
  assert.equal(auditsStage.some((a) => a.outcome === 'blocked' && a.trigger === 'protected-stage-path'), true);

  const raceFile = path.join(tmpDir, 'mutex-race.mkv');
  await fsp.writeFile(raceFile, Buffer.from('keep-until-both'));
  const slowLstatFs = {
    promises: {
      ...fs.promises,
      lstat: async (target) => {
        await new Promise((r) => setTimeout(r, 20));
        return fs.promises.lstat(target);
      }
    }
  };
  const auditsMutex = [];
  const cleanupMutex = createSourceFileCleanup({
    fs: slowLstatFs,
    path,
    isEnabled: () => true,
    audit: (ev) => { auditsMutex.push(ev); return true; },
    journal: makeJournal()
  });
  await Promise.all([
    cleanupMutex.registerGroups([{
      token: 'tok-mutex',
      file: raceFile,
      requiredHosters: ['byse.sx'],
      jobs: [{ jobId: 'm-1', hoster: 'byse.sx', status: 'pending' }]
    }]),
    cleanupMutex.registerGroups([{
      token: 'tok-mutex',
      file: raceFile,
      requiredHosters: ['voe.sx'],
      jobs: [{ jobId: 'm-2', hoster: 'voe.sx', status: 'pending' }]
    }])
  ]);
  cleanupMutex.settle({ token: 'tok-mutex', jobId: 'm-1', hoster: 'byse.sx', file: raceFile, status: 'done' });
  await cleanupMutex.finishBatch({ historyPersisted: true, queuePersisted: true });
  assert.equal(fs.existsSync(raceFile), true);
  assert.equal(auditsMutex.some((a) => a.outcome === 'blocked' && a.hosters.includes('byse.sx') && a.hosters.includes('voe.sx')), true);

  assert.equal(
    normalizeFile('C:\\Watch\\Ep1.mkv', 'win32'),
    normalizeFile('c:\\watch\\ep1.mkv', 'win32')
  );
  const queueJobs = [
    { id: 'w-1', file: 'C:\\Watch\\Ep1.mkv', hoster: 'byse.sx', status: 'queued' },
    { id: 'w-2', file: 'c:\\watch\\ep1.mkv', hoster: 'voe.sx', status: 'queued' }
  ];
  const prepared = prepareGroups(queueJobs, queueJobs, () => 'win32-shared-tok', 'win32');
  assert.equal(prepared.groups.length, 1);
  assert.deepEqual(prepared.groups[0].requiredHosters, ['byse.sx', 'voe.sx']);
  assert.equal(queueJobs[0].sourceCleanupToken, 'win32-shared-tok');
  assert.equal(queueJobs[1].sourceCleanupToken, 'win32-shared-tok');

  for (let i = 0; i < 20; i += 1) {
    const probePath = path.join(tmpDir, `probe-${i}.mkv`);
    await fsp.writeFile(probePath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]));
    const probed = await probeFileHead(probePath);
    assert.equal(probed.ok, true);
    assert.equal(probed.kind, 'matroska');
    assert.equal(probed.isVideoLike, true);
    await fsp.unlink(probePath);
    assert.equal(fs.existsSync(probePath), false);
  }
});

test('maybeRotateLogFile preserves .1..N when live log cannot move and clamps maxBackups >= 1', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-logrot-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const logPath = path.join(tmpDir, 'debug.log');
  const backup1 = getRotatedLogPath(logPath, 1);
  const backup2 = getRotatedLogPath(logPath, 2);
  await fsp.writeFile(logPath, 'A'.repeat(200));
  await fsp.writeFile(backup1, 'backup-1-content');
  await fsp.writeFile(backup2, 'backup-2-content');

  const originalRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(String(from)) === path.resolve(logPath)) {
      const err = new Error('EBUSY: resource busy or locked');
      err.code = 'EBUSY';
      throw err;
    }
    return originalRenameSync.call(fs, from, to);
  };
  try {
    const rotated = maybeRotateLogFile(logPath, 50, 3);
    assert.equal(rotated, false);
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.equal(await fsp.readFile(backup1, 'utf8'), 'backup-1-content');
  assert.equal(await fsp.readFile(backup2, 'utf8'), 'backup-2-content');

  const clampLog = path.join(tmpDir, 'clamp.log');
  await fsp.writeFile(clampLog, 'B'.repeat(200));
  assert.equal(maybeRotateLogFile(clampLog, 50, 0), true);
  assert.equal(await fsp.readFile(getRotatedLogPath(clampLog, 1), 'utf8'), 'B'.repeat(200));

  await fsp.writeFile(clampLog, 'C'.repeat(200));
  assert.equal(maybeRotateLogFile(clampLog, 50, -5), true);
  assert.equal(await fsp.readFile(getRotatedLogPath(clampLog, 1), 'utf8'), 'C'.repeat(200));
});

test('CloudLogSync quarantines corrupt <uuid>.json files without bricking initialization', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cloudsync-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const validId = '11111111-1111-4111-8111-111111111111';
  const badJsonId = '22222222-2222-4222-8222-222222222222';
  const badSchemaId = '33333333-3333-4333-8333-333333333333';
  const validSourceHash = crypto.createHash('sha256').update('valid-source').digest('hex');

  await fsp.writeFile(path.join(tmpDir, `${validId}.json`), JSON.stringify({
    id: validId,
    accountId: 'acc_1',
    folderId: 'folder_1',
    source: validSourceHash,
    filename: 'upload-log.txt',
    content: 'line1\n',
    contentHash: crypto.createHash('sha256').update('line1\n').digest('hex'),
    remoteId: null,
    syncedHash: null,
    lastSyncedAt: 0,
    createdAt: 1000
  }));
  await fsp.writeFile(path.join(tmpDir, `${badJsonId}.json`), '{broken-json');
  await fsp.writeFile(path.join(tmpDir, `${badSchemaId}.json`), JSON.stringify({ id: 'wrong-id' }));

  const sync = new CloudLogSync({
    directory: tmpDir,
    loadSettings: () => ({ enabled: false }),
    saveSettings: async () => {}
  });
  await sync.initialize();

  assert.equal(sync.documents.size, 1);
  assert.equal(sync.documents.has(validId), true);
  assert.equal(sync.errorCode, 'LOCAL_STATE_RECOVERED');

  const files = await fsp.readdir(tmpDir);
  assert.equal(files.includes(`${badJsonId}.json`), false);
  assert.equal(files.includes(`${badSchemaId}.json`), false);
  assert.equal(files.filter((f) => f.startsWith(`${badJsonId}.json.corrupt.`)).length, 1);
  assert.equal(files.filter((f) => f.startsWith(`${badSchemaId}.json.corrupt.`)).length, 1);
});

test('UploadStatistics repairs primary on .bak recovery and self-heals dual corruption from history', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stats-heal-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const nowMs = Date.UTC(2026, 11, 13, 6, 0, 0);
  const statsPath1 = path.join(tmpDir, 'stats-bak.json');
  const validState = {
    version: 1,
    startedAt: nowMs - 10_000,
    historyImported: false,
    total: {
      bytes: 4096,
      trackedBytes: 4096,
      completed: 7,
      failed: 0,
      activeMs: 1000,
      providers: { 'byse.sx': { bytes: 4096, completed: 7, failed: 0 } }
    },
    days: {},
    minutes: {}
  };
  await fsp.writeFile(statsPath1, '{corrupt-primary');
  await fsp.writeFile(`${statsPath1}.bak`, JSON.stringify(validState));

  const stats1 = new UploadStatistics(statsPath1, { now: () => nowMs });
  await stats1.init([]);
  assert.equal(stats1.snapshot('all').completed, 7);
  assert.equal(stats1.error, '');
  const repairedPrimary = JSON.parse(await fsp.readFile(statsPath1, 'utf8'));
  assert.equal(repairedPrimary.total.completed, 7);

  const statsPath2 = path.join(tmpDir, 'stats-dual.json');
  await fsp.writeFile(statsPath2, '{corrupt-primary');
  await fsp.writeFile(`${statsPath2}.bak`, '{corrupt-backup');

  const stats2 = new UploadStatistics(statsPath2, { now: () => nowMs });
  await stats2.init([
    {
      timestamp: new Date(nowMs - 60_000).toISOString(),
      files: [{ size: 2048, results: [{ hoster: 'byse.sx', status: 'done' }] }]
    }
  ]);

  assert.equal(stats2.snapshot('all').completed, 1);
  assert.equal(stats2.snapshot('all').bytes, 2048);
  assert.match(stats2.error, /beschädigt/);
  const rebuiltOnDisk = JSON.parse(await fsp.readFile(statsPath2, 'utf8'));
  assert.equal(rebuiltOnDisk.total.completed, 1);
  const dirFiles = await fsp.readdir(tmpDir);
  assert.ok(dirFiles.some((f) => f.startsWith('stats-dual.json.corrupt.')));
  assert.ok(dirFiles.some((f) => f.startsWith('stats-dual.json.bak.corrupt.')));
});

test('BackgroundDiskReader clears pending after timeout instead of staying permanently STORAGE_QUERY_BUSY', async (t) => {
  let workerCount = 0;
  let terminatedCount = 0;

  const reader = new BackgroundDiskReader({
    timeoutMs: 40,
    createWorker: () => {
      workerCount += 1;
      const currentWorker = workerCount;
      const emitter = new EventEmitter();
      emitter.ref = () => {};
      emitter.unref = () => {};
      emitter.terminate = () => {
        terminatedCount += 1;
        return Promise.resolve(0);
      };
      emitter.postMessage = (msg) => {
        if (currentWorker === 1) return;
        if (msg.type === 'read') {
          setImmediate(() => {
            emitter.emit('message', { id: msg.id, value: { diskBusyPct: 12 } });
          });
        }
      };
      return emitter;
    }
  });
  t.after(() => reader.dispose());

  await assert.rejects(() => reader.read(), /STORAGE_QUERY_TIMEOUT/);
  assert.equal(reader.pending, null);
  assert.equal(terminatedCount, 1);

  const recovered = await reader.read();
  assert.deepEqual(recovered, { diskBusyPct: 12 });
  assert.equal(workerCount, 2);
});

test('ConfigStore._atomicWrite refuses to overwrite .bak with corrupt primary JSON and recovers from .bak on SECRET_STORE_DECRYPT_FAILED', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cfgstore-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const fakeApp = { isPackaged: true, getPath: () => tmpDir };
  const store = new ConfigStore(fakeApp);

  const goodBackup = {
    hosters: { 'byse.sx': [{ id: 'bak-acc-1', enabled: true, authType: 'api', apiKey: 'plain-key-ok' }] },
    hosterSettings: {},
    globalSettings: { language: 'de' },
    history: [],
    rotationCursors: {}
  };
  await fsp.writeFile(`${store.filePath}.bak`, JSON.stringify(goodBackup, null, 2));
  await fsp.writeFile(store.filePath, '{corrupt-primary-json');

  await store._atomicWrite(JSON.stringify({
    hosters: {},
    hosterSettings: {},
    globalSettings: { language: 'en' },
    history: [],
    rotationCursors: {}
  }));

  const bakAfter = JSON.parse(await fsp.readFile(`${store.filePath}.bak`, 'utf8'));
  assert.equal(bakAfter.hosters['byse.sx'][0].id, 'bak-acc-1');
  const primaryAfter = JSON.parse(await fsp.readFile(store.filePath, 'utf8'));
  assert.equal(primaryAfter.globalSettings.language, 'en');

  const tmpDir2 = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cfgstore-dec-'));
  t.after(() => fsp.rm(tmpDir2, { recursive: true, force: true }));

  const MockConfigStore = await loadConfigStoreWithMockedSafeStorage({
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decryptStringAsync: async (buf) => {
      const text = Buffer.from(buf).toString('utf8');
      if (!text.startsWith('ENC:')) throw new Error('DPAPI decrypt failed');
      return { result: text.slice(4), shouldReEncrypt: false };
    }
  });

  const recoverStore = new MockConfigStore({ isPackaged: true, getPath: () => tmpDir2 });
  const badEncPrimary = {
    hosters: {
      'byse.sx': [{
        id: 'primary-corrupt-cred',
        enabled: true,
        authType: 'api',
        apiKey: `enc:v1:${Buffer.from('BAD_CIPHERTEXT', 'utf8').toString('base64')}`
      }]
    },
    hosterSettings: {},
    globalSettings: {},
    history: [],
    rotationCursors: {}
  };
  const validEncBackup = {
    hosters: {
      'byse.sx': [{
        id: 'backup-valid-cred',
        enabled: true,
        authType: 'api',
        apiKey: `enc:v1:${Buffer.from('ENC:recovered-secret-key', 'utf8').toString('base64')}`
      }]
    },
    hosterSettings: {},
    globalSettings: {},
    history: [],
    rotationCursors: {}
  };
  await fsp.writeFile(recoverStore.filePath, JSON.stringify(badEncPrimary));
  await fsp.writeFile(`${recoverStore.filePath}.bak`, JSON.stringify(validEncBackup));

  await recoverStore.init();
  const loaded = recoverStore.load();
  assert.equal(loaded.hosters['byse.sx'][0].id, 'backup-valid-cred');
  assert.equal(loaded.hosters['byse.sx'][0].apiKey, 'recovered-secret-key');
});

test('updater.parseLatestYml respects external AbortSignal and internal timeout cleanly', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upd-abort-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const updater = loadUpdaterWithMockedElectron(tmpDir);

  let preAbortedCalls = 0;
  await assert.rejects(
    () => updater.parseLatestYml(
      'http://127.0.0.1/latest.yml',
      {},
      async () => { preAbortedCalls += 1; },
      { signal: AbortSignal.abort() }
    ),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(preAbortedCalls, 0);

  const extAbort = new AbortController();
  const inFlightPromise = updater.parseLatestYml(
    'http://127.0.0.1/latest.yml',
    {},
    async (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    }),
    { signal: extAbort.signal }
  );
  setTimeout(() => extAbort.abort(), 20);
  await assert.rejects(() => inFlightPromise, (err) => err && err.name === 'AbortError');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeoutPromise = updater.parseLatestYml(
    'http://127.0.0.1/latest.yml',
    {},
    async (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('Timed out');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    })
  );
  t.mock.timers.tick(15_001);
  await assert.rejects(() => timeoutPromise, /Zeitüberschreitung/);
});

test('CloudLogSync _configure() and start() auto-schedule pre-existing pending documents', async (t) => {
  const createFixtureDir = async (prefix, docId, text) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const sourceHash = crypto.createHash('sha256').update(`src-${docId}`).digest('hex');
    const contentHash = crypto.createHash('sha256').update(text).digest('hex');
    await fsp.writeFile(path.join(dir, `${docId}.json`), JSON.stringify({
      id: docId,
      accountId: 'acc_auto',
      folderId: 'fld_auto',
      source: sourceHash,
      filename: 'pending-upload.txt',
      content: text,
      contentHash,
      remoteId: null,
      syncedHash: null,
      lastSyncedAt: 0,
      createdAt: 1000
    }));
    return { dir, contentHash };
  };

  const makeMockApi = (writes) => {
    let seq = 0;
    return {
      async identify() {
        return { accountId: 'acc_auto', folderName: 'logs', ip: '198.51.100.10' };
      },
      async ensureFolder() {
        return 'fld_auto';
      },
      async createFile(_folderId, filename) {
        seq += 1;
        return `rem_${seq}_${filename.startsWith('fileuploader-connection') ? 'probe' : 'doc'}`;
      },
      async writeFile(remoteId, content) {
        writes.push({ remoteId, content });
      },
      async readFile() {
        return { content: '' };
      }
    };
  };

  const waitUntil = async (predicate, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.fail('Timed out waiting for scheduled CloudLogSync flush');
  };

  const docId1 = '44444444-4444-4444-8444-444444444444';
  const fix1 = await createFixtureDir('mhu-cloudsync-cfg-', docId1, 'pending-via-configure\n');
  const writes1 = [];
  let saved1 = { enabled: false };
  const sync1 = new CloudLogSync({
    directory: fix1.dir,
    delayMs: 10,
    loadSettings: () => saved1,
    saveSettings: async (next) => { saved1 = { ...saved1, ...next }; },
    apiFactory: () => makeMockApi(writes1)
  });
  t.after(() => sync1.close());

  await sync1.configure({ apiKey: 'cd_test_configure_key', enabled: true });
  await waitUntil(() => sync1.documents.get(docId1)?.syncedHash === fix1.contentHash);
  assert.equal(writes1.some((w) => w.content === 'pending-via-configure\n'), true);

  const docId2 = '55555555-5555-4555-8555-555555555555';
  const fix2 = await createFixtureDir('mhu-cloudsync-start-', docId2, 'pending-via-start\n');
  const writes2 = [];
  let saved2 = { enabled: true, apiKey: 'cd_test_start_key' };
  const sync2 = new CloudLogSync({
    directory: fix2.dir,
    delayMs: 10,
    loadSettings: () => saved2,
    saveSettings: async (next) => { saved2 = { ...saved2, ...next }; },
    apiFactory: () => makeMockApi(writes2)
  });
  t.after(() => sync2.close());

  await sync2.start();
  await waitUntil(() => sync2.documents.get(docId2)?.syncedHash === fix2.contentHash);
  assert.equal(writes2.some((w) => w.content === 'pending-via-start\n'), true);
});

test('ConfigStore raw-byte splice appendHistory roundtrips cleanly and _loadImpl falls back to .bak on non-object JSON', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cfgstore-v108-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const store = new ConfigStore({ isPackaged: true, getPath: () => tmpDir });
  await store.init();
  assert.equal(store._historyMigrated, true);

  const entry1 = { id: 'h-1', timestamp: '2026-12-13T10:00:00.000Z', files: [{ name: 'clip-1.mkv' }] };
  const entry2 = { id: 'h-2', timestamp: '2026-12-13T10:01:00.000Z', files: [{ name: 'Straße & Über-Äpfel.mkv' }] };
  const entry3 = { id: 'h-3', timestamp: '2026-12-13T10:02:00.000Z', files: [{ name: 'final.mp4' }] };

  await store.appendHistory(entry1);
  await store.appendHistory(entry2);
  await store.appendHistory(entry3);

  const rawHistory = JSON.parse(await fsp.readFile(store.historyPath, 'utf8'));
  assert.deepEqual(rawHistory, [entry1, entry2, entry3]);
  assert.deepEqual(await store.loadHistory(), [entry1, entry2, entry3]);

  await fsp.writeFile(store.historyPath, '  [  ]  \n', 'utf8');
  await store.appendHistory(entry1);
  await store.appendHistory(entry2);
  assert.deepEqual(JSON.parse(await fsp.readFile(store.historyPath, 'utf8')), [entry1, entry2]);

  const tmpDir2 = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cfgstore-nonobj-'));
  t.after(() => fsp.rm(tmpDir2, { recursive: true, force: true }));

  const validBak = {
    hosters: { 'byse.sx': [{ id: 'bak-id-1', enabled: true, authType: 'api', apiKey: 'bak-key-1' }] },
    hosterSettings: {},
    globalSettings: { language: 'en' },
    history: [],
    rotationCursors: {}
  };

  for (const badPayload of ['null', '[]', '"string-only"', '42']) {
    const store2 = new ConfigStore({ isPackaged: true, getPath: () => tmpDir2 });
    await fsp.writeFile(store2.filePath, badPayload, 'utf8');
    await fsp.writeFile(`${store2.filePath}.bak`, JSON.stringify(validBak), 'utf8');
    const loaded = store2.load();
    assert.equal(loaded.globalSettings.language, 'en');
    assert.equal(loaded.hosters['byse.sx'][0].id, 'bak-id-1');
  }
});

test('log-rotation preserves .3 backup when .1 is locked during staging', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-logrot-lock1-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const logPath = path.join(tmpDir, 'app.log');
  const b1 = getRotatedLogPath(logPath, 1);
  const b2 = getRotatedLogPath(logPath, 2);
  const b3 = getRotatedLogPath(logPath, 3);

  await fsp.writeFile(logPath, 'L'.repeat(200));
  await fsp.writeFile(b1, 'backup-one');
  await fsp.writeFile(b2, 'backup-two');
  await fsp.writeFile(b3, 'backup-three');

  const originalRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(String(from)) === path.resolve(b1)) {
      const err = new Error('EBUSY: .1 locked');
      err.code = 'EBUSY';
      throw err;
    }
    return originalRenameSync.call(fs, from, to);
  };
  try {
    assert.equal(maybeRotateLogFile(logPath, 50, 3), false);
  } finally {
    fs.renameSync = originalRenameSync;
  }

  assert.equal(await fsp.readFile(logPath, 'utf8'), 'L'.repeat(200));
  assert.equal(await fsp.readFile(b1, 'utf8'), 'backup-one');
  assert.equal(await fsp.readFile(b2, 'utf8'), 'backup-two');
  assert.equal(await fsp.readFile(b3, 'utf8'), 'backup-three');
});

test('SourceFileCleanup restores file on mid-rename TOCTOU lease activation', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-toctou-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const sourcePath = path.join(tmpDir, 'episode.mkv');
  await fsp.writeFile(sourcePath, Buffer.from('original-video-bytes'));

  let cleanupRef = null;
  let injectedLease = false;
  const wrappedFs = {
    promises: {
      ...fs.promises,
      rename: async (from, to) => {
        await fs.promises.rename(from, to);
        if (!injectedLease && path.resolve(String(from)) === path.resolve(sourcePath)) {
          injectedLease = true;
          await cleanupRef.registerGroups([{
            token: 'tok-concurrent',
            file: sourcePath,
            requiredHosters: ['voe.sx'],
            jobs: [{ jobId: 'j-2', hoster: 'voe.sx', status: 'pending' }]
          }]);
        }
      }
    }
  };

  const journalEntries = new Map();
  const audits = [];
  const cleanup = createSourceFileCleanup({
    fs: wrappedFs,
    path,
    isEnabled: () => true,
    audit: (ev) => { audits.push(ev); return true; },
    journal: {
      async plan(entry) { journalEntries.set(entry.token, entry); },
      async clear(token) { journalEntries.delete(token); }
    }
  });
  cleanupRef = cleanup;

  await cleanup.registerGroups([{
    token: 'tok-toctou',
    file: sourcePath,
    requiredHosters: ['byse.sx'],
    jobs: [{ jobId: 'j-1', hoster: 'byse.sx', status: 'pending' }]
  }]);
  cleanup.settle({ token: 'tok-toctou', jobId: 'j-1', hoster: 'byse.sx', file: sourcePath, status: 'done' });
  await cleanup.finishBatch({ historyPersisted: true, queuePersisted: true });

  assert.equal(injectedLease, true);
  assert.equal(fs.existsSync(sourcePath), true);
  assert.equal(await fsp.readFile(sourcePath, 'utf8'), 'original-video-bytes');
  assert.equal(journalEntries.size, 0);
  assert.equal(audits.some((a) => a.outcome === 'blocked' && a.trigger === 'active-source-lease'), true);
});

test('MegaSmartProxy supports private gateway >64 ports, O(1) cached getStats, and sibling-abort non-ban', async (t) => {
  const gatewayLines = [];
  for (let p = 10001; p <= 10100; p += 1) {
    gatewayLines.push(`http://10.20.30.40:${p}`);
  }
  const gwManager = new MegaSmartProxyManager({
    rawProxyConfig: gatewayLines.join('\n'),
    useDefaultProxyLists: false,
    usePublicProxyFallback: false
  });
  t.after(() => gwManager.close());

  assert.equal(gwManager.proxies.size, 100);
  const firstKey = Array.from(gwManager.proxies.keys())[0];
  gwManager.markSuccess(firstKey, { bytes: 50 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 40 });
  const snap1 = gwManager.getStats();
  const snap2 = gwManager.getStats();
  assert.equal(snap1, snap2);
  assert.equal(snap1.total, 100);
  assert.equal(snap1.verifiedHealthy, 1);
  assert.ok(snap1.aggregateBps > 0);

  gwManager.blockProxy(firstKey, 'http_509');
  const snap3 = gwManager.getStats();
  assert.notEqual(snap3, snap1);
  assert.equal(snap3.blocked, 1);
  assert.equal(snap3.banned509, 1);
  assert.equal(snap3.verifiedHealthy, 0);

  let resolveHeldArrived;
  const heldArrived = new Promise((resolve) => { resolveHeldArrived = resolve; });
  let resolveSiblingRelease;
  const siblingRelease = new Promise((resolve) => { resolveSiblingRelease = resolve; });
  const heldResList = [];

  const proxyServer = createTrackedHttpServer((req, res) => {
    const reqUrl = String(req.url || '');
    if (reqUrl.includes('/slow-abort')) {
      heldResList.push(res);
      resolveHeldArrived();
      return;
    }
    if (reqUrl.includes('/sibling-ok')) {
      siblingRelease.then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '10' });
          res.end('SIBLING_OK');
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const proxyPort = await proxyServer.listen();
  t.after(() => proxyServer.close());
  t.after(() => {
    for (const r of heldResList) {
      try { r.destroy(); } catch {}
    }
  });

  const sibManager = new MegaSmartProxyManager({
    rawProxyConfig: `http://127.0.0.1:${proxyPort}`,
    useDefaultProxyLists: false,
    usePublicProxyFallback: false,
    maxInFlightPerProxy: 2
  });
  t.after(() => sibManager.close());

  const p1 = sibManager.acquireProxy();
  const p2 = sibManager.acquireProxy();
  assert.ok(p1 && p2);
  assert.equal(p1.key, p2.key);
  assert.equal(sibManager.inFlightCounts.get(p1.key), 2);

  const ac1 = new AbortController();
  const req1Promise = sibManager.openProxyChunkStream('http://cdn.test/slow-abort', p1, { signal: ac1.signal });
  const req2Promise = sibManager.openProxyChunkStream('http://cdn.test/sibling-ok', p2);

  await heldArrived;
  await new Promise((r) => setTimeout(r, 25));
  ac1.abort();

  await assert.rejects(() => req1Promise, (err) => err && (err.name === 'AbortError' || /abort/i.test(String(err.message))));
  resolveSiblingRelease();

  const res2 = await req2Promise;
  const chunks = [];
  for await (const chunk of res2.body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  res2.release(true);

  assert.equal(Buffer.concat(chunks).toString('utf8'), 'SIBLING_OK');
  assert.equal(sibManager.blockedUntil.size, 0);
  assert.equal(sibManager.softExcludedUntil.size, 0);
  assert.equal(sibManager.inFlightCounts.get(p1.key) || 0, 0);
});
