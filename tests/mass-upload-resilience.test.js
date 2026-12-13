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

test('cancel() immediately sets _acceptingAdditionalJobs=false, skips pre-start MEGA planning, and prevents resumeAfterActive from clearing stopAfterActive', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cancel-life-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const localFile = path.join(tempRoot, 'sample.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(128, 0x41));

  const uploadStarted = createDeferred();
  const unwindGate = createDeferred();
  const activeManager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'a1', authType: 'api', apiKey: 'k1' }] }
  );
  activeManager._executeUpload = async (_task, _cb, signal) => {
    uploadStarted.resolve();
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve, { once: true });
    });
    await unwindGate.promise;
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  };

  const batchPromise = activeManager.startBatch([{
    jobId: 'j-active',
    hoster: 'byse.sx',
    accountId: 'a1',
    apiKey: 'k1',
    file: localFile
  }]);
  await uploadStarted.promise;

  activeManager.cancel();
  assert.equal(activeManager._acceptingAdditionalJobs, false);
  assert.deepEqual(
    activeManager.addJobs([{ jobId: 'j-late', hoster: 'byse.sx', accountId: 'a1', apiKey: 'k1', file: localFile }]),
    { added: 0, alreadyInBatchJobIds: [], rejected: 'batch-ending' }
  );
  unwindGate.resolve();
  await batchPromise;

  let megaDownloadsStarted = 0;
  const preCancelManager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    { mega: { smartProxyEnabled: false, tempDir: tempRoot } },
    {},
    {
      downloadMegaFileToPath: async () => {
        megaDownloadsStarted += 1;
        throw new Error('must not start mega download after pre-start cancel');
      }
    }
  );
  preCancelManager.cancel();
  assert.equal(preCancelManager._acceptingAdditionalJobs, false);
  let preSummary = null;
  preCancelManager.once('batch-done', (s) => { preSummary = s; });
  await preCancelManager.startBatch([makeMegaTask(91, 'byse.sx')]);
  assert.equal(megaDownloadsStarted, 0);
  assert.equal(preCancelManager._megaStageCoordinator, null);
  assert.equal(preSummary.total, 1);
  assert.equal(preSummary.files[0].results[0].status, 'aborted');

  const raceStarted = createDeferred();
  const raceUnwind = createDeferred();
  const raceManager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'a1', authType: 'api', apiKey: 'k1' }] }
  );
  raceManager._executeUpload = async (_task, _cb, signal) => {
    raceStarted.resolve();
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve, { once: true });
    });
    await raceUnwind.promise;
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  };

  const raceBatch = raceManager.startBatch([{
    jobId: 'j-race',
    hoster: 'byse.sx',
    accountId: 'a1',
    apiKey: 'k1',
    file: localFile
  }]);
  await raceStarted.promise;
  raceManager.pauseImmediately();
  const resumePromise = raceManager.resumeAfterActive();
  raceManager.cancel();
  raceUnwind.resolve();
  await Promise.all([resumePromise, raceBatch]);
  assert.equal(raceManager.stopAfterActive, true);
});

test('addJobs accepts immediate retry of unwinding cancelled jobId and completes replacement', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-retry-unwind-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const localFile = path.join(tempRoot, 'clip.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(256, 0x42));

  const firstStarted = createDeferred();
  const firstUnwind = createDeferred();
  let runCount = 0;

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 2, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'a1', authType: 'api', apiKey: 'k1' }] }
  );
  manager._executeUpload = async (_task, _cb, signal) => {
    runCount += 1;
    if (runCount === 1) {
      firstStarted.resolve();
      await new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      await firstUnwind.promise;
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    return {
      file_code: 'retriedok1',
      download_url: 'https://byse.sx/d/retriedok1',
      embed_url: 'https://byse.sx/e/retriedok1'
    };
  };

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });

  const task = { jobId: 'j-unwind', hoster: 'byse.sx', accountId: 'a1', apiKey: 'k1', file: localFile };
  const batchPromise = manager.startBatch([task]);
  await firstStarted.promise;

  manager.cancelJobs(['j-unwind']);
  const retryResult = manager.addJobs([{ ...task }]);
  assert.deepEqual(retryResult, { added: 1, alreadyInBatchJobIds: [] });

  firstUnwind.resolve();
  await batchPromise;

  assert.equal(runCount, 2);
  assert.equal(summary.total, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
});

