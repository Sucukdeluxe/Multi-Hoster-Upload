'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
const { resolveMegaMetadata } = require('../lib/mega-metadata');
const ConfigStore = require('../lib/config-store');
const UploadManager = require('../lib/upload-manager');
const Stats = require('../lib/stats');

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

test('Five sleeping retries lend their download slots without losing stage reservations', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-six-retries-'));
  const coordinator = new MegaStageCoordinator({
    tempRoot, maxConcurrentFiles: 11, maxActiveMegaDownloads: 6, maxDiskBytes: 1100, fileRetryDelayMs: 80
  });
  const failFirstWave = createDeferred();
  const finish = createDeferred();
  t.after(async () => {
    failFirstWave.resolve();
    finish.resolve();
    await coordinator.cleanupBatch();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const started = new Set();
  let active = 0;
  let peak = 0;
  for (let i = 0; i < 11; i++) {
    coordinator.registerFilePlan('mega://file/R' + i, { nodeId: 'R' + i, fileSize: 100 }, ['voe.sx']);
  }
  coordinator.setDownloadFactory(async (meta, opts) => {
    const first = !started.has(meta.nodeId);
    started.add(meta.nodeId);
    peak = Math.max(peak, ++active);
    try {
      if (first && Number(meta.nodeId.slice(1)) < 5) {
        await failFirstWave.promise;
        throw Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' });
      }
      await finish.promise;
      await fsp.writeFile(opts.destPath, Buffer.alloc(100));
      return { filePath: opts.destPath, fileSize: 100 };
    } finally {
      active--;
    }
  });
  coordinator.kickPrefetch();
  await waitForCondition(() => active === 6);
  failFirstWave.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.getStats().activeFiles, 11);
  await waitForCondition(() => started.size === 11 && active === 6);
  await waitForCondition(() => coordinator.getStats().downloadQueuedFiles === 5);
  assert.equal(coordinator.getStats().reservedDiskBytes, 1100);
  finish.resolve();
  await waitForCondition(() => coordinator.getStats().readyFiles === 11);
  assert.equal(peak, 6);
  assert.equal(coordinator.getStats().activeDownloads, 0);
});

test('Prefetch fills six slots past a block of oversized plans within the disk limit', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-six-budget-'));
  const coordinator = new MegaStageCoordinator({ tempRoot, maxConcurrentFiles: 20, maxActiveMegaDownloads: 6, maxDiskBytes: 1400 });
  const finish = createDeferred();
  t.after(async () => {
    finish.resolve();
    await coordinator.cleanupBatch();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const sizes = [800, ...Array(18).fill(700), ...Array(5).fill(100)];
  sizes.forEach((fileSize, i) => coordinator.registerFilePlan('mega://file/B' + i, { nodeId: 'B' + i, fileSize }, ['voe.sx']));
  coordinator.setDownloadFactory(async (meta, opts) => {
    await finish.promise;
    await fsp.writeFile(opts.destPath, Buffer.alloc(meta.fileSize));
    return { filePath: opts.destPath, fileSize: meta.fileSize };
  });
  coordinator.kickPrefetch();
  assert.equal(coordinator.getStats().activeDownloads, 6);
  assert.equal(coordinator.getStats().reservedDiskBytes, 1300);
  finish.resolve();
  await waitForCondition(() => coordinator.getStats().readyFiles === 6);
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

test('Bounded disk HoL skip allows up to 16 smaller files past a huge disk-blocked file without starving it', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-hol-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-hol',
    maxConcurrentFiles: 24,
    maxDiskBytes: 2500,
    maxActiveMegaDownloads: 4
  });

  const acquiredOrder = [];

  coordinator.registerFilePlan('mega://file/HOLD', { nodeId: 'HOLD', fileName: 'hold.bin', fileSize: 600 }, ['byse.sx']);
  await coordinator.acquireStagedFile('mega://file/HOLD', async (destPath) => {
    acquiredOrder.push('HOLD');
    await fsp.writeFile(destPath, Buffer.alloc(600, 1));
    return { filePath: destPath, fileSize: 600, fileName: 'hold.bin' };
  });

  coordinator.registerFilePlan('mega://file/HUGE', { nodeId: 'HUGE', fileName: 'huge.bin', fileSize: 2000 }, ['byse.sx']);
  for (let i = 1; i <= 17; i += 1) {
    coordinator.registerFilePlan(`mega://file/SM${i}`, { nodeId: `SM${i}`, fileName: `sm${i}.bin`, fileSize: 100 }, ['byse.sx']);
  }

  const runSimple = (key, label, size) => coordinator.acquireStagedFile(key, async (destPath) => {
    acquiredOrder.push(label);
    await fsp.writeFile(destPath, Buffer.alloc(size, 2));
    return { filePath: destPath, fileSize: size, fileName: `${label}.bin` };
  });

  const pHuge = runSimple('mega://file/HUGE', 'HUGE', 2000);
  const smallPromises = [];
  for (let i = 1; i <= 17; i += 1) {
    smallPromises.push(runSimple(`mega://file/SM${i}`, `SM${i}`, 100));
  }

  await Promise.all(smallPromises.slice(0, 16));
  assert.equal(acquiredOrder[0], 'HOLD');
  assert.equal(coordinator._downloadWaiters.length, 2);
  assert.equal(coordinator._downloadWaiters[0].entry.nodeId, 'HUGE');
  assert.equal(coordinator._downloadWaiters[0].skippedCount, 16);

  await coordinator.releaseHoster('mega://file/HOLD', 'byse.sx');
  for (let i = 1; i <= 16; i += 1) {
    await coordinator.releaseHoster(`mega://file/SM${i}`, 'byse.sx');
  }
  await pHuge;
  assert.equal(acquiredOrder[17], 'HUGE');

  await smallPromises[16];
  assert.equal(acquiredOrder[18], 'SM17');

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

test('ConfigStore sets new mega defaults, clamps maxActiveMegaDownloads 1..24 and maxConcurrentFiles 1..100, and preserves _cacheKey across _atomicWrite', async (t) => {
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

  await store.saveMegaSettings({ maxActiveMegaDownloads: 99, maxConcurrentFiles: 150, maxDiskGb: 500 });
  const afterClampHigh = store.load();
  assert.equal(afterClampHigh.globalSettings.mega.maxActiveMegaDownloads, 24);
  assert.equal(afterClampHigh.globalSettings.mega.maxConcurrentFiles, 100);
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

test('Staggered 4-hoster failure latch runs strictly 1 MEGA download and clears only on allowRetry', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-latch-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-latch',
    fileRetryDelayMs: 5
  });

  const key = 'mega://file/S01E08';
  const meta = { nodeId: 'S01E08', fileName: 'Chicago.Justice.S01E08.mkv', fileSize: 512 };
  coordinator.registerFilePlan(key, meta, ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com']);

  let downloadCalls = 0;
  let shouldFail = true;
  const downloadFn = async (destPath) => {
    downloadCalls += 1;
    if (shouldFail) {
      throw new Error('Upstream permanent failure');
    }
    await fsp.writeFile(destPath, Buffer.alloc(512, 0x55));
    return { filePath: destPath, fileSize: 512, fileName: meta.fileName };
  };

  await assert.rejects(
    Promise.all([
      coordinator.acquireStagedFile(key, downloadFn, { hoster: 'byse.sx', leaseId: 'l-byse' }),
      coordinator.acquireStagedFile(key, downloadFn, { hoster: 'doodstream.com', leaseId: 'l-dood' })
    ]),
    /Upstream permanent failure/
  );
  assert.equal(downloadCalls, 1);

  await assert.rejects(
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'voe.sx', leaseId: 'l-voe' }),
    /Upstream permanent failure/
  );
  await assert.rejects(
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'vidmoly.me', leaseId: 'l-vm' }),
    /Upstream permanent failure/
  );
  assert.equal(downloadCalls, 1);

  coordinator.registerFilePlan(key, meta, ['voe.sx'], { allowRetry: false });
  await assert.rejects(
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'voe.sx', leaseId: 'l-voe-2' }),
    /Upstream permanent failure/
  );
  assert.equal(downloadCalls, 1);

  shouldFail = false;
  coordinator.registerFilePlan(key, meta, ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'], { allowRetry: true });
  const results = await Promise.all([
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'voe.sx', leaseId: 'r-voe' }),
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'byse.sx', leaseId: 'r-byse' }),
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'vidmoly.me', leaseId: 'r-vm' }),
    coordinator.acquireStagedFile(key, downloadFn, { hoster: 'doodstream.com', leaseId: 'r-dood' })
  ]);
  assert.equal(downloadCalls, 2);
  assert.equal(results.length, 4);
  assert.equal(fs.existsSync(results[0].filePath), true);

  await coordinator.cleanupBatch();
});

