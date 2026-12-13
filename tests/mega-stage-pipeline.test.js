'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  MegaStageCoordinator,
  DEFAULT_MAX_CONCURRENT_FILES,
  DEFAULT_MAX_DISK_BYTES,
  DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS
} = require('../lib/mega-stage-coordinator');
const ConfigStore = require('../lib/config-store');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Condition timed out');
}

test('MegaStageCoordinator defaults and 12-file stage buffer decoupled from maxActiveMegaDownloads=2', async (t) => {
  assert.equal(DEFAULT_MAX_CONCURRENT_FILES, 12);
  assert.equal(DEFAULT_MAX_DISK_BYTES, 80 * 1024 ** 3);
  assert.equal(DEFAULT_MAX_ACTIVE_MEGA_DOWNLOADS, 2);

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-decoupled-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-decoupled'
  });

  assert.equal(coordinator.maxConcurrentFiles, 12);
  assert.equal(coordinator.maxDiskBytes, 80 * 1024 ** 3);
  assert.equal(coordinator.maxActiveMegaDownloads, 2);

  let currentDownloads = 0;
  let peakDownloads = 0;
  const observedSuggestions = [];

  for (let i = 1; i <= 12; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/F${i}`,
      { nodeId: `F${i}`, fileName: `ep-${i}.mkv`, fileSize: 256 },
      ['voe.sx', 'byse.sx']
    );
  }

  const acquireAll = Array.from({ length: 12 }, (_, idx) => {
    const i = idx + 1;
    return coordinator.acquireStagedFile(`mega://file/F${i}`, async (destPath, ctx) => {
      currentDownloads += 1;
      peakDownloads = Math.max(peakDownloads, currentDownloads);
      observedSuggestions.push(ctx.suggestedDirectConcurrency);
      await new Promise(resolve => setTimeout(resolve, 15));
      await fsp.writeFile(destPath, Buffer.alloc(256, 0x41));
      currentDownloads -= 1;
      return { filePath: destPath, fileSize: 256, fileName: `ep-${i}.mkv` };
    });
  });

  const results = await Promise.all(acquireAll);
  assert.equal(results.length, 12);
  assert.equal(peakDownloads, 2);
  assert.ok(observedSuggestions.every(n => n === 8 || n === 6));

  const stats = coordinator.getStats();
  assert.equal(stats.activeFiles, 12);
  assert.equal(stats.stagedFiles, 12);
  assert.equal(stats.readyFiles, 12);
  assert.equal(stats.activeDownloads, 0);
  assert.equal(stats.maxActiveDownloads, 2);

  for (let i = 1; i <= 12; i += 1) {
    const ready = coordinator.getStagedIfReady(`mega://file/F${i}`);
    assert.ok(ready);
    assert.equal(ready.fileSize, 256);
    assert.equal(fs.existsSync(ready.filePath), true);
  }

  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator suggestedDirectConcurrency scales 1->8, 2->6, 3+->4', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-conc-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-conc',
    maxConcurrentFiles: 6,
    maxActiveMegaDownloads: 4
  });

  const singleSuggestion = [];
  coordinator.registerFilePlan('mega://file/S1', { nodeId: 'S1', fileName: 's1.bin', fileSize: 64 }, ['voe.sx']);
  await coordinator.acquireStagedFile('mega://file/S1', async (destPath, ctx) => {
    singleSuggestion.push(ctx.suggestedDirectConcurrency);
    await fsp.writeFile(destPath, Buffer.alloc(64, 1));
    return { filePath: destPath, fileSize: 64, fileName: 's1.bin' };
  });
  assert.deepEqual(singleSuggestion, [8]);

  const g1 = createDeferred();
  const g2 = createDeferred();
  const g3 = createDeferred();
  const seenMulti = [];
  const started = [];

  for (const id of ['M1', 'M2', 'M3']) {
    coordinator.registerFilePlan(`mega://file/${id}`, { nodeId: id, fileName: `${id}.bin`, fileSize: 64 }, ['voe.sx']);
  }

  const p1 = coordinator.acquireStagedFile('mega://file/M1', async (destPath, ctx) => {
    started.push('M1');
    seenMulti.push(ctx.suggestedDirectConcurrency);
    await g1.promise;
    await fsp.writeFile(destPath, Buffer.alloc(64, 1));
    return { filePath: destPath, fileSize: 64, fileName: 'M1.bin' };
  });
  const p2 = coordinator.acquireStagedFile('mega://file/M2', async (destPath, ctx) => {
    started.push('M2');
    seenMulti.push(ctx.suggestedDirectConcurrency);
    await g2.promise;
    await fsp.writeFile(destPath, Buffer.alloc(64, 1));
    return { filePath: destPath, fileSize: 64, fileName: 'M2.bin' };
  });
  const p3 = coordinator.acquireStagedFile('mega://file/M3', async (destPath, ctx) => {
    started.push('M3');
    seenMulti.push(ctx.suggestedDirectConcurrency);
    await g3.promise;
    await fsp.writeFile(destPath, Buffer.alloc(64, 1));
    return { filePath: destPath, fileSize: 64, fileName: 'M3.bin' };
  });

  await waitForCondition(() => started.length === 3);
  assert.ok(seenMulti.includes(4));
  const totalSockets = seenMulti.reduce((sum, val) => sum + val, 0);
  assert.ok(totalSockets <= 16);

  g1.resolve();
  g2.resolve();
  g3.resolve();
  await Promise.all([p1, p2, p3]);
  await coordinator.cleanupBatch();
});