test('finishAfterActive() interrupts 3s retry backoff sleep without launching next attempt', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-finish-retry-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const localFile = path.join(tempRoot, 'retry.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(128, 0x43));

  const retryingEmitted = createDeferred();
  let attempts = 0;

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 2 } },
    {},
    { 'byse.sx': [{ id: 'a1', authType: 'api', apiKey: 'k1' }] }
  );
  manager._executeUpload = async () => {
    attempts += 1;
    const err = new Error('read ECONNRESET');
    err.code = 'ECONNRESET';
    err.transientNetwork = true;
    throw err;
  };
  manager.on('progress', (ev) => {
    if (ev.status === 'retrying') retryingEmitted.resolve();
  });

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });

  const startedAt = Date.now();
  const batchPromise = manager.startBatch([{
    jobId: 'j-retry-stop',
    hoster: 'byse.sx',
    accountId: 'a1',
    apiKey: 'k1',
    file: localFile
  }]);

  await retryingEmitted.promise;
  manager.finishAfterActive();
  await batchPromise;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(attempts, 1);
  assert.ok(elapsedMs < 1500, `expected fast abort during retry sleep, took ${elapsedMs}ms`);
  assert.equal(summary.files[0].results[0].status, 'aborted');
  assert.equal(summary.files[0].results[0].error, 'Warteschlange angehalten');
});

test('pauseImmediately() preserves remoteJobMeta on VOE remote jobs while explicit cancelJobs clears it', async () => {
  const voeAcc = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u@example.test', password: 'pw' };
  const makeRemoteManager = (trackStarted) => new UploadManager(
    { 'voe.sx': { parallelCount: 1, retries: 0 } },
    { mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc] },
    {
      deriveVoeApiKey: async () => 'voe-key-1',
      submitVoeRemoteUpload: async () => ({ queueId: 'q-pause-1', fileCode: 'voepause1', submittedAt: Date.now() }),
      createVoeRemotePoller: () => ({
        track: ({ signal }) => new Promise((_, reject) => {
          trackStarted.resolve();
          const onAbort = () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
        dispose: () => {}
      })
    }
  );

  const pauseTrackStarted = createDeferred();
  const pauseManager = makeRemoteManager(pauseTrackStarted);
  const pauseProgress = [];
  pauseManager.on('progress', (ev) => pauseProgress.push(ev));
  const pauseTask = { ...makeMegaTask(71, 'voe.sx'), accountId: voeAcc.id, authType: 'login', username: voeAcc.username, password: voeAcc.password };
  const pauseBatch = pauseManager.startBatch([pauseTask]);
  await pauseTrackStarted.promise;
  pauseManager.pauseImmediately();
  await pauseBatch;

  const pausedAborted = pauseProgress.find((ev) => ev.status === 'aborted');
  assert.ok(pausedAborted);
  assert.equal(pausedAborted.error, 'Warteschlange angehalten');
  assert.equal(Object.prototype.hasOwnProperty.call(pausedAborted, 'remoteJobMeta'), false);

  const cancelTrackStarted = createDeferred();
  const cancelManager = makeRemoteManager(cancelTrackStarted);
  const cancelProgress = [];
  cancelManager.on('progress', (ev) => cancelProgress.push(ev));
  const cancelTask = { ...makeMegaTask(72, 'voe.sx'), accountId: voeAcc.id, authType: 'login', username: voeAcc.username, password: voeAcc.password };
  const cancelBatch = cancelManager.startBatch([cancelTask]);
  await cancelTrackStarted.promise;
  cancelManager.cancelJobs([cancelTask.jobId]);
  await cancelBatch;

  const cancelledAborted = cancelProgress.find((ev) => ev.status === 'aborted');
  assert.ok(cancelledAborted);
  assert.equal(Object.prototype.hasOwnProperty.call(cancelledAborted, 'remoteJobMeta'), true);
  assert.equal(cancelledAborted.remoteJobMeta, null);
});

test('_baselineCache inserts confirmed file_codes immediately and passes per-job snapshot clones for same-basename Season1/Season2', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-baseline-s1s2-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const s1Dir = path.join(tempRoot, 'Season1');
  const s2Dir = path.join(tempRoot, 'Season2');
  await fsp.mkdir(s1Dir, { recursive: true });
  await fsp.mkdir(s2Dir, { recursive: true });
  const file1 = path.join(s1Dir, '01.mkv');
  const file2 = path.join(s2Dir, '01.mkv');
  await fsp.writeFile(file1, Buffer.from('season1-data'));
  await fsp.writeFile(file2, Buffer.from('season2-data'));

  let prefetchCalls = 0;
  const observedBaselines = [];

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'byse-1', authType: 'api', apiKey: 'byse-key-1' }] },
    {
      prefetchBaseline: async () => {
        prefetchCalls += 1;
        return new Set(['preexisting01']);
      },
      uploadFile: async (_hoster, filePath, _apiKey, _cb, _sig, _thr, opts) => {
        observedBaselines.push(opts.byseBaseline);
        if (filePath === file1) {
          return {
            file_code: 'code_season1_01',
            download_url: 'https://byse.sx/d/code_season1_01',
            embed_url: 'https://byse.sx/e/code_season1_01'
          };
        }
        assert.equal(opts.byseBaseline.has('code_season1_01'), true);
        return {
          file_code: 'code_season2_01',
          download_url: 'https://byse.sx/d/code_season2_01',
          embed_url: 'https://byse.sx/e/code_season2_01'
        };
      }
    }
  );

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });

  await manager.startBatch([
    { jobId: 'j-s1', hoster: 'byse.sx', accountId: 'byse-1', apiKey: 'byse-key-1', file: file1 },
    { jobId: 'j-s2', hoster: 'byse.sx', accountId: 'byse-1', apiKey: 'byse-key-1', file: file2 }
  ]);

  assert.equal(summary.succeeded, 2);
  assert.equal(prefetchCalls, 1);
  assert.equal(observedBaselines.length, 2);
  assert.notEqual(observedBaselines[0], observedBaselines[1]);
  assert.equal(observedBaselines[0].has('preexisting01'), true);
  assert.equal(observedBaselines[0].has('code_season1_01'), false);
  assert.equal(observedBaselines[1].has('preexisting01'), true);
  assert.equal(observedBaselines[1].has('code_season1_01'), true);
});