test('Active-lease protection prevents premature deletion and serialized missing-on-disk recovery preserves hosters', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-lease-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({ tempRoot, batchId: 'batch-lease' });
  const key = 'mega://file/LEASE1';
  const meta = { nodeId: 'LEASE1', fileName: 'lease.mkv', fileSize: 256 };

  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const staged = await coordinator.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(256, 0x22));
    return { filePath: destPath, fileSize: 256, fileName: meta.fileName };
  }, { hoster: 'byse.sx', leaseId: 'lease-active-1' });

  const relHoster = await coordinator.releaseHoster(key, 'byse.sx');
  assert.equal(relHoster.deleted, false);
  assert.equal(fs.existsSync(staged.filePath), true);

  const relLease = await coordinator.releaseLease(key, 'lease-active-1');
  assert.equal(relLease.deleted, true);
  assert.equal(fs.existsSync(staged.filePath), false);

  const key2 = 'mega://file/RECOVER1';
  const meta2 = { nodeId: 'RECOVER1', fileName: 'recover.mkv', fileSize: 128 };
  coordinator.registerFilePlan(key2, meta2, ['voe.sx', 'byse.sx']);
  let dlCount = 0;
  const dlFn = async (destPath) => {
    dlCount += 1;
    await new Promise(r => setTimeout(r, 15));
    await fsp.writeFile(destPath, Buffer.alloc(128, dlCount));
    return { filePath: destPath, fileSize: 128, fileName: meta2.fileName };
  };
  const first = await coordinator.acquireStagedFile(key2, dlFn, { hoster: 'voe.sx', leaseId: 'l1' });
  assert.equal(dlCount, 1);
  await fsp.unlink(first.filePath);

  const [rec1, rec2] = await Promise.all([
    coordinator.acquireStagedFile(key2, dlFn, { hoster: 'voe.sx', leaseId: 'l2' }),
    coordinator.acquireStagedFile(key2, dlFn, { hoster: 'byse.sx', leaseId: 'l3' })
  ]);
  assert.equal(dlCount, 2);
  assert.equal(rec1.filePath, rec2.filePath);
  assert.equal(fs.existsSync(rec1.filePath), true);
  const entryAfter = coordinator._plans.get(key2);
  assert.equal(entryAfter._hadRegisteredHosters, true);
  assert.equal(entryAfter.remainingHosters.size, 2);

  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator emits phase transitions, replays progress to late callers, and reports unique-file getStats', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-phases-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const entryUpdates = [];
  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-phases',
    maxActiveMegaDownloads: 1,
    fileRetryDelayMs: 5,
    onEntryUpdate: (key, snap) => entryUpdates.push({ key, ...snap })
  });

  const key1 = 'mega://file/P1';
  const key2 = 'mega://file/P2';
  const meta1 = { nodeId: 'P1', fileName: 'p1.mkv', fileSize: 1024 };
  const meta2 = { nodeId: 'P2', fileName: 'p2.mkv', fileSize: 1024 };

  coordinator.registerFilePlan(key1, meta1, ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com']);
  coordinator.registerFilePlan(key2, meta2, ['voe.sx', 'byse.sx']);

  const gate = createDeferred();
  const dl1Started = createDeferred();
  const p1Promise = coordinator.acquireStagedFile(key1, async (destPath, ctx) => {
    ctx.onProgress({
      stage: 'hybrid',
      mode: 'hybrid',
      downloadedBytes: 512,
      totalBytes: 1024,
      percent: 50,
      speedBytesPerSec: 80000000,
      directSlots: 4,
      proxySlots: 12,
      activeProxies: 120,
      poolHealthy: 120
    });
    dl1Started.resolve();
    await gate.promise;
    await fsp.writeFile(destPath, Buffer.alloc(1024, 0x11));
    return { filePath: destPath, fileSize: 1024, fileName: meta1.fileName };
  });

  await dl1Started.promise;

  const lateEvents = [];
  const latePromise = coordinator.acquireStagedFile(key1, null, {
    onProgress: (ev) => lateEvents.push(ev)
  });

  assert.ok(lateEvents.length >= 1);
  assert.equal(lateEvents[0].megaPhase, 'downloading');
  assert.equal(lateEvents[0].percent, 50);

  const midStats = coordinator.getStats();
  assert.equal(midStats.activeDownloads, 1);
  assert.equal(midStats.stagedReady, 0);
  assert.equal(midStats.queuedFiles, 1);
  assert.equal(midStats.combinedDownloadSpeedBps, 80000000);

  gate.resolve();
  await Promise.all([p1Promise, latePromise]);

  const afterStats = coordinator.getStats();
  assert.equal(afterStats.activeDownloads, 0);
  assert.equal(afterStats.stagedReady, 1);
  assert.equal(afterStats.combinedDownloadSpeedBps, 0);

  const p1Phases = entryUpdates.filter(e => e.key === key1).map(e => e.megaPhase);
  assert.ok(p1Phases.includes('queued'));
  assert.ok(p1Phases.includes('starting'));
  assert.ok(p1Phases.includes('downloading'));
  assert.ok(p1Phases.includes('staged-ready'));

  const parserKey = 'mega://file/PARSER1';
  coordinator.registerFilePlan(parserKey, { nodeId: 'PARSER1', fileName: 'parse.mkv', fileSize: 64 }, ['voe.sx']);
  let parserAttempts = 0;
  await coordinator.acquireStagedFile(parserKey, async (destPath) => {
    parserAttempts += 1;
    if (parserAttempts === 1) {
      const err = new Error('Response does not match the HTTP/1.1 protocol (Missing expected CR after header value)');
      err.name = 'HTTPParserError';
      err[Symbol.for('undici.error.UND_ERR_HTTP_PARSER')] = true;
      throw err;
    }
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x44));
    return { filePath: destPath, fileSize: 64, fileName: 'parse.mkv' };
  });
  assert.equal(parserAttempts, 2);

  await coordinator.cleanupBatch();
});