test('Proactive background prefetching fills stage buffer and getStagedIfReady returns instantly', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-prefetch-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-prefetch',
    maxConcurrentFiles: 3,
    maxActiveMegaDownloads: 2
  });

  let active = 0;
  let peakActive = 0;
  const factoryCalls = [];

  for (let i = 1; i <= 5; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/P${i}`,
      { nodeId: `P${i}`, fileName: `prefetch-${i}.mkv`, fileSize: 128 },
      ['byse.sx']
    );
  }

  coordinator.setDownloadFactory(async (meta, opts) => {
    active += 1;
    peakActive = Math.max(peakActive, active);
    factoryCalls.push({ nodeId: meta.nodeId, canonicalKey: opts.canonicalKey, suggested: opts.suggestedDirectConcurrency });
    await new Promise(resolve => setTimeout(resolve, 15));
    await fsp.writeFile(opts.destPath, Buffer.from(`payload-${meta.nodeId}`));
    active -= 1;
    return { filePath: opts.filePath, fileSize: 10, fileName: meta.fileName };
  });

  const initialStarted = coordinator.kickPrefetch();
  assert.equal(initialStarted, 2);

  await waitForCondition(() => coordinator.getStats().readyFiles === 3);
  assert.equal(peakActive, 2);
  assert.equal(coordinator.getStats().activeDownloads, 0);
  assert.equal(coordinator.getStats().prefetchedFiles, 3);
  assert.equal(coordinator.getStagedIfReady('mega://file/P1')?.fileName, 'prefetch-1.mkv');
  assert.equal(coordinator.getStagedIfReady('mega://file/P2')?.fileName, 'prefetch-2.mkv');
  assert.equal(coordinator.getStagedIfReady('mega://file/P3')?.fileName, 'prefetch-3.mkv');
  assert.equal(coordinator.getStagedIfReady('mega://file/P4'), null);

  await coordinator.releaseHoster('mega://file/P1', 'byse.sx');
  await waitForCondition(() => coordinator.getStagedIfReady('mega://file/P4') !== null);
  assert.equal(coordinator.getStats().readyFiles, 3);
  assert.equal(coordinator.getStats().prefetchedFiles, 4);

  await coordinator.releaseHoster('mega://file/P2', 'byse.sx');
  await waitForCondition(() => coordinator.getStagedIfReady('mega://file/P5') !== null);
  assert.equal(coordinator.getStats().prefetchedFiles, 5);
  assert.equal(factoryCalls.length, 5);

  await coordinator.cleanupBatch();
});

test('Demand callers get download priority over background prefetches and caller abort preserves shared download', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-prio-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-prio',
    maxConcurrentFiles: 5,
    maxActiveMegaDownloads: 1
  });

  const file1Gate = createDeferred();
  const file1Started = createDeferred();
  const downloadOrder = [];

  coordinator.registerFilePlan('mega://file/A1', { nodeId: 'A1', fileName: 'a1.mkv', fileSize: 64 }, ['voe.sx', 'byse.sx']);
  coordinator.registerFilePlan('mega://file/A2', { nodeId: 'A2', fileName: 'a2.mkv', fileSize: 64 }, ['voe.sx']);
  coordinator.registerFilePlan('mega://file/A3', { nodeId: 'A3', fileName: 'a3.mkv', fileSize: 64 }, ['voe.sx']);

  const abortCtl = new AbortController();
  const a1Caller1 = coordinator.acquireStagedFile('mega://file/A1', async (destPath) => {
    downloadOrder.push('A1');
    file1Started.resolve();
    await file1Gate.promise;
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x55));
    return { filePath: destPath, fileSize: 64, fileName: 'a1.mkv' };
  }, { signal: abortCtl.signal });

  await file1Started.promise;

  abortCtl.abort();
  await assert.rejects(a1Caller1, err => err && err.name === 'AbortError');
  const a1Entry = coordinator._plans.get('mega://file/A1');
  assert.equal(a1Entry.downloadAbortController.signal.aborted, false);

  const a2Waiter = coordinator._acquireDownloadSlot(coordinator._plans.get('mega://file/A2'), null).then(() => {
    downloadOrder.push('A2-prefetch');
    coordinator._releaseDownloadSlot();
  });

  const a3Promise = coordinator.acquireStagedFile('mega://file/A3', async (destPath) => {
    downloadOrder.push('A3-demand');
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x66));
    return { filePath: destPath, fileSize: 64, fileName: 'a3.mkv' };
  });

  await waitForCondition(() => coordinator._downloadWaiters.length === 2);

  file1Gate.resolve();
  const a3Res = await a3Promise;
  await a2Waiter;

  assert.equal(a3Res.fileName, 'a3.mkv');
  assert.deepEqual(downloadOrder, ['A1', 'A3-demand', 'A2-prefetch']);
  assert.ok(coordinator.getStagedIfReady('mega://file/A1'));

  const adHocStarted = createDeferred();
  let adHocSignalAborted = false;
  const adHocCtl = new AbortController();
  const adHocPromise = coordinator.acquireStagedFile('mega://file/ADHOC', async (_destPath, ctx) => {
    adHocStarted.resolve();
    await new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => {
        adHocSignalAborted = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
  }, { signal: adHocCtl.signal, meta: { nodeId: 'ADHOC', fileName: 'adhoc.mkv', fileSize: 64 } });

  await adHocStarted.promise;
  adHocCtl.abort();
  await assert.rejects(adHocPromise, err => err && err.name === 'AbortError');
  await waitForCondition(() => adHocSignalAborted === true);

  await coordinator.cleanupBatch();
});

test('Bounded disk HoL skip allows up to 2 smaller files past a huge disk-blocked file without starving it', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-hol-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-hol',
    maxConcurrentFiles: 4,
    maxDiskBytes: 1000,
    maxActiveMegaDownloads: 4
  });

  const acquiredOrder = [];

  coordinator.registerFilePlan('mega://file/HOLD', { nodeId: 'HOLD', fileName: 'hold.bin', fileSize: 600 }, ['byse.sx']);
  await coordinator.acquireStagedFile('mega://file/HOLD', async (destPath) => {
    acquiredOrder.push('HOLD');
    await fsp.writeFile(destPath, Buffer.alloc(600, 1));
    return { filePath: destPath, fileSize: 600, fileName: 'hold.bin' };
  });

  coordinator.registerFilePlan('mega://file/HUGE', { nodeId: 'HUGE', fileName: 'huge.bin', fileSize: 700 }, ['byse.sx']);
  coordinator.registerFilePlan('mega://file/SM1', { nodeId: 'SM1', fileName: 'sm1.bin', fileSize: 100 }, ['byse.sx']);
  coordinator.registerFilePlan('mega://file/SM2', { nodeId: 'SM2', fileName: 'sm2.bin', fileSize: 100 }, ['byse.sx']);
  coordinator.registerFilePlan('mega://file/SM3', { nodeId: 'SM3', fileName: 'sm3.bin', fileSize: 150 }, ['byse.sx']);

  const runSimple = (key, label, size) => coordinator.acquireStagedFile(key, async (destPath) => {
    acquiredOrder.push(label);
    await fsp.writeFile(destPath, Buffer.alloc(size, 2));
    return { filePath: destPath, fileSize: size, fileName: `${label}.bin` };
  });

  const pHuge = runSimple('mega://file/HUGE', 'HUGE', 700);
  const pSm1 = runSimple('mega://file/SM1', 'SM1', 100);
  const pSm2 = runSimple('mega://file/SM2', 'SM2', 100);
  const pSm3 = runSimple('mega://file/SM3', 'SM3', 150);

  await Promise.all([pSm1, pSm2]);
  assert.equal(acquiredOrder[0], 'HOLD');
  assert.deepEqual([...acquiredOrder.slice(1, 3)].sort(), ['SM1', 'SM2']);
  assert.equal(coordinator._budgetWaiters.length, 2);
  assert.equal(coordinator._budgetWaiters[0].skippedCount, 2);

  await coordinator.releaseHoster('mega://file/HOLD', 'byse.sx');
  await pHuge;
  assert.equal(acquiredOrder[3], 'HUGE');

  await coordinator.releaseHoster('mega://file/SM1', 'byse.sx');
  await pSm3;
  assert.equal(acquiredOrder[4], 'SM3');

  await coordinator.cleanupBatch();
});

test('Transient ECONNRESET and UND_ERR_SOCKET trigger 1 automatic file-level retry without failing waiting hosters', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-retry-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-retry',
    fileRetryDelayMs: 25
  });

  coordinator.registerFilePlan('mega://file/R1', { nodeId: 'R1', fileName: 'retry.mkv', fileSize: 128 }, ['voe.sx', 'byse.sx']);

  let attempts = 0;
  const downloadFn = async (destPath) => {
    attempts += 1;
    if (attempts === 1) {
      await fsp.writeFile(`${destPath}.part`, Buffer.from('corrupt-part'));
      const cause = new Error('other side closed');
      cause.code = 'UND_ERR_SOCKET';
      const wrapper = new TypeError('terminated');
      wrapper.cause = cause;
      throw wrapper;
    }
    await fsp.writeFile(destPath, Buffer.alloc(128, 0x7a));
    return { filePath: destPath, fileSize: 128, fileName: 'retry.mkv' };
  };

  const [res1, res2] = await Promise.all([
    coordinator.acquireStagedFile('mega://file/R1', downloadFn),
    coordinator.acquireStagedFile('mega://file/R1', downloadFn)
  ]);

  assert.equal(attempts, 2);
  assert.equal(res1.filePath, res2.filePath);
  assert.equal(fs.existsSync(res1.filePath), true);
  assert.equal(fs.existsSync(`${res1.filePath}.part`), false);

  coordinator.registerFilePlan('mega://file/R2', { nodeId: 'R2', fileName: 'fatal.mkv', fileSize: 64 }, ['voe.sx']);
  let fatalAttempts = 0;
  await assert.rejects(
    coordinator.acquireStagedFile('mega://file/R2', async () => {
      fatalAttempts += 1;
      const err = new Error('MEGA HTTP 404');
      err.status = 404;
      throw err;
    }),
    /MEGA HTTP 404/
  );
  assert.equal(fatalAttempts, 1);

  await coordinator.cleanupBatch();
});

test('Per-hoster refcount prevents premature file deletion during same-hoster retry', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-refcount-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({ tempRoot, batchId: 'batch-refcount' });
  const key = 'mega://file/REF1';
  const meta = { nodeId: 'REF1', fileName: 'ref.mkv', fileSize: 128 };

  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const staged = await coordinator.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(128, 0x33));
    return { filePath: destPath, fileSize: 128, fileName: 'ref.mkv' };
  });

  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const entry = coordinator._plans.get(key);
  assert.equal(entry.remainingHosters instanceof Map, true);
  assert.equal(entry.remainingHosters.get('byse.sx'), 2);

  const firstRelease = await coordinator.releaseHoster(key, 'byse.sx');
  assert.deepEqual(firstRelease, { released: true, deleted: false, remaining: 1 });
  assert.equal(entry.remainingHosters.get('byse.sx'), 1);
  assert.equal(fs.existsSync(staged.filePath), true);
  assert.ok(coordinator.getStagedIfReady(key));

  const secondRelease = await coordinator.releaseHoster(key, 'byse.sx');
  assert.deepEqual(secondRelease, { released: true, deleted: true, remaining: 0 });
  assert.equal(fs.existsSync(staged.filePath), false);
  assert.equal(coordinator.getStagedIfReady(key), null);

  await coordinator.cleanupBatch();
});

test('Failed entry is removed from _plans synchronously before async rm and never reused', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-fail-race-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-fail-race',
    maxConcurrentFiles: 2,
    fileRetryDelayMs: 10
  });

  const key = 'mega://file/FAIL1';
  const meta = { nodeId: 'FAIL1', fileName: 'fail.mkv', fileSize: 64 };
  coordinator.registerFilePlan(key, meta, ['voe.sx']);
  const firstEntry = coordinator._plans.get(key);

  const deleteStarted = createDeferred();
  const deleteGate = createDeferred();
  const origDelete = coordinator._deleteEntryFiles.bind(coordinator);
  let intercepted = false;
  coordinator._deleteEntryFiles = async (entry) => {
    if (!intercepted && entry === firstEntry) {
      intercepted = true;
      deleteStarted.resolve();
      await deleteGate.promise;
    }
    return origDelete(entry);
  };

  const failingPromise = coordinator.acquireStagedFile(key, async () => {
    throw new Error('Permanent decode failure');
  });

  await deleteStarted.promise;
  assert.equal(firstEntry.state, 'failed');
  assert.equal(coordinator._plans.has(key), false);

  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const secondEntry = coordinator._plans.get(key);
  assert.ok(secondEntry);
  assert.notEqual(secondEntry, firstEntry);
  assert.notEqual(secondEntry.nodeDir, firstEntry.nodeDir);

  const secondStaged = await coordinator.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.from('recovered-second-gen'));
    return { filePath: destPath, fileSize: 20, fileName: 'fail.mkv' };
  });

  deleteGate.resolve();
  await assert.rejects(failingPromise, /Permanent decode failure/);

  assert.equal(fs.existsSync(secondStaged.filePath), true);
  assert.equal(await fsp.readFile(secondStaged.filePath, 'utf8'), 'recovered-second-gen');
  assert.equal(coordinator._plans.get(key), secondEntry);

  await coordinator.cleanupBatch();
});

test('cleanupBatch returns within bounded timeout even when a download ignores abort', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-cleanup-timeout-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-timeout',
    cleanupTimeoutMs: 120
  });

  const started = createDeferred();
  const hangGate = createDeferred();
  coordinator.registerFilePlan('mega://file/HANG', { nodeId: 'HANG', fileName: 'hang.bin', fileSize: 64 }, ['voe.sx']);
  const dlPromise = coordinator.acquireStagedFile('mega://file/HANG', async () => {
    started.resolve();
    await hangGate.promise;
    return { filePath: path.join(tempRoot, 'never.bin'), fileSize: 64, fileName: 'hang.bin' };
  });
  dlPromise.catch(() => {});

  await started.promise;

  const t0 = Date.now();
  await coordinator.cleanupBatch();
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 1000, `cleanupBatch took ${elapsed}ms`);
  assert.equal(coordinator._plans.size, 0);
  assert.equal(coordinator._activeFiles, 0);
  assert.equal(coordinator._activeDownloads, 0);

  hangGate.resolve();
});

test('ConfigStore sets new mega defaults, clamps maxActiveMegaDownloads 1..4, and preserves _cacheKey across _atomicWrite', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-config-cache-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const fakeApp = {
    isPackaged: true,
    getPath(name) {
      if (name === 'userData') return tempRoot;
      return tempRoot;
    },
    commandLine: { hasSwitch: () => false }
  };

  const store = new ConfigStore(fakeApp);
  const initial = store.load();
  assert.equal(initial.globalSettings.mega.maxConcurrentFiles, 12);
  assert.equal(initial.globalSettings.mega.maxDiskGb, 80);
  assert.equal(initial.globalSettings.mega.maxActiveMegaDownloads, 2);

  await store.saveMegaSettings({ maxActiveMegaDownloads: 99, maxConcurrentFiles: 30, maxDiskGb: 500 });
  const afterClampHigh = store.load();
  assert.equal(afterClampHigh.globalSettings.mega.maxActiveMegaDownloads, 4);
  assert.equal(afterClampHigh.globalSettings.mega.maxConcurrentFiles, 25);
  assert.equal(afterClampHigh.globalSettings.mega.maxDiskGb, 250);

  await store.saveMegaSettings({ maxActiveMegaDownloads: 0 });
  const afterClampLow = store.load();
  assert.equal(afterClampLow.globalSettings.mega.maxActiveMegaDownloads, 1);

  await store.savePendingQueue({ queueJobs: [{ id: 'j1', status: 'preview' }] });
  const st = await fsp.stat(store.filePath);
  assert.equal(store._cacheKey, `${st.mtimeMs}:${st.size}`);

  let configReads = 0;
  const origReadFile = fs.promises.readFile;
  fs.promises.readFile = async function wrappedReadFile(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(store.filePath)) {
      configReads += 1;
    }
    return origReadFile.call(this, target, ...rest);
  };

  try {
    await store._refreshConfigFromDisk();
    assert.equal(configReads, 0);
  } finally {
    fs.promises.readFile = origReadFile;
  }
});