test('_isTransientNetworkError recognizes TimeoutError directly and in cause chain while rejecting AbortError', () => {
  const manager = new UploadManager({}, {}, {});
  const timeoutErr = new globalThis.DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const wrappedTimeout = new Error('request failed', { cause: timeoutErr });
  const abortErr = new globalThis.DOMException('The operation was aborted', 'AbortError');
  const wrappedAbort = new Error('request failed', { cause: abortErr });

  assert.equal(manager._isTransientNetworkError(timeoutErr), true);
  assert.equal(manager._isTransientNetworkError(wrappedTimeout), true);
  assert.equal(manager._isTransientNetworkError(abortErr), false);
  assert.equal(manager._isTransientNetworkError(wrappedAbort), false);
});

test('stale deleted overrides and mid-batch account removal/edits respect live accountPools', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-pool-live-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const file1 = path.join(tempRoot, 'f1.mp4');
  const file2 = path.join(tempRoot, 'f2.mp4');
  await fsp.writeFile(file1, Buffer.from('one'));
  await fsp.writeFile(file2, Buffer.from('two'));

  const acc1 = { id: 'a1', label: 'A1', authType: 'api', apiKey: 'k1' };
  const deletedAcc2 = { id: 'a2', label: 'A2', authType: 'api', apiKey: 'k2' };

  let overrideAttempts = 0;
  const overrideMgr = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 2 } },
    {},
    { 'byse.sx': [acc1] }
  );
  overrideMgr._sleep = async () => {};
  overrideMgr._executeUpload = async () => {
    overrideAttempts += 1;
    throw new Error('temporary generic failure');
  };
  await overrideMgr.startBatch(
    [{ jobId: 'j-ov', hoster: 'byse.sx', accountId: 'a1', apiKey: 'k1', file: file1 }],
    { primeOverrides: [['byse.sx', deletedAcc2]] }
  );
  assert.equal(overrideMgr._hasPendingOverride('byse.sx', 'a1'), false);
  assert.equal(overrideAttempts, 3);

  const job1Started = createDeferred();
  const job1Release = createDeferred();
  const usedKeys = [];
  const removalMgr = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [acc1] }
  );
  removalMgr._executeUpload = async (task) => {
    usedKeys.push(task.apiKey);
    if (task.jobId === 'j-1') {
      job1Started.resolve();
      await job1Release.promise;
    }
    return {
      file_code: `ok${task.jobId.replace('-', '')}`,
      download_url: `https://byse.sx/d/ok${task.jobId.replace('-', '')}`,
      embed_url: `https://byse.sx/e/ok${task.jobId.replace('-', '')}`
    };
  };

  let removalSummary = null;
  removalMgr.once('batch-done', (s) => { removalSummary = s; });

  const batchPromise = removalMgr.startBatch([
    { jobId: 'j-1', hoster: 'byse.sx', accountId: 'a1', apiKey: 'k1', file: file1 },
    { jobId: 'j-2', hoster: 'byse.sx', accountId: 'a1', apiKey: 'k1', file: file2 }
  ]);
  await job1Started.promise;
  removalMgr.updateAccountPools({});
  job1Release.resolve();
  await batchPromise;

  assert.deepEqual(usedKeys, ['k1']);
  assert.equal(removalSummary.succeeded, 1);
  assert.equal(removalSummary.failed, 1);
  const j2Result = removalSummary.files.flatMap((f) => f.results).find((r) => r.jobId === 'j-2');
  assert.equal(j2Result.status, 'error');
  assert.match(j2Result.error, /Alle Accounts für byse\.sx/);
});