test('UploadManager dedups mid-batch retries, preserves duplicate hoster refcounts, recovers ENOENT, emits leader-only speed and megaStage stats, and skips paused-account prefetch', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-um-pipeline-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  let failFirstMega = true;
  const downloadsByNode = new Map();
  const s01e08Failed = createDeferred();
  const releaseOtherJob = createDeferred();

  const downloadMegaFileToPath = async (meta, destPath, opts = {}) => {
    downloadsByNode.set(meta.nodeId, (downloadsByNode.get(meta.nodeId) || 0) + 1);
    if (opts.onProgress) {
      opts.onProgress({
        stage: 'hybrid',
        mode: 'hybrid',
        downloadedBytes: 512,
        totalBytes: 1024,
        percent: 50,
        speedBytesPerSec: 64000000,
        directSlots: 4,
        proxySlots: 8,
        activeProxies: 50,
        poolHealthy: 50
      });
    }
    if (meta.nodeId === 'E08' && failFirstMega) {
      throw new Error('Synthetic E08 failure');
    }
    await fsp.writeFile(destPath, Buffer.alloc(1024, 0x61));
    return { filePath: destPath, fileSize: 1024, mode: 'hybrid', stage: 'hybrid' };
  };

  const manager = new UploadManager(
    {
      'voe.sx': { parallelCount: 1, retries: 0 },
      'byse.sx': { parallelCount: 1, retries: 0 },
      'vidmoly.me': { parallelCount: 1, retries: 0 },
      'doodstream.com': { parallelCount: 1, retries: 0 }
    },
    {
      mega: {
        tempDir: tempRoot,
        downloadMode: 'hybrid',
        maxActiveMegaDownloads: 2,
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {
      'doodstream.com': [{ id: 'dood-dead', apiKey: 'dead' }]
    },
    { downloadMegaFileToPath }
  );

  const progressEvents = [];
  const statsEvents = [];
  manager.on('progress', (ev) => progressEvents.push(ev));
  manager.on('stats', (st) => statsEvents.push(st));

  let enoentTriggered = false;
  let failedE08Count = 0;
  manager._executeUpload = async (task) => {
    if (task.jobId === 'hold-batch') {
      await releaseOtherJob.promise;
    }
    if (task.jobId === 'dup-1' && !enoentTriggered) {
      enoentTriggered = true;
      await fsp.unlink(task.file).catch(() => {});
      const err = new Error('ENOENT: staged file vanished');
      err.code = 'ENOENT';
      throw err;
    }
    if (!fs.existsSync(task.file)) {
      const err = new Error('ENOENT: missing staged file');
      err.code = 'ENOENT';
      throw err;
    }
    return {
      download_url: `https://${task.hoster}/d/${task.jobId}`,
      embed_url: `https://${task.hoster}/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  manager.on('progress', (ev) => {
    if (ev.status === 'error' && String(ev.jobId || '').startsWith('e08-')) {
      failedE08Count += 1;
      if (failedE08Count === 4) {
        s01e08Failed.resolve();
      }
    }
  });

  const makeMegaTask = (jobId, nodeId, hoster, accountId = 'acc-ok') => ({
    jobId,
    hoster,
    accountId,
    sourceType: 'mega',
    file: `mega://file/${nodeId}`,
    displayName: `${nodeId}.mkv`,
    megaMeta: {
      canonicalFileKey: `mega://file/${nodeId}`,
      nodeId,
      fileName: `${nodeId}.mkv`,
      fileSize: 1024,
      sourceKind: 'file'
    }
  });

  let batchSummary = null;
  manager.once('batch-done', (s) => {
    batchSummary = s;
  });

  const initialTasks = [
    makeMegaTask('hold-batch', 'HOLD', 'voe.sx'),
    makeMegaTask('dup-1', 'DUP', 'byse.sx'),
    makeMegaTask('dup-2', 'DUP', 'byse.sx'),
    makeMegaTask('e08-voe', 'E08', 'voe.sx'),
    makeMegaTask('e08-byse', 'E08', 'byse.sx'),
    makeMegaTask('e08-vm', 'E08', 'vidmoly.me'),
    makeMegaTask('e08-dood', 'E08', 'doodstream.com')
  ];

  const batchPromise = manager.startBatch(initialTasks);
  await s01e08Failed.promise;

  assert.equal(downloadsByNode.get('E08'), 1);
  failFirstMega = false;
  const addRes = manager.addJobs([
    makeMegaTask('e08-voe', 'E08', 'voe.sx'),
    makeMegaTask('e08-byse', 'E08', 'byse.sx'),
    makeMegaTask('e08-vm', 'E08', 'vidmoly.me'),
    makeMegaTask('e08-dood', 'E08', 'doodstream.com')
  ]);
  assert.equal(addRes.added, 4);

  manager._emitStats();
  releaseOtherJob.resolve();
  await batchPromise;

  assert.equal(downloadsByNode.get('E08'), 2);
  assert.equal(downloadsByNode.get('DUP'), 2);
  assert.equal(downloadsByNode.get('HOLD'), 1);
  assert.ok(batchSummary);
  assert.equal(batchSummary.total, 7);
  assert.equal(batchSummary.succeeded, 7);
  assert.equal(batchSummary.failed, 0);

  const e08DlEvents = progressEvents.filter(e => String(e.jobId || '').startsWith('e08-') && e.megaPhase === 'downloading');
  assert.ok(e08DlEvents.length > 0);
  const leaderEvents = e08DlEvents.filter(e => e.megaStageLeader === true);
  const followerEvents = e08DlEvents.filter(e => e.megaStageLeader === false);
  assert.ok(leaderEvents.some(e => e.speedKbs > 0));
  assert.ok(followerEvents.every(e => e.speedKbs === 0));

  const readyEvents = progressEvents.filter(e => e.megaPhase === 'staged-ready');
  assert.ok(readyEvents.length > 0);
  for (const ev of readyEvents) {
    assert.equal(ev.status, 'queued');
    assert.equal(ev.speedKbs, 0);
    assert.equal(ev.megaSpeedBps, 0);
  }

  const statsWithMega = statsEvents.find(s => s && s.megaStage && typeof s.megaStage === 'object');
  assert.ok(statsWithMega);
  assert.equal(typeof statsWithMega.megaStage.activeDownloads, 'number');
  assert.equal(typeof statsWithMega.megaStage.stagedReady, 'number');
  assert.equal(typeof statsWithMega.megaStage.queuedFiles, 'number');
  assert.equal(typeof statsWithMega.megaStage.combinedDownloadSpeedBps, 'number');

  const pausedManager = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    { mega: { tempDir: tempRoot, downloadMode: 'direct-only' } },
    { 'doodstream.com': [{ id: 'only-acc', apiKey: 'k1' }] },
    {
      downloadMegaFileToPath: async () => {
        throw new Error('Should not prefetch when all accounts are failed');
      }
    }
  );
  pausedManager._failedAccounts.set('doodstream.com:only-acc', true);
  let pausedSummary = null;
  pausedManager.once('batch-done', (s) => { pausedSummary = s; });
  await pausedManager.startBatch([makeMegaTask('paused-1', 'PAUSED1', 'doodstream.com', 'only-acc')]);
  assert.equal(pausedSummary.failed, 1);

  assert.equal(Stats.classifyErrorCategory('MEGA_EOVERQUOTA (-17)'), 'network');
  assert.equal(Stats.isRetryableCategory(Stats.classifyErrorCategory('MEGA_EOVERQUOTA (-17)')), true);
  assert.equal(Stats.classifyErrorCategory('Mega bandwidth limit exceeded (HTTP 509)'), 'network');
  assert.equal(Stats.isRetryableCategory(Stats.classifyErrorCategory('Mega bandwidth limit exceeded (HTTP 509)')), true);
  assert.equal(Stats.classifyErrorCategory('Response does not match the HTTP/1.1 protocol'), 'network');
  assert.equal(Stats.classifyErrorCategory('UND_ERR_RES_CONTENT_LENGTH_MISMATCH'), 'network');
  assert.equal(Stats.classifyErrorCategory('Maximum storage space of the account used up'), 'account-error');
});

