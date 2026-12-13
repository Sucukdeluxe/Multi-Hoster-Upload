'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const UploadManager = require('../lib/upload-manager');
const { MegaStageCoordinator } = require('../lib/mega-stage-coordinator');
const { pruneOldestTerminalJobs } = require('../lib/queue-prune');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMegaTask(index, hoster) {
  const nodeId = `NODE${String(index).padStart(4, '0')}`;
  const canonicalFileKey = `mega://file/${nodeId}`;
  return {
    jobId: `job-${index}-${hoster}`,
    hoster,
    accountId: `acc-${hoster}`,
    file: canonicalFileKey,
    sourceType: 'mega',
    megaMeta: {
      nodeId,
      folderId: null,
      fileName: `Episode_${String(index).padStart(2, '0')}.mkv`,
      fileSize: 1024,
      sourceKind: 'file',
      canonicalFileKey,
      rawUrl: `https://mega.nz/file/${nodeId}#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      redactedUrl: `https://mega.nz/file/${nodeId}#<redacted>`
    }
  };
}

test('AB-BA deadlock fix: globalSemaphore and MegaStageCoordinator complete under Doodstream outage without deadlock', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-abba-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const downloadMegaFileToPath = async (meta, destPath) => {
    await new Promise((r) => setTimeout(r, 5));
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const buf = Buffer.alloc(1024, 0x41);
    await fsp.writeFile(destPath, buf);
    return { filePath: destPath, fileSize: buf.length, fileName: meta.fileName };
  };

  const manager = new UploadManager(
    {
      'byse.sx': { parallelCount: 2, retries: 0 },
      'doodstream.com': { parallelCount: 2, retries: 0 }
    },
    {
      parallelUploadCount: 2,
      mega: {
        maxConcurrentFiles: 2,
        maxDiskGb: 5,
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  let maxObservedGlobal = 0;
  let maxObservedHoster = { 'byse.sx': 0, 'doodstream.com': 0 };

  manager._executeUpload = async (task) => {
    if (manager.globalSemaphore) {
      maxObservedGlobal = Math.max(maxObservedGlobal, manager.globalSemaphore.active);
    }
    const hSem = manager.semaphores[task.hoster];
    if (hSem) {
      maxObservedHoster[task.hoster] = Math.max(maxObservedHoster[task.hoster], hSem.active);
    }
    assert.equal(fs.existsSync(task.file), true, `staged file missing for ${task.jobId}`);
    if (task.hoster === 'doodstream.com') {
      await new Promise((r) => setTimeout(r, 25));
      const err = new Error('Doodstream temporary outage');
      err.hosterTransient = true;
      throw err;
    }
    await new Promise((r) => setTimeout(r, 5));
    return {
      download_url: `https://byse.sx/d/${task.jobId}`,
      embed_url: `https://byse.sx/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const tasks = [
    makeMegaTask(1, 'byse.sx'),
    makeMegaTask(2, 'byse.sx'),
    makeMegaTask(3, 'byse.sx'),
    makeMegaTask(4, 'byse.sx'),
    makeMegaTask(5, 'byse.sx'),
    makeMegaTask(6, 'byse.sx'),
    makeMegaTask(1, 'doodstream.com'),
    makeMegaTask(2, 'doodstream.com'),
    makeMegaTask(3, 'doodstream.com'),
    makeMegaTask(4, 'doodstream.com'),
    makeMegaTask(5, 'doodstream.com'),
    makeMegaTask(6, 'doodstream.com')
  ];

  let summary = null;
  manager.once('batch-done', (s) => {
    summary = s;
  });

  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('AB-BA deadlock timeout')), 5000);
    timer.unref();
  });

  await Promise.race([manager.startBatch(tasks), timeout]);

  assert.ok(summary);
  assert.equal(summary.total, 12);
  assert.equal(summary.succeeded, 6);
  assert.equal(summary.failed, 6);
  assert.ok(maxObservedGlobal <= 2);
  assert.ok(maxObservedHoster['byse.sx'] <= 2);
  assert.ok(maxObservedHoster['doodstream.com'] <= 2);
  assert.equal(manager.globalSemaphore.active, 0);
  assert.equal(manager.globalSemaphore.pending, 0);
  assert.equal(manager.semaphores['byse.sx'].active, 0);
  assert.equal(manager.semaphores['byse.sx'].pending, 0);
  assert.equal(manager.semaphores['doodstream.com'].active, 0);
  assert.equal(manager.semaphores['doodstream.com'].pending, 0);
});

test('AB-BA slot discipline: slots are released during Mega staging and re-acquired before upload, balanced on abort', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-slots-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const stageStarted = createDeferred();
  const stageGate = createDeferred();
  let slotsDuringStage = null;
  let slotsDuringUpload = null;

  const downloadMegaFileToPath = async (meta, destPath, ctx) => {
    slotsDuringStage = {
      global: manager.globalSemaphore.active,
      hoster: manager.semaphores['byse.sx'].active
    };
    stageStarted.resolve();
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (ctx.signal && ctx.signal.aborted) {
        onAbort();
        return;
      }
      if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
      stageGate.promise.then(() => {
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const buf = Buffer.alloc(512, 0x42);
    await fsp.writeFile(destPath, buf);
    return { filePath: destPath, fileSize: buf.length, fileName: meta.fileName };
  };

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {
      parallelUploadCount: 1,
      mega: {
        maxConcurrentFiles: 2,
        maxDiskGb: 5,
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  manager._executeUpload = async (task) => {
    slotsDuringUpload = {
      global: manager.globalSemaphore.active,
      hoster: manager.semaphores['byse.sx'].active
    };
    return {
      download_url: `https://byse.sx/d/${task.jobId}`,
      embed_url: `https://byse.sx/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const batchPromise = manager.startBatch([makeMegaTask(1, 'byse.sx')]);
  await stageStarted.promise;
  assert.deepEqual(slotsDuringStage, { global: 0, hoster: 0 });
  stageGate.resolve();
  await batchPromise;
  assert.deepEqual(slotsDuringUpload, { global: 1, hoster: 1 });
  assert.equal(manager.globalSemaphore.active, 0);
  assert.equal(manager.semaphores['byse.sx'].active, 0);

  const abortStageStarted = createDeferred();
  const abortManager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {
      parallelUploadCount: 1,
      mega: {
        maxConcurrentFiles: 2,
        maxDiskGb: 5,
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {},
    {
      downloadMegaFileToPath: async (_meta, _destPath, ctx) => {
        abortStageStarted.resolve();
        await new Promise((_, reject) => {
          const onAbort = () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (ctx.signal && ctx.signal.aborted) onAbort();
          else if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  );

  const abortTask = makeMegaTask(2, 'byse.sx');
  const abortBatchPromise = abortManager.startBatch([abortTask]);
  await abortStageStarted.promise;
  abortManager.cancelJobs([abortTask.jobId]);
  await abortBatchPromise;

  assert.equal(abortManager.globalSemaphore.active, 0);
  assert.equal(abortManager.semaphores['byse.sx'].active, 0);
});

test('Mid-cleanup addJobs returns 0 and batch-ending without throwing or calling disposed coordinator', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cleanup-add-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const cleanupEntered = createDeferred();
  const cleanupGate = createDeferred();
  let registerCallsAfterCleanup = 0;
  let cleanupStarted = false;

  const downloadMegaFileToPath = async (meta, destPath) => {
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const buf = Buffer.alloc(256, 0x43);
    await fsp.writeFile(destPath, buf);
    return { filePath: destPath, fileSize: buf.length, fileName: meta.fileName };
  };

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 2, retries: 0 } },
    {
      mega: {
        maxConcurrentFiles: 2,
        maxDiskGb: 5,
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  const origEnsure = manager._ensureMegaStageCoordinator.bind(manager);
  manager._ensureMegaStageCoordinator = (batchId) => {
    const coord = origEnsure(batchId);
    if (!coord._wrappedForTest) {
      coord._wrappedForTest = true;
      const origRegister = coord.registerFilePlan.bind(coord);
      coord.registerFilePlan = (...args) => {
        if (cleanupStarted) registerCallsAfterCleanup += 1;
        return origRegister(...args);
      };
      const origCleanup = coord.cleanupBatch.bind(coord);
      coord.cleanupBatch = async () => {
        cleanupStarted = true;
        coord._disposed = true;
        cleanupEntered.resolve();
        await cleanupGate.promise;
        return origCleanup();
      };
    }
    return coord;
  };

  const executedJobIds = [];
  manager._executeUpload = async (task) => {
    executedJobIds.push(task.jobId);
    return {
      download_url: `https://byse.sx/d/${task.jobId}`,
      embed_url: `https://byse.sx/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  let summary = null;
  manager.once('batch-done', (s) => {
    summary = s;
  });

  const firstTask = makeMegaTask(1, 'byse.sx');
  const lateTask = makeMegaTask(2, 'byse.sx');

  const batchPromise = manager.startBatch([firstTask]);
  await cleanupEntered.promise;

  assert.equal(manager.running, true);
  assert.equal(manager._acceptingAdditionalJobs, false);
  assert.equal(manager._megaStageCoordinator._disposed, true);

  const lateResult = manager.addJobs([lateTask]);
  assert.deepEqual(lateResult, { added: 0, alreadyInBatchJobIds: [], rejected: 'batch-ending' });
  assert.equal(registerCallsAfterCleanup, 0);
  assert.equal(manager._additionalPromises.length, 0);

  cleanupGate.resolve();
  await batchPromise;

  assert.ok(summary);
  assert.equal(summary.total, 1);
  assert.equal(summary.succeeded, 1);
  assert.deepEqual(executedJobIds, [firstTask.jobId]);

  const afterDoneResult = manager.addJobs([makeMegaTask(3, 'byse.sx')]);
  assert.deepEqual(afterDoneResult, { added: 0, alreadyInBatchJobIds: [], rejected: 'batch-ending' });
});

test('MegaStageCoordinator _finalizeCleanup race: concurrent re-registration gets fresh intact nodeDir', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-race-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-race',
    maxConcurrentFiles: 2,
    maxDiskBytes: 1024 * 1024 * 10
  });

  const key = 'mega://file/RACE001';
  const meta = { nodeId: 'RACE001', fileName: 'clip.mkv', fileSize: 128 };
  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const firstEntry = coordinator._plans.get(key);

  const firstStaged = await coordinator.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.from('first-generation-payload'));
    return { filePath: destPath, fileSize: 24, fileName: 'clip.mkv' };
  });
  assert.equal(fs.existsSync(firstStaged.filePath), true);

  const deleteStarted = createDeferred();
  const deleteGate = createDeferred();
  const origDeleteEntryFiles = coordinator._deleteEntryFiles.bind(coordinator);
  let intercepted = false;
  coordinator._deleteEntryFiles = async (entry) => {
    if (!intercepted && entry === firstEntry) {
      intercepted = true;
      deleteStarted.resolve();
      await deleteGate.promise;
    }
    return origDeleteEntryFiles(entry);
  };

  const releasePromise = coordinator.releaseHoster(key, 'byse.sx');
  await deleteStarted.promise;

  assert.equal(firstEntry.state, 'cleaned');
  assert.equal(coordinator._plans.has(key), false);

  coordinator.registerFilePlan(key, meta, ['voe.sx']);
  const secondEntry = coordinator._plans.get(key);
  assert.ok(secondEntry);
  assert.notEqual(secondEntry, firstEntry);
  assert.notEqual(secondEntry.nodeDir, firstEntry.nodeDir);

  const secondStaged = await coordinator.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.from('second-generation-payload'));
    return { filePath: destPath, fileSize: 25, fileName: 'clip.mkv' };
  });
  assert.equal(secondStaged.filePath, secondEntry.filePath);
  assert.equal(fs.existsSync(secondStaged.filePath), true);

  deleteGate.resolve();
  const releaseResult = await releasePromise;
  assert.equal(releaseResult.deleted, true);

  assert.equal(fs.existsSync(firstEntry.nodeDir), false);
  assert.equal(fs.existsSync(secondEntry.nodeDir), true);
  assert.equal(fs.existsSync(secondEntry.filePath), true);
  assert.equal(await fsp.readFile(secondEntry.filePath, 'utf8'), 'second-generation-payload');
  assert.equal(coordinator._plans.get(key), secondEntry);

  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator registerFilePlan never reuses a cleaned entry', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-cleaned-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({ tempRoot, batchId: 'batch-cleaned' });
  const key = 'mega://file/CLEAN001';
  const meta = { nodeId: 'CLEAN001', fileName: 'a.mkv', fileSize: 64 };
  coordinator.registerFilePlan(key, meta, ['byse.sx']);
  const staleEntry = coordinator._plans.get(key);
  staleEntry.state = 'cleaned';

  coordinator.registerFilePlan(key, meta, ['doodstream.com']);
  const freshEntry = coordinator._plans.get(key);
  assert.notEqual(freshEntry, staleEntry);
  assert.equal(freshEntry.state, 'planned');
  assert.notEqual(freshEntry.nodeDir, staleEntry.nodeDir);
  assert.deepEqual([...freshEntry.remainingHosters], ['doodstream.com']);

  await coordinator.cleanupBatch();
});

test('pruneOldestTerminalJobs preserves all 500 error jobs over done jobs in a 2000-job batch', () => {
  const hosters = ['byse.sx', 'voe.sx', 'vidmoly.me', 'doodstream.com'];
  const jobs = [];
  for (let fileIdx = 1; fileIdx <= 500; fileIdx++) {
    for (const hoster of hosters) {
      jobs.push({
        id: `job-${fileIdx}-${hoster}`,
        hoster,
        status: hoster === 'doodstream.com' ? 'error' : 'done'
      });
    }
  }

  const result = pruneOldestTerminalJobs(jobs, 500);
  assert.ok(result);
  assert.equal(result.kept.length, 500);
  assert.equal(result.dropped.length, 1500);

  const keptErrors = result.kept.filter((j) => j.status === 'error');
  const droppedErrors = result.dropped.filter((j) => j.status === 'error');
  assert.equal(keptErrors.length, 500);
  assert.equal(droppedErrors.length, 0);
  assert.equal(result.kept[0].id, 'job-1-doodstream.com');
  assert.equal(result.kept[499].id, 'job-500-doodstream.com');
});

test('pruneOldestTerminalJobs prunes done, skipped, and aborted before error while preserving non-terminal jobs', () => {
  const jobs = [
    { id: 'err-1', status: 'error' },
    { id: 'done-1', status: 'done' },
    { id: 'active-1', status: 'uploading' },
    { id: 'skip-1', status: 'skipped' },
    { id: 'err-2', status: 'error' },
    { id: 'abort-1', status: 'aborted' },
    { id: 'queued-1', status: 'queued' },
    { id: 'done-2', status: 'done' }
  ];

  const result = pruneOldestTerminalJobs(jobs, 3);
  assert.ok(result);
  assert.deepEqual(
    result.dropped.map((j) => j.id),
    ['done-1', 'skip-1', 'abort-1']
  );
  assert.deepEqual(
    result.kept.map((j) => j.id),
    ['err-1', 'active-1', 'err-2', 'queued-1', 'done-2']
  );

  const errorOnlyJobs = Array.from({ length: 600 }, (_, i) => ({
    id: `err-${i + 1}`,
    status: 'error'
  }));
  const errorPruned = pruneOldestTerminalJobs(errorOnlyJobs, 500);
  assert.ok(errorPruned);
  assert.equal(errorPruned.dropped.length, 100);
  assert.equal(errorPruned.kept.length, 500);
  assert.equal(errorPruned.dropped[0].id, 'err-1');
  assert.equal(errorPruned.kept[0].id, 'err-101');
  assert.equal(errorPruned.kept[499].id, 'err-600');

  assert.equal(pruneOldestTerminalJobs(jobs, 6), null);
});