test('debug-log redactor caches across log lines without JSON.stringify/SHA256 churn and still redacts proxy & account secrets', () => {
  const bulkProxies = Array.from({ length: 1500 }, (_, i) => (
    `user${i}:sharedProxyPass99@198.51.${Math.floor(i / 250)}.${(i % 250) + 1}:3129`
  )).join('\n');
  const manager = new UploadManager(
    {},
    {
      pendingQueue: Array.from({ length: 200 }, (_, i) => ({ id: `q-${i}`, file: `C:/videos/file-${i}.mkv` })),
      mega: {
        customProxiesEnc: bulkProxies,
        customProxyUrlEnc: 'https://private.example.test/list/secretFeedTok42'
      }
    },
    { 'byse.sx': [{ id: 'a1', authType: 'api', apiKey: 'superSecretByseKey123' }] }
  );

  const emitted = [];
  manager.on('debug-log', (msg) => emitted.push(msg));

  const firstRedactor = manager._getDebugLogRedactor();
  for (let i = 0; i < 50; i += 1) {
    manager._emitDebugLog(`line ${i} key=superSecretByseKey123 pass=sharedProxyPass99 url=https://private.example.test/list/secretFeedTok42`);
  }
  const secondRedactor = manager._getDebugLogRedactor();
  assert.equal(secondRedactor, firstRedactor);
  assert.equal(emitted.length, 50);
  assert.equal(emitted[0].includes('superSecretByseKey123'), false);
  assert.equal(emitted[0].includes('sharedProxyPass99'), false);
  assert.equal(emitted[0].includes('secretFeedTok42'), false);

  manager.updateSettings(null, {
    ...manager.globalSettings,
    webhookUrl: 'https://discord.com/api/webhooks/123456/newWebhookSecret99'
  });
  const thirdRedactor = manager._getDebugLogRedactor();
  assert.notEqual(thirdRedactor, firstRedactor);
});