test('Windows MAX_PATH guard keeps staged path and .rd.part <= 248 chars while preserving extension', async (t) => {
  const baseTemp = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-maxpath-'));
  t.after(async () => {
    await fsp.rm(baseTemp, { recursive: true, force: true });
  });

  const deepTempRoot = path.join(baseTemp, 'nested-dir-segment-one', 'nested-dir-segment-two', 'nested-dir-segment-three');
  await fsp.mkdir(deepTempRoot, { recursive: true });

  const longFileName = `${'VeryLongMegaReleaseTitleSegment_2026_1080p_BluRay_x264_'.repeat(5)}Final.mkv`;
  assert.ok(longFileName.length > 200);

  for (const tempRoot of [baseTemp, deepTempRoot]) {
    const coordinator = new MegaStageCoordinator({
      tempRoot,
      batchId: `batch-${'1797164183093'.repeat(3)}`
    });
    coordinator.registerFilePlan(
      'mega://file/LONGNODE000001',
      { nodeId: 'LONGNODE000001', fileName: longFileName, fileSize: 4096 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
    const entry = coordinator._plans.get('mega://file/LONGNODE000001');
    assert.ok(entry);
    assert.equal(entry.fileName.endsWith('.mkv'), true);
    assert.ok(
      entry.filePath.length + 8 <= 248,
      `expected filePath + .rd.part <= 248, got ${entry.filePath.length + 8} (${entry.filePath})`
    );

    const staged = await coordinator.acquireStagedFile(
      'mega://file/LONGNODE000001',
      async (destPath) => {
        await fsp.writeFile(`${destPath}.rd.part`, Buffer.alloc(64, 0x33));
        await fsp.rename(`${destPath}.rd.part`, destPath);
        return { filePath: destPath, fileSize: 64 };
      },
      { hoster: 'voe.sx' }
    );
    assert.equal(fs.existsSync(staged.filePath), true);
    await coordinator.cleanupBatch();
  }
});

test('MegaStageCoordinator.updateLimits wakes waiting budget and download jobs mid-batch', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-limits-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-update-limits',
    maxConcurrentFiles: 1,
    maxDiskBytes: 2048,
    maxActiveMegaDownloads: 1
  });

  const startedKeys = [];
  const holdFirst = createDeferred();
  const holdSecond = createDeferred();

  coordinator.setDownloadFactory(async (meta, ctx) => {
    startedKeys.push(ctx.canonicalKey);
    if (ctx.canonicalKey === 'mega://file/LIM1') {
      await holdFirst.promise;
    } else {
      await holdSecond.promise;
    }
    await fsp.writeFile(ctx.destPath, Buffer.alloc(1024, 0x41));
    return { filePath: ctx.destPath, fileSize: 1024 };
  });

  coordinator.registerFilePlan('mega://file/LIM1', { nodeId: 'LIM1', fileName: 'a.bin', fileSize: 1024 }, ['voe.sx']);
  coordinator.registerFilePlan('mega://file/LIM2', { nodeId: 'LIM2', fileName: 'b.bin', fileSize: 4096 }, ['voe.sx']);

  await waitForCondition(() => startedKeys.includes('mega://file/LIM1'));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(startedKeys, ['mega://file/LIM1']);

  const updated = coordinator.updateLimits({
    maxConcurrentFiles: 6,
    maxDiskBytes: 1024 * 1024,
    maxActiveMegaDownloads: 3
  });
  assert.equal(updated.maxConcurrentFiles, 6);
  assert.equal(updated.maxDiskBytes, 1024 * 1024);
  assert.equal(updated.maxActiveDownloads, 3);

  await waitForCondition(() => startedKeys.includes('mega://file/LIM2'));
  assert.deepEqual(startedKeys, ['mega://file/LIM1', 'mega://file/LIM2']);

  holdFirst.resolve();
  holdSecond.resolve();
  await coordinator.cleanupBatch();
});

test('resolveMegaMetadata rejects wrong folder key and 32-byte file key on folder URL with MEGA_EKEY (-14)', async () => {
  const realFolderKey = Buffer.alloc(16);
  const wrongFolderKey = Buffer.alloc(16);
  const fileKey32 = Buffer.alloc(32);
  for (let i = 0; i < 16; i += 1) {
    realFolderKey[i] = (i * 13 + 7) & 0xff;
    wrongFolderKey[i] = (i * 29 + 11) & 0xff;
  }
  for (let i = 0; i < 32; i += 1) {
    fileKey32[i] = (i * 17 + 5) & 0xff;
  }
  const fileKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = fileKey32[i] ^ fileKey32[i + 16];
  }

  const encNodeKeyCipher = crypto.createCipheriv('aes-128-ecb', realFolderKey, null);
  encNodeKeyCipher.setAutoPadding(false);
  const encNodeKey = Buffer.concat([encNodeKeyCipher.update(fileKey32), encNodeKeyCipher.final()]).toString('base64url');

  const rawAttr = Buffer.from('MEGA{"n":"Episode01.mkv"}', 'utf8');
  const paddedAttr = Buffer.alloc(Math.ceil(rawAttr.length / 16) * 16);
  rawAttr.copy(paddedAttr);
  const attrCipher = crypto.createCipheriv('aes-128-cbc', fileKey16, Buffer.alloc(16));
  attrCipher.setAutoPadding(false);
  const encAttr = Buffer.concat([attrCipher.update(paddedAttr), attrCipher.final()]).toString('base64url');

  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return [{
        f: [
          { h: 'ROOT0001', p: '', t: 1 },
          { h: 'FILE0001', p: 'ROOT0001', t: 0, s: 1024, ts: 1700000000, k: `ROOT0001:${encNodeKey}`, a: encAttr }
        ]
      }];
    }
  });

  const wrongKeyUrl = `https://mega.nz/folder/FOLDKEY1#${wrongFolderKey.toString('base64url')}`;
  await assert.rejects(
    () => resolveMegaMetadata(wrongKeyUrl, { fetchImpl }),
    (err) => err && err.megaErrorCode === -14 && err.code === 'MEGA_EKEY'
  );

  const fileKeyInFolderUrl = `https://mega.nz/folder/FOLDKEY2#${fileKey32.toString('base64url')}`;
  await assert.rejects(
    () => resolveMegaMetadata(fileKeyInFolderUrl, { fetchImpl }),
    (err) => err && err.megaErrorCode === -14 && err.code === 'MEGA_EKEY'
  );

  const emptyFolderRes = await resolveMegaMetadata(`https://mega.nz/folder/FOLDEMP1#${realFolderKey.toString('base64url')}`, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return [{ f: [{ h: 'ROOT0001', p: '', t: 1 }] }];
      }
    })
  });
  assert.deepEqual(emptyFolderRes, []);
});

test('MegaStageCoordinator supports 6 parallel MEGA downloads and 40 concurrent stage files with accurate stage-slot waitReason', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-6x40-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-6x40',
    maxConcurrentFiles: 40,
    maxActiveMegaDownloads: 6,
    maxDiskBytes: 150 * 1024 ** 3
  });
  assert.equal(coordinator.maxConcurrentFiles, 40);
  assert.equal(coordinator.maxActiveMegaDownloads, 6);

  const activeNow = new Set();
  let peakDownloads = 0;
  const gates = new Map();

  coordinator.setDownloadFactory(async (meta, ctx) => {
    activeNow.add(meta.nodeId);
    peakDownloads = Math.max(peakDownloads, activeNow.size);
    const gate = createDeferred();
    gates.set(meta.nodeId, gate);
    await gate.promise;
    activeNow.delete(meta.nodeId);
    await fsp.writeFile(ctx.destPath, Buffer.alloc(64, 1));
    return { filePath: ctx.destPath, fileSize: 64, fileName: meta.fileName };
  });

  for (let i = 1; i <= 10; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/PAR${i}`,
      { nodeId: `PAR${i}`, fileName: `ep-${i}.mkv`, fileSize: 64 },
      ['vidmoly.me'],
      { autoPrefetch: false }
    );
  }
  const started = coordinator.kickPrefetch();
  assert.equal(started, 6);
  await waitForCondition(() => gates.size === 6);
  assert.equal(peakDownloads, 6);

  for (let i = 1; i <= 6; i += 1) {
    gates.get(`PAR${i}`).resolve();
  }
  await waitForCondition(() => gates.size === 10);
  for (let i = 7; i <= 10; i += 1) {
    gates.get(`PAR${i}`).resolve();
  }
  await waitForCondition(() => coordinator.getStats().readyFiles === 10);

  coordinator.updateLimits({ maxConcurrentFiles: 10 });
  coordinator.registerFilePlan(
    'mega://file/PAR11',
    { nodeId: 'PAR11', fileName: 'ep-11.mkv', fileSize: 64 },
    ['vidmoly.me'],
    { autoPrefetch: false }
  );
  const snapshots = [];
  const p11 = coordinator.acquireStagedFile('mega://file/PAR11', null, {
    hoster: 'vidmoly.me',
    onProgress: (snap) => snapshots.push(snap)
  });
  await waitForCondition(() => snapshots.some(s => s && s.waitReason === 'stage-slot'));
  await coordinator.releaseHoster('mega://file/PAR1', 'vidmoly.me');
  await waitForCondition(() => gates.has('PAR11'));
  gates.get('PAR11').resolve();
  await p11;
  await coordinator.cleanupBatch();
});

test('UploadManager _planMegaTasks skips maxSizeMb-exceeding hosters so oversized files are not downloaded for skipped-only batches', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-maxsize-plan-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const downloadedKeys = [];
  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-maxsize',
    maxConcurrentFiles: 12,
    maxActiveMegaDownloads: 4,
    maxDiskBytes: 50 * 1024 ** 3
  });

  const um = new UploadManager(
    {
      'doodstream.com': { parallelCount: 4, maxSizeMb: 5120, retries: 0 },
      'vidmoly.me': { parallelCount: 4, maxSizeMb: 0, retries: 0 }
    },
    {
      mega: {
        maxConcurrentFiles: 12,
        maxActiveMegaDownloads: 4,
        maxDiskGb: 50,
        downloadMode: 'direct-only',
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {},
    {
      megaStageCoordinator: coordinator,
      downloadMegaFileToPath: async (meta, opts) => {
        downloadedKeys.push(meta.canonicalFileKey || meta.nodeId);
        await fsp.writeFile(opts.destPath, Buffer.alloc(64, 2));
        return { filePath: opts.destPath, fileSize: 64, fileName: meta.fileName };
      }
    }
  );

  const bigBytes = 6 * 1024 * 1024 * 1024;
  const tasks = [
    {
      jobId: 'dood-only-big',
      file: 'mega://file/BIGDOOD1',
      hoster: 'doodstream.com',
      sourceType: 'mega',
      megaMeta: { canonicalFileKey: 'mega://file/BIGDOOD1', nodeId: 'BIGDOOD1', fileName: 'big-dood.mkv', fileSize: bigBytes, sourceKind: 'file' }
    },
    {
      jobId: 'mixed-big-dood',
      file: 'mega://file/BIGMIXED',
      hoster: 'doodstream.com',
      sourceType: 'mega',
      megaMeta: { canonicalFileKey: 'mega://file/BIGMIXED', nodeId: 'BIGMIXED', fileName: 'big-mixed.mkv', fileSize: bigBytes, sourceKind: 'file' }
    },
    {
      jobId: 'mixed-big-vidmoly',
      file: 'mega://file/BIGMIXED',
      hoster: 'vidmoly.me',
      sourceType: 'mega',
      megaMeta: { canonicalFileKey: 'mega://file/BIGMIXED', nodeId: 'BIGMIXED', fileName: 'big-mixed.mkv', fileSize: bigBytes, sourceKind: 'file' }
    }
  ];

  um._planMegaTasks(tasks, 'batch-maxsize');
  assert.equal(coordinator._plans.has('mega://file/BIGDOOD1'), false);
  const mixedEntry = coordinator._plans.get('mega://file/BIGMIXED');
  assert.ok(mixedEntry);
  assert.deepEqual([...mixedEntry.remainingHosters.keys()], ['vidmoly.me']);
  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator in-batch preserveOnError retains failed staged files across multi-hoster completion and reuses without re-download', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-retain-inbatch-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-retain-1',
    maxConcurrentFiles: 4,
    maxDiskBytes: 1024 * 1024
  });

  const key = 'mega://file/RET1';
  const meta = { nodeId: 'RET1', fileName: 'Episode01.mkv', fileSize: 256 };
  coordinator.registerFilePlan(key, meta, ['vidmoly.me', 'voe.sx']);

  let downloads = 0;
  const downloadFn = async (destPath) => {
    downloads += 1;
    await fsp.writeFile(destPath, Buffer.alloc(256, 0x42));
    return { filePath: destPath, fileSize: 256, fileName: meta.fileName };
  };

  const staged1 = await coordinator.acquireStagedFile(key, downloadFn, { hoster: 'vidmoly.me', leaseId: 'l-vm-1' });
  const staged2 = await coordinator.acquireStagedFile(key, downloadFn, { hoster: 'voe.sx', leaseId: 'l-voe-1' });
  assert.equal(downloads, 1);
  assert.equal(staged1.filePath, staged2.filePath);

  const vmFailRel = await coordinator.releaseHoster(key, 'vidmoly.me', { leaseId: 'l-vm-1', preserveOnError: true });
  assert.equal(vmFailRel.deleted, false);
  assert.equal(vmFailRel.remaining, 1);

  const voeDoneRel = await coordinator.releaseHoster(key, 'voe.sx', { leaseId: 'l-voe-1', preserveOnError: false });
  assert.equal(voeDoneRel.deleted, false);
  assert.equal(voeDoneRel.retained, true);
  assert.equal(voeDoneRel.remaining, 0);
  assert.equal(fs.existsSync(staged1.filePath), true);
  assert.equal(coordinator.getStagedIfReady(key), null);
  assert.equal(coordinator.getStats().readyFiles, 0);
  assert.equal(coordinator.getStats().retainedFiles, 1);
  assert.equal(coordinator.getStats().retainedDiskBytes, 256);

  coordinator.registerFilePlan(key, meta, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  assert.equal(coordinator.getStats().readyFiles, 1);
  assert.equal(coordinator.getStats().retainedFiles, 0);

  const reused = await coordinator.acquireReadyIfVerified(key, { leaseId: 'l-vm-2' });
  assert.ok(reused);
  assert.equal(reused.filePath, staged1.filePath);
  assert.equal(downloads, 1);

  const vmRetryDone = await coordinator.releaseHoster(key, 'vidmoly.me', { leaseId: 'l-vm-2', preserveOnError: false });
  assert.equal(vmRetryDone.deleted, true);
  assert.equal(fs.existsSync(staged1.filePath), false);
  assert.equal(coordinator.getStats().retainedFiles, 0);
  assert.equal(coordinator.getStats().activeFiles, 0);

  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator evicts oldest retained entries (LRU) under slot pressure, disk pressure, and TTL expiry without deadlock', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-retain-lru-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-lru',
    maxConcurrentFiles: 2,
    maxDiskBytes: 600,
    retainFailedTtlMs: 5000
  });

  const stageAndFail = async (id, size) => {
    const key = `mega://file/${id}`;
    const meta = { nodeId: id, fileName: `${id}.mkv`, fileSize: size };
    coordinator.registerFilePlan(key, meta, ['vidmoly.me'], { autoPrefetch: false });
    const staged = await coordinator.acquireStagedFile(key, async (destPath) => {
      await fsp.writeFile(destPath, Buffer.alloc(size, 0x31));
      return { filePath: destPath, fileSize: size, fileName: meta.fileName };
    }, { hoster: 'vidmoly.me', leaseId: `lease-${id}` });
    const rel = await coordinator.releaseHoster(key, 'vidmoly.me', { leaseId: `lease-${id}`, preserveOnError: true });
    assert.equal(rel.retained, true);
    return staged;
  };

  const s1 = await stageAndFail('LRU1', 250);
  const s2 = await stageAndFail('LRU2', 250);
  assert.equal(fs.existsSync(s1.filePath), true);
  assert.equal(fs.existsSync(s2.filePath), true);
  assert.equal(coordinator.getStats().retainedFiles, 2);

  coordinator.registerFilePlan('mega://file/NEW1', { nodeId: 'NEW1', fileName: 'new1.mkv', fileSize: 250 }, ['vidmoly.me'], { autoPrefetch: false });
  const sNew1 = await coordinator.acquireStagedFile('mega://file/NEW1', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(250, 0x32));
    return { filePath: destPath, fileSize: 250, fileName: 'new1.mkv' };
  }, { hoster: 'vidmoly.me', leaseId: 'lease-new1' });

  assert.equal(fs.existsSync(s1.filePath), false);
  assert.equal(fs.existsSync(s2.filePath), true);
  assert.equal(fs.existsSync(sNew1.filePath), true);
  assert.equal(coordinator.getStats().retainedFiles, 1);

  coordinator.registerFilePlan('mega://file/BIG1', { nodeId: 'BIG1', fileName: 'big1.mkv', fileSize: 350 }, ['vidmoly.me'], { autoPrefetch: false });
  const sBig = await coordinator.acquireStagedFile('mega://file/BIG1', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(350, 0x33));
    return { filePath: destPath, fileSize: 350, fileName: 'big1.mkv' };
  }, { hoster: 'vidmoly.me', leaseId: 'lease-big1' });

  assert.equal(fs.existsSync(s2.filePath), false);
  assert.equal(fs.existsSync(sBig.filePath), true);
  assert.equal(coordinator.getStats().retainedFiles, 0);
  await coordinator.cleanupBatch();

  const ttlCoord = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-ttl',
    maxConcurrentFiles: 2,
    maxDiskBytes: 1024,
    retainFailedTtlMs: 60
  });
  ttlCoord.registerFilePlan('mega://file/TTL1', { nodeId: 'TTL1', fileName: 'ttl1.mkv', fileSize: 128 }, ['vidmoly.me'], { autoPrefetch: false });
  const ttlStaged = await ttlCoord.acquireStagedFile('mega://file/TTL1', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(128, 0x34));
    return { filePath: destPath, fileSize: 128, fileName: 'ttl1.mkv' };
  }, { hoster: 'vidmoly.me', leaseId: 'lease-ttl1' });
  await ttlCoord.releaseHoster('mega://file/TTL1', 'vidmoly.me', { leaseId: 'lease-ttl1', preserveOnError: true });
  assert.equal(fs.existsSync(ttlStaged.filePath), true);

  await waitForCondition(() => !fs.existsSync(ttlStaged.filePath) && ttlCoord.getStats().activeFiles === 0, 1500, 15);
  assert.equal(ttlCoord.getStats().retainedFiles, 0);
  assert.equal(ttlCoord.getStats().activeFiles, 0);
  await ttlCoord.cleanupBatch();
});