test('updateSettings() mid-batch retires active proxy manager without closing it and propagates limits to MegaStageCoordinator', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-settings-proxy-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const downloadStarted = createDeferred();
  const downloadGate = createDeferred();
  let retainCalls = 0;
  let releaseCalls = 0;
  let retireCalls = 0;
  let closeCalls = 0;
  let closedDuringDownload = false;

  const fakeProxyManager = {
    retain() { retainCalls += 1; },
    releaseUse() {
      releaseCalls += 1;
      if (retireCalls > 0 && retainCalls === releaseCalls) closeCalls += 1;
    },
    retire() {
      retireCalls += 1;
      if (retainCalls === releaseCalls) closeCalls += 1;
    },
    close() { closeCalls += 1; },
    getStats() { return { verifiedHealthy: 4, activeHealthy: 4 }; }
  };

  const limitUpdates = [];
  const stageCoordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-limits',
    maxConcurrentFiles: 2,
    maxActiveMegaDownloads: 1,
    maxDiskBytes: 10 * 1024 * 1024 * 1024
  });
  const origUpdateLimits = stageCoordinator.updateLimits.bind(stageCoordinator);
  stageCoordinator.updateLimits = (limits) => {
    limitUpdates.push(limits);
    return origUpdateLimits(limits);
  };

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {
      mega: {
        downloadMode: 'proxy-swarm',
        smartProxyEnabled: true,
        customProxiesEnc: 'u1:p1@198.51.100.1:8080',
        maxConcurrentFiles: 2,
        maxActiveMegaDownloads: 1,
        maxDiskGb: 10,
        tempDir: tempRoot
      }
    },
    {},
    {
      keepMegaProxyWarm: true,
      megaStageCoordinator: stageCoordinator,
      downloadMegaFileToPath: async (meta, destPath) => {
        downloadStarted.resolve();
        await downloadGate.promise;
        closedDuringDownload = closeCalls > 0;
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, Buffer.alloc(128, 0x44));
        return { filePath: destPath, fileSize: 128, fileName: meta.fileName, mode: 'proxy-swarm' };
      }
    }
  );
  manager._megaProxyManager = fakeProxyManager;
  manager._ownsMegaProxyManager = true;
  manager._megaProxyConfigKey = manager._computeMegaProxyConfigFingerprint();
  manager._executeUpload = async (task) => ({
    file_code: `done${task.jobId.replace(/[^a-z0-9]/gi, '')}`,
    download_url: 'https://byse.sx/d/done1234',
    embed_url: 'https://byse.sx/e/done1234'
  });

  const batchPromise = manager.startBatch([makeMegaTask(81, 'byse.sx')]);
  await downloadStarted.promise;

  manager.updateSettings(null, {
    mega: {
      downloadMode: 'proxy-swarm',
      smartProxyEnabled: true,
      customProxiesEnc: 'u2:p2@198.51.100.2:8080',
      maxConcurrentFiles: 12,
      maxActiveMegaDownloads: 4,
      maxDiskGb: 100,
      tempDir: tempRoot
    }
  });

  assert.equal(retainCalls, 1);
  assert.equal(retireCalls, 1);
  assert.equal(closeCalls, 0);
  assert.equal(limitUpdates.length, 1);
  assert.deepEqual(limitUpdates[0], {
    maxDiskBytes: 100 * 1024 * 1024 * 1024,
    maxConcurrentFiles: 12,
    maxActiveMegaDownloads: 4
  });
  assert.equal(stageCoordinator.maxConcurrentFiles, 12);
  assert.equal(stageCoordinator.maxActiveMegaDownloads, 4);
  assert.equal(stageCoordinator.maxDiskBytes, 100 * 1024 * 1024 * 1024);

  downloadGate.resolve();
  await batchPromise;
  await stageCoordinator.cleanupBatch();

  assert.equal(closedDuringDownload, false);
  assert.equal(releaseCalls, 1);
  assert.equal(closeCalls, 1);

  const legacyStarted = createDeferred();
  const legacyGate = createDeferred();
  let legacyClosed = 0;
  const legacyProxy = {
    close() { legacyClosed += 1; },
    getStats() { return { verifiedHealthy: 2, activeHealthy: 2 }; }
  };
  const legacyMgr = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {
      mega: {
        downloadMode: 'proxy-swarm',
        smartProxyEnabled: true,
        customProxiesEnc: 'u3:p3@198.51.100.3:8080',
        tempDir: tempRoot
      }
    },
    {},
    {
      keepMegaProxyWarm: true,
      downloadMegaFileToPath: async (meta, destPath) => {
        legacyStarted.resolve();
        await legacyGate.promise;
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, Buffer.alloc(64, 0x45));
        return { filePath: destPath, fileSize: 64, fileName: meta.fileName, mode: 'proxy-swarm' };
      }
    }
  );
  legacyMgr._megaProxyManager = legacyProxy;
  legacyMgr._ownsMegaProxyManager = true;
  legacyMgr._megaProxyConfigKey = legacyMgr._computeMegaProxyConfigFingerprint();
  legacyMgr._executeUpload = async () => ({
    file_code: 'legacydone1',
    download_url: 'https://byse.sx/d/legacydone1',
    embed_url: 'https://byse.sx/e/legacydone1'
  });

  const legacyBatch = legacyMgr.startBatch([makeMegaTask(82, 'byse.sx')]);
  await legacyStarted.promise;
  legacyMgr.updateSettings(null, {
    mega: {
      downloadMode: 'direct-only',
      smartProxyEnabled: false,
      tempDir: tempRoot
    }
  });
  assert.equal(legacyClosed, 0);
  legacyGate.resolve();
  await legacyBatch;
  assert.equal(legacyClosed, 1);
});