test('MegaStageCoordinator cross-batch retry cache reuses failed files across batches, enforces disk cap, recovers missing files, and clears on abort or orphan cleanup', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-crossbatch-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const batch1 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-one',
    maxConcurrentFiles: 4,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });

  const k1 = 'mega://file/CB1';
  const k2 = 'mega://file/CB2';
  const m1 = { nodeId: 'CB1', fileName: 'Show.S01E01.mkv', fileSize: 300 };
  const m2 = { nodeId: 'CB2', fileName: 'Show.S01E02.mkv', fileSize: 300 };
  batch1.registerFilePlan(k1, m1, ['vidmoly.me'], { autoPrefetch: false });
  batch1.registerFilePlan(k2, m2, ['vidmoly.me'], { autoPrefetch: false });

  let downloads = 0;
  const dlFn = async (destPath, ctx) => {
    downloads += 1;
    const size = Number(ctx && ctx.meta && ctx.meta.fileSize) || 300;
    await fsp.writeFile(destPath, Buffer.alloc(size, 0x51));
    return { filePath: destPath, fileSize: size, fileName: path.basename(destPath) };
  };

  await batch1.acquireStagedFile(k1, dlFn, { hoster: 'vidmoly.me', leaseId: 'b1-1' });
  await batch1.acquireStagedFile(k2, dlFn, { hoster: 'vidmoly.me', leaseId: 'b1-2' });
  assert.equal(downloads, 2);

  await batch1.releaseHoster(k1, 'vidmoly.me', { leaseId: 'b1-1', preserveOnError: true });
  await batch1.releaseHoster(k2, 'vidmoly.me', { leaseId: 'b1-2', preserveOnError: true });
  await batch1.cleanupBatch({ preserveRetained: true });
  assert.equal(fs.existsSync(batch1.batchDir), false);

  const batch2 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-two',
    maxConcurrentFiles: 1,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });

  batch2.registerFilePlan(k1, m1, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  batch2.registerFilePlan(k2, m2, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  assert.equal(batch2.getStats().readyFiles, 1);

  const b2Ready1 = await batch2.acquireReadyIfVerified(k1, { leaseId: 'b2-1' });
  assert.ok(b2Ready1);
  assert.equal(fs.existsSync(b2Ready1.filePath), true);
  assert.ok(b2Ready1.filePath.length + 8 <= 248);
  assert.equal(downloads, 2);

  await batch2.releaseHoster(k1, 'vidmoly.me', { leaseId: 'b2-1', preserveOnError: false });
  assert.equal(fs.existsSync(b2Ready1.filePath), false);

  const b2Staged2 = await batch2.acquireStagedFile(k2, dlFn, { hoster: 'vidmoly.me', leaseId: 'b2-2', meta: m2 });
  assert.ok(b2Staged2);
  assert.equal(downloads, 2);

  await fsp.unlink(b2Staged2.filePath);
  await batch2.releaseHoster(k2, 'vidmoly.me', { leaseId: 'b2-2', preserveOnError: true });
  await batch2.cleanupBatch({ preserveRetained: true });

  const batch3 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-three',
    maxConcurrentFiles: 2,
    maxDiskBytes: 600,
    retainFailedTtlMs: 60_000
  });
  batch3.registerFilePlan(k2, m2, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  const redownloaded = await batch3.acquireStagedFile(k2, dlFn, { hoster: 'vidmoly.me', leaseId: 'b3-2', meta: m2 });
  assert.equal(downloads, 3);
  assert.equal(fs.existsSync(redownloaded.filePath), true);
  await batch3.releaseHoster(k2, 'vidmoly.me', { leaseId: 'b3-2', preserveOnError: true });
  await batch3.cleanupBatch({ preserveRetained: true });

  const batch4 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-four',
    maxConcurrentFiles: 2,
    maxDiskBytes: 500,
    retainFailedTtlMs: 60_000
  });
  const kOther = 'mega://file/OTHER1';
  const mOther = { nodeId: 'OTHER1', fileName: 'Other.mkv', fileSize: 400 };
  batch4.registerFilePlan(kOther, mOther, ['voe.sx'], { autoPrefetch: false });
  const otherRes = await batch4.acquireStagedFile(kOther, dlFn, { hoster: 'voe.sx', leaseId: 'b4-1', meta: mOther });
  assert.equal(fs.existsSync(otherRes.filePath), true);
  assert.equal(downloads, 4);
  await batch4.cleanupBatch({ preserveRetained: false, clearRetryCache: true });

  const stageRoot = path.join(tempRoot, '.mhu-mega-stage');
  assert.equal(fs.existsSync(stageRoot), false);
});

test('UploadManager end-to-end retains failed MEGA staged files for mid-batch addJobs retry and post-batch retry without MEGA re-download, and clears cache on cancel', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-um-retain-e2e-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const downloadsByNode = new Map();
  const downloadMegaFileToPath = async (meta, destPath) => {
    downloadsByNode.set(meta.nodeId, (downloadsByNode.get(meta.nodeId) || 0) + 1);
    const size = Number(meta.fileSize) || 512;
    await fsp.writeFile(destPath, Buffer.alloc(size, 0x62));
    return { filePath: destPath, fileSize: size, mode: 'hybrid', stage: 'hybrid' };
  };

  const makeTask = (jobId, nodeId, hoster) => ({
    jobId,
    hoster,
    accountId: 'acc-1',
    sourceType: 'mega',
    file: `mega://file/${nodeId}`,
    displayName: `${nodeId}.mkv`,
    megaMeta: {
      canonicalFileKey: `mega://file/${nodeId}`,
      nodeId,
      fileName: `${nodeId}.mkv`,
      fileSize: 512,
      sourceKind: 'file'
    }
  });

  const holdGate = createDeferred();
  const aSettled = createDeferred();
  let aSettledCount = 0;
  let aVmAttempts = 0;

  const manager1 = new UploadManager(
    {
      'vidmoly.me': { parallelCount: 2, retries: 0 },
      'voe.sx': { parallelCount: 2, retries: 0 }
    },
    {
      mega: {
        tempDir: tempRoot,
        downloadMode: 'direct-only',
        maxConcurrentFiles: 8,
        maxActiveMegaDownloads: 2,
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  const m1Progress = [];
  manager1.on('progress', (ev) => {
    m1Progress.push(ev);
    if ((ev.jobId === 'a-vm' || ev.jobId === 'a-voe') && (ev.status === 'done' || ev.status === 'error')) {
      aSettledCount += 1;
      if (aSettledCount === 2) aSettled.resolve();
    }
  });

  manager1._executeUpload = async (task) => {
    if (task.jobId === 'hold-1') {
      await holdGate.promise;
    }
    if (task.jobId === 'a-vm') {
      aVmAttempts += 1;
      if (aVmAttempts === 1) {
        const err = new Error('Upload zu vidmoly.me wurde nicht bestätigt');
        err.hosterTransient = true;
        throw err;
      }
    }
    if (task.jobId === 'b-vm') {
      const err = new Error('Upload zu vidmoly.me wurde nicht bestätigt');
      err.hosterTransient = true;
      throw err;
    }
    assert.equal(fs.existsSync(task.file), true);
    return {
      download_url: `https://${task.hoster}/w/${task.jobId}`,
      embed_url: `https://${task.hoster}/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const b1Promise = manager1.startBatch([
    makeTask('hold-1', 'HOLD', 'voe.sx'),
    makeTask('a-vm', 'EPA', 'vidmoly.me'),
    makeTask('a-voe', 'EPA', 'voe.sx'),
    makeTask('b-vm', 'EPB', 'vidmoly.me')
  ]);

  await aSettled.promise;
  assert.equal(downloadsByNode.get('EPA'), 1);

  const retryEventsStart = m1Progress.length;
  const addRes = manager1.addJobs([makeTask('a-vm', 'EPA', 'vidmoly.me')]);
  assert.equal(addRes.added, 1);

  holdGate.resolve();
  await b1Promise;

  assert.equal(downloadsByNode.get('EPA'), 1);
  assert.equal(downloadsByNode.get('EPB'), 1);
  const midBatchRetryEvents = m1Progress.slice(retryEventsStart).filter(e => e.jobId === 'a-vm');
  assert.equal(midBatchRetryEvents.some(e => e.megaPhase === 'downloading'), false);
  assert.equal(midBatchRetryEvents.some(e => e.status === 'done'), true);

  const manager2 = new UploadManager(
    { 'vidmoly.me': { parallelCount: 2, retries: 0 } },
    {
      mega: {
        tempDir: tempRoot,
        downloadMode: 'direct-only',
        maxConcurrentFiles: 8,
        maxActiveMegaDownloads: 2,
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  const m2Progress = [];
  manager2.on('progress', (ev) => m2Progress.push(ev));
  manager2._executeUpload = async (task) => {
    assert.equal(fs.existsSync(task.file), true);
    return {
      download_url: `https://${task.hoster}/w/${task.jobId}`,
      embed_url: `https://${task.hoster}/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  let m2Summary = null;
  manager2.once('batch-done', (s) => { m2Summary = s; });
  await manager2.startBatch([makeTask('b-vm', 'EPB', 'vidmoly.me')]);

  assert.equal(downloadsByNode.get('EPB'), 1);
  assert.equal(m2Summary.succeeded, 1);
  assert.equal(m2Summary.failed, 0);
  assert.equal(m2Progress.some(e => e.jobId === 'b-vm' && e.megaPhase === 'downloading'), false);
  assert.equal(m2Progress.some(e => e.jobId === 'b-vm' && e.megaPhase === 'staged-ready'), true);
  assert.equal(fs.existsSync(path.join(tempRoot, '.mhu-mega-stage')), false);

  const manager3 = new UploadManager(
    { 'vidmoly.me': { parallelCount: 1, retries: 0 } },
    { mega: { tempDir: tempRoot, downloadMode: 'direct-only', preferVoeNative: false, byseViaVoeChain: false } },
    {},
    { downloadMegaFileToPath }
  );
  manager3._executeUpload = async () => {
    const err = new Error('Upload zu vidmoly.me wurde nicht bestätigt');
    err.hosterTransient = true;
    throw err;
  };
  await manager3.startBatch([makeTask('c-vm', 'EPC', 'vidmoly.me')]);
  assert.equal(fs.existsSync(path.join(tempRoot, '.mhu-mega-stage', 'rc')), true);

  const cancelStarted = createDeferred();
  const manager4 = new UploadManager(
    { 'voe.sx': { parallelCount: 1, retries: 0 } },
    { mega: { tempDir: tempRoot, downloadMode: 'direct-only', preferVoeNative: false, byseViaVoeChain: false } },
    {},
    {
      downloadMegaFileToPath: async (_meta, _destPath, opts) => {
        cancelStarted.resolve();
        await new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
    }
  );
  const b4Promise = manager4.startBatch([makeTask('d-voe', 'EPD', 'voe.sx')]);
  await cancelStarted.promise;
  manager4.cancel();
  await b4Promise;
  assert.equal(fs.existsSync(path.join(tempRoot, '.mhu-mega-stage')), false);
});

test('MegaStageCoordinator delayed retry-cache claim above half maxDiskBytes avoids self-deadlock and preserves healthy neighbor cache entries', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-selfbudget-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const k1 = 'mega://file/D1';
  const k2 = 'mega://file/D2';
  const k3 = 'mega://file/D3';
  const m1 = { nodeId: 'D1', fileName: 'd1.mkv', fileSize: 200 };
  const m2 = { nodeId: 'D2', fileName: 'd2.mkv', fileSize: 600 };
  const m3 = { nodeId: 'D3', fileName: 'd3.mkv', fileSize: 200 };

  let downloads = 0;
  const dlFn = async (destPath, ctx) => {
    downloads += 1;
    const size = Number(ctx && ctx.meta && ctx.meta.fileSize) || 200;
    await fsp.writeFile(destPath, Buffer.alloc(size, 0x77));
    return { filePath: destPath, fileSize: size, fileName: path.basename(destPath) };
  };

  const batch1 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'self-batch-1',
    maxConcurrentFiles: 3,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });
  batch1.registerFilePlan(k1, m1, ['vidmoly.me'], { autoPrefetch: false });
  batch1.registerFilePlan(k2, m2, ['vidmoly.me'], { autoPrefetch: false });
  batch1.registerFilePlan(k3, m3, ['vidmoly.me'], { autoPrefetch: false });

  await batch1.acquireStagedFile(k1, dlFn, { hoster: 'vidmoly.me', leaseId: 'l1' });
  await batch1.acquireStagedFile(k2, dlFn, { hoster: 'vidmoly.me', leaseId: 'l2' });
  await batch1.acquireStagedFile(k3, dlFn, { hoster: 'vidmoly.me', leaseId: 'l3' });
  assert.equal(downloads, 3);

  await batch1.releaseHoster(k1, 'vidmoly.me', { leaseId: 'l1', preserveOnError: true });
  await batch1.releaseHoster(k2, 'vidmoly.me', { leaseId: 'l2', preserveOnError: true });
  await batch1.releaseHoster(k3, 'vidmoly.me', { leaseId: 'l3', preserveOnError: true });
  await batch1.cleanupBatch({ preserveRetained: true });

  const batch2 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'self-batch-2',
    maxConcurrentFiles: 1,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });
  batch2.registerFilePlan(k1, m1, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  batch2.registerFilePlan(k2, m2, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  batch2.registerFilePlan(k3, m3, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });

  const s1 = await batch2.acquireReadyIfVerified(k1, { leaseId: 'b2-l1' });
  assert.ok(s1);
  await batch2.releaseHoster(k1, 'vidmoly.me', { leaseId: 'b2-l1', preserveOnError: false });

  const s2 = await batch2.acquireStagedFile(k2, dlFn, { hoster: 'vidmoly.me', leaseId: 'b2-l2', meta: m2 });
  assert.ok(s2);
  assert.equal(fs.existsSync(s2.filePath), true);
  assert.equal(downloads, 3);
  await batch2.releaseHoster(k2, 'vidmoly.me', { leaseId: 'b2-l2', preserveOnError: false });

  const s3 = await batch2.acquireStagedFile(k3, dlFn, { hoster: 'vidmoly.me', leaseId: 'b2-l3', meta: m3 });
  assert.ok(s3);
  assert.equal(fs.existsSync(s3.filePath), true);
  assert.equal(downloads, 3);
  await batch2.releaseHoster(k3, 'vidmoly.me', { leaseId: 'b2-l3', preserveOnError: false });
  await batch2.cleanupBatch({ preserveRetained: true });

  const batchA = new MegaStageCoordinator({
    tempRoot,
    batchId: 'overwrite-a',
    maxConcurrentFiles: 2,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });
  batchA.registerFilePlan(k1, m1, ['vidmoly.me'], { autoPrefetch: false });
  await batchA.acquireStagedFile(k1, dlFn, { hoster: 'vidmoly.me', leaseId: 'oa-1' });
  await batchA.releaseHoster(k1, 'vidmoly.me', { leaseId: 'oa-1', preserveOnError: true });
  await batchA.cleanupBatch({ preserveRetained: true });
  const rcDir = path.join(tempRoot, '.mhu-mega-stage', 'rc');
  const firstRcDirs = await fsp.readdir(rcDir);
  assert.equal(firstRcDirs.length, 1);

  const batchB = new MegaStageCoordinator({
    tempRoot,
    batchId: 'overwrite-b',
    maxConcurrentFiles: 2,
    maxDiskBytes: 1000,
    retainFailedTtlMs: 60_000
  });
  const m1New = { nodeId: 'D1', fileName: 'd1.mkv', fileSize: 250 };
  batchB.registerFilePlan(k1, m1New, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  await batchB.acquireStagedFile(k1, dlFn, { hoster: 'vidmoly.me', leaseId: 'ob-1', meta: m1New });
  await batchB.releaseHoster(k1, 'vidmoly.me', { leaseId: 'ob-1', preserveOnError: true });
  await batchB.cleanupBatch({ preserveRetained: true });
  const secondRcDirs = await fsp.readdir(rcDir);
  assert.equal(secondRcDirs.length, 1);
  assert.notEqual(secondRcDirs[0], firstRcDirs[0]);
});