test('VOE and Vidmoly logins forward abort signal and Doodstream web auth failure calls invalidateDoodstreamSession', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-login-sig-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const localFile = path.join(tempRoot, 'vid.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(64, 0x45));

  const VoeUploader = require('../lib/voe-upload');
  const VidmolyUploader = require('../lib/vidmoly-upload');
  const origVoeLogin = VoeUploader.prototype.login;
  const origVidLogin = VidmolyUploader.prototype.login;

  let voeReceivedSignal = null;
  let vidReceivedSignal = null;
  const voeLoginEntered = createDeferred();
  const vidLoginEntered = createDeferred();

  t.after(() => {
    VoeUploader.prototype.login = origVoeLogin;
    VidmolyUploader.prototype.login = origVidLogin;
  });

  VoeUploader.prototype.login = async function (_u, _p, sig) {
    voeReceivedSignal = sig;
    voeLoginEntered.resolve();
    await new Promise((_, reject) => {
      if (sig && sig.aborted) reject(new Error('Aborted'));
      else if (sig) sig.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    });
  };
  VidmolyUploader.prototype.login = async function (_u, _p, opts) {
    vidReceivedSignal = opts && opts.signal;
    vidLoginEntered.resolve();
    await new Promise((_, reject) => {
      const sig = opts && opts.signal;
      if (sig && sig.aborted) reject(new Error('Aborted'));
      else if (sig) sig.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    });
  };

  const voeMgr = new UploadManager({ 'voe.sx': { parallelCount: 1, retries: 0 } }, {}, {});
  const voeBatch = voeMgr.startBatch([{ jobId: 'j-voe-sig', hoster: 'voe.sx', accountId: 'v1', username: 'u', password: 'p', file: localFile }]);
  await voeLoginEntered.promise;
  assert.ok(voeReceivedSignal);
  assert.equal(voeReceivedSignal.aborted, false);
  voeMgr.cancelJobs(['j-voe-sig']);
  await voeBatch;
  assert.equal(voeReceivedSignal.aborted, true);

  const vidMgr = new UploadManager({ 'vidmoly.me': { parallelCount: 1, retries: 0 } }, {}, {});
  const vidBatch = vidMgr.startBatch([{ jobId: 'j-vid-sig', hoster: 'vidmoly.me', accountId: 'm1', username: 'u', password: 'p', file: localFile }]);
  await vidLoginEntered.promise;
  assert.ok(vidReceivedSignal);
  assert.equal(vidReceivedSignal.aborted, false);
  vidMgr.cancelJobs(['j-vid-sig']);
  await vidBatch;
  assert.equal(vidReceivedSignal.aborted, true);

  const invalidated = [];
  const doodMgr = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    {},
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() { return null; },
        async upload() {
          const err = new Error('HTTP 403 Session expired');
          err.httpStatus = 403;
          err.accountError = true;
          throw err;
        }
      }),
      invalidateDoodstreamSession: (task) => invalidated.push(task.accountId)
    }
  );
  doodMgr._sleep = async () => {};
  await doodMgr.startBatch([{
    jobId: 'j-dood-inv',
    hoster: 'doodstream.com',
    accountId: 'dood-1',
    username: 'duser',
    password: 'dpw',
    file: localFile
  }]);
  assert.ok(invalidated.includes('dood-1'));
});
