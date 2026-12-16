'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  MegaStageCoordinator,
  STAGE_DIR_NAME,
  RETRY_CACHE_DIR_NAME,
  RETRY_CACHE_MANIFEST_NAME,
  DEFAULT_RETAIN_FAILED_TTL_MS,
  extractOpenMegaQueueKeys
} = require('../lib/mega-stage-coordinator');
const UploadManager = require('../lib/upload-manager');

async function mkTempRoot(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('retry cache defaults to 24h TTL and writes secret-free persistent manifest.json', async (t) => {
  assert.equal(DEFAULT_RETAIN_FAILED_TTL_MS, 24 * 60 * 60 * 1000);
  const tempRoot = await mkTempRoot('mhu-rc-manifest-');
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot).catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const payload = Buffer.from('mega-video-content-001');
  const coord = new MegaStageCoordinator({ tempRoot, batchId: 'b1' });
  const key = 'mega://file/NODE0001';
  const meta = {
    nodeId: 'NODE0001',
    fileName: 'episode01.mkv',
    fileSize: payload.length,
    canonicalFileKey: key,
    rawUrl: 'https://mega.nz/file/NODE0001#TOP_SECRET_MEGA_KEY_ABC123',
    fileKeyHex: 'deadbeef0123456789abcdef01234567'
  };
  coord.registerFilePlan(key, meta, ['byse.sx'], { autoPrefetch: false });
  await coord.acquireStagedFile(key, async (destPath) => {
    await fsp.writeFile(destPath, payload);
    return { filePath: destPath, fileSize: payload.length, fileName: 'episode01.mkv', verifiedOnDisk: true };
  }, { hoster: 'byse.sx', meta });
  await coord.releaseHoster(key, 'byse.sx', { preserveOnError: true });
  await coord.cleanupBatch({ preserveRetained: true });

  const manifestPath = path.join(tempRoot, STAGE_DIR_NAME, RETRY_CACHE_MANIFEST_NAME);
  assert.equal(fs.existsSync(manifestPath), true);
  const rawManifest = await fsp.readFile(manifestPath, 'utf8');
  assert.equal(rawManifest.includes('TOP_SECRET_MEGA_KEY_ABC123'), false);
  assert.equal(rawManifest.includes('deadbeef0123456789abcdef01234567'), false);
  const parsed = JSON.parse(rawManifest);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].canonicalKey, key);
  assert.equal(parsed.entries[0].actualFileSize, payload.length);
  assert.ok(parsed.entries[0].expiresAt - parsed.entries[0].retainedAt >= 23 * 60 * 60 * 1000);
});

test('startup cleanup hydrates valid pending-queue retry files and purges orphans, done jobs and size mismatches', async (t) => {
  const tempRoot = await mkTempRoot('mhu-rc-restart-');
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot).catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const payloadA = Buffer.from('keep-me-across-restart-A');
  const payloadB = Buffer.from('removed-from-queue-B');
  const payloadC = Buffer.from('already-done-C');
  const payloadD = Buffer.from('size-mismatch-D');

  const coord1 = new MegaStageCoordinator({ tempRoot, batchId: 'b-restart-1' });
  const items = [
    ['mega://file/KEEP_A', 'KEEP_A', 'a.mkv', payloadA],
    ['mega://file/GONE_B', 'GONE_B', 'b.mkv', payloadB],
    ['mega://file/DONE_C', 'DONE_C', 'c.mkv', payloadC],
    ['mega://file/BADS_D', 'BADS_D', 'd.mkv', payloadD]
  ];
  for (const [key, nodeId, fileName, buf] of items) {
    coord1.registerFilePlan(key, { nodeId, fileName, fileSize: buf.length }, ['byse.sx'], { autoPrefetch: false });
    await coord1.acquireStagedFile(key, async (destPath) => {
      await fsp.writeFile(destPath, buf);
      return { filePath: destPath, fileSize: buf.length, fileName, verifiedOnDisk: true };
    }, { hoster: 'byse.sx' });
    await coord1.releaseHoster(key, 'byse.sx', { preserveOnError: true });
  }
  await coord1.cleanupBatch({ preserveRetained: true });

  const stageRoot = path.join(tempRoot, STAGE_DIR_NAME);
  const crashBatchDir = path.join(stageRoot, 'batch-crashed-old');
  const strayRcDir = path.join(stageRoot, RETRY_CACHE_DIR_NAME, 'stray-orphan');
  await fsp.mkdir(crashBatchDir, { recursive: true });
  await fsp.writeFile(path.join(crashBatchDir, 'partial.mkv.part'), 'partial');
  await fsp.mkdir(strayRcDir, { recursive: true });
  await fsp.writeFile(path.join(strayRcDir, 'junk.bin'), 'junk');

  const pendingQueue = {
    queueJobs: [
      { id: 'j1', sourceType: 'mega', file: 'mega://file/KEEP_A', status: 'error', bytesTotal: payloadA.length, megaMeta: { nodeId: 'KEEP_A', canonicalFileKey: 'mega://file/KEEP_A', fileSize: payloadA.length } },
      { id: 'j2', sourceType: 'mega', file: 'mega://file/DONE_C', status: 'done', bytesTotal: payloadC.length, megaMeta: { nodeId: 'DONE_C', canonicalFileKey: 'mega://file/DONE_C', fileSize: payloadC.length } },
      { id: 'j3', sourceType: 'mega', file: 'mega://file/BADS_D', status: 'error', bytesTotal: 999999, megaMeta: { nodeId: 'BADS_D', canonicalFileKey: 'mega://file/BADS_D', fileSize: 999999 } }
    ]
  };
  const { keys, sizesByKey } = extractOpenMegaQueueKeys(pendingQueue);
  assert.equal(keys.has('mega://file/KEEP_A'), true);
  assert.equal(keys.has('mega://file/DONE_C'), false);
  assert.equal(keys.has('mega://file/GONE_B'), false);

  const res = await MegaStageCoordinator.cleanupOrphanedStages(tempRoot, {
    allowedRetryKeys: keys,
    expectedSizesByKey: sizesByKey
  });
  assert.equal(res.removedCount, 1);
  assert.equal(res.preservedRetryCount, 1);
  assert.equal(res.preservedRetryBytes, payloadA.length);
  assert.equal(res.prunedRetryCount, 4);
  assert.equal(fs.existsSync(crashBatchDir), false);
  assert.equal(fs.existsSync(strayRcDir), false);

  const coord2 = new MegaStageCoordinator({ tempRoot, batchId: 'b-restart-2' });
  let downloadCalls = 0;
  coord2.registerFilePlan('mega://file/KEEP_A', { nodeId: 'KEEP_A', fileName: 'a.mkv', fileSize: payloadA.length }, ['byse.sx'], { autoPrefetch: false });
  const staged = await coord2.acquireStagedFile('mega://file/KEEP_A', async () => {
    downloadCalls += 1;
    throw new Error('must not re-download hydrated retry file');
  }, { hoster: 'byse.sx' });
  assert.equal(downloadCalls, 0);
  const actualBuf = await fsp.readFile(staged.filePath);
  assert.deepEqual(actualBuf, payloadA);
  await coord2.releaseHoster('mega://file/KEEP_A', 'byse.sx', { failed: false });
  await coord2.cleanupBatch({ preserveRetained: true });
});

test('reconcileRetryCache immediately deletes unreferenced files on job removal and queue clear', async (t) => {
  const tempRoot = await mkTempRoot('mhu-rc-reconcile-');
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot).catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const buf1 = Buffer.from('file-one-payload');
  const buf2 = Buffer.from('file-two-payload-longer');
  const coord = new MegaStageCoordinator({ tempRoot, batchId: 'b-rec' });
  for (const [key, nodeId, fileName, buf] of [
    ['mega://file/F1', 'F1', 'f1.mkv', buf1],
    ['mega://file/F2', 'F2', 'f2.mkv', buf2]
  ]) {
    coord.registerFilePlan(key, { nodeId, fileName, fileSize: buf.length }, ['byse.sx'], { autoPrefetch: false });
    await coord.acquireStagedFile(key, async (destPath) => {
      await fsp.writeFile(destPath, buf);
      return { filePath: destPath, fileSize: buf.length, fileName, verifiedOnDisk: true };
    }, { hoster: 'byse.sx' });
    await coord.releaseHoster(key, 'byse.sx', { preserveOnError: true });
  }
  await coord.cleanupBatch({ preserveRetained: true });

  const cacheDir = path.join(tempRoot, STAGE_DIR_NAME, RETRY_CACHE_DIR_NAME);
  const rec1 = await MegaStageCoordinator.reconcileRetryCache(tempRoot, new Set(['mega://file/F1']));
  assert.equal(rec1.removedCount, 1);
  assert.equal(rec1.remainingCount, 1);
  assert.equal(rec1.freedBytes, buf2.length);
  const remainingDirs = await fsp.readdir(cacheDir);
  assert.equal(remainingDirs.length, 1);

  const rec2 = await MegaStageCoordinator.reconcileRetryCache(tempRoot, new Set());
  assert.equal(rec2.removedCount, 1);
  assert.equal(rec2.remainingCount, 0);
  assert.equal(fs.existsSync(cacheDir), false);
  assert.equal(fs.existsSync(path.join(tempRoot, STAGE_DIR_NAME)), false);
});

test('graceful shutdown preserves both ready and retained files while discarding partials, manual cancel clears cache', async (t) => {
  const tempRoot = await mkTempRoot('mhu-rc-shutdown-');
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot).catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const readyBuf = Buffer.from('completed-mid-upload-file');
  const failedBuf = Buffer.from('failed-hoster-file');
  const coord = new MegaStageCoordinator({ tempRoot, batchId: 'b-shut' });

  coord.registerFilePlan('mega://file/READY1', { nodeId: 'READY1', fileName: 'ready1.mkv', fileSize: readyBuf.length }, ['voe.sx'], { autoPrefetch: false });
  coord.registerFilePlan('mega://file/FAIL1', { nodeId: 'FAIL1', fileName: 'fail1.mkv', fileSize: failedBuf.length }, ['byse.sx'], { autoPrefetch: false });
  coord.registerFilePlan('mega://file/PART1', { nodeId: 'PART1', fileName: 'part1.mkv', fileSize: 1024 }, ['voe.sx'], { autoPrefetch: false });

  await coord.acquireStagedFile('mega://file/READY1', async (destPath) => {
    await fsp.writeFile(destPath, readyBuf);
    return { filePath: destPath, fileSize: readyBuf.length, fileName: 'ready1.mkv', verifiedOnDisk: true };
  }, { hoster: 'voe.sx' });

  await coord.acquireStagedFile('mega://file/FAIL1', async (destPath) => {
    await fsp.writeFile(destPath, failedBuf);
    return { filePath: destPath, fileSize: failedBuf.length, fileName: 'fail1.mkv', verifiedOnDisk: true };
  }, { hoster: 'byse.sx' });
  await coord.releaseHoster('mega://file/FAIL1', 'byse.sx', { preserveOnError: true });

  const partPromise = coord.acquireStagedFile('mega://file/PART1', async (destPath, ctx) => {
    await fsp.writeFile(`${destPath}.part`, 'half-downloaded');
    await new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    });
  }, { hoster: 'voe.sx' }).catch(() => null);
  await new Promise(r => setTimeout(r, 25));

  await coord.cleanupBatch({ preserveRetained: true, preserveReady: true, clearRetryCache: false });
  await partPromise;

  const manifestPath = path.join(tempRoot, STAGE_DIR_NAME, RETRY_CACHE_MANIFEST_NAME);
  const parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  const savedKeys = parsed.entries.map(e => e.canonicalKey).sort();
  assert.deepEqual(savedKeys, ['mega://file/FAIL1', 'mega://file/READY1']);
  assert.equal(fs.existsSync(path.join(tempRoot, STAGE_DIR_NAME, 'b-shut')), false);

  const um = new UploadManager({}, {}, {});
  um.running = true;
  um.cancel({ forShutdown: true });
  assert.equal(um._shutdownAbort, true);
  um._shutdownAbort = false;
  um.running = true;
  um.abortController = new AbortController();
  um.cancel();
  assert.equal(um._shutdownAbort, false);
});

test('startup cleanup drops expired manifest entries and legacy call without allowedRetryKeys wipes all', async (t) => {
  const tempRoot = await mkTempRoot('mhu-rc-expiry-');
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot).catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  const buf = Buffer.from('expired-entry');
  const coord = new MegaStageCoordinator({ tempRoot, batchId: 'b-exp' });
  coord.registerFilePlan('mega://file/EXP1', { nodeId: 'EXP1', fileName: 'exp1.mkv', fileSize: buf.length }, ['byse.sx'], { autoPrefetch: false });
  await coord.acquireStagedFile('mega://file/EXP1', async (destPath) => {
    await fsp.writeFile(destPath, buf);
    return { filePath: destPath, fileSize: buf.length, fileName: 'exp1.mkv', verifiedOnDisk: true };
  }, { hoster: 'byse.sx' });
  await coord.releaseHoster('mega://file/EXP1', 'byse.sx', { preserveOnError: true });
  await coord.cleanupBatch({ preserveRetained: true });

  const manifestPath = path.join(tempRoot, STAGE_DIR_NAME, RETRY_CACHE_MANIFEST_NAME);
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  manifest.entries[0].retainedAt = Date.now() - 25 * 60 * 60 * 1000;
  manifest.entries[0].expiresAt = Date.now() - 1000;
  await fsp.writeFile(manifestPath, JSON.stringify(manifest), 'utf8');

  const expRes = await MegaStageCoordinator.cleanupOrphanedStages(tempRoot, {
    allowedRetryKeys: new Set(['mega://file/EXP1'])
  });
  assert.equal(expRes.preservedRetryCount, 0);
  assert.equal(expRes.prunedRetryCount, 1);
  assert.equal(fs.existsSync(path.join(tempRoot, STAGE_DIR_NAME)), false);

  const coord2 = new MegaStageCoordinator({ tempRoot, batchId: 'b-legacy' });
  coord2.registerFilePlan('mega://file/LEG1', { nodeId: 'LEG1', fileName: 'leg1.mkv', fileSize: buf.length }, ['byse.sx'], { autoPrefetch: false });
  await coord2.acquireStagedFile('mega://file/LEG1', async (destPath) => {
    await fsp.writeFile(destPath, buf);
    return { filePath: destPath, fileSize: buf.length, fileName: 'leg1.mkv', verifiedOnDisk: true };
  }, { hoster: 'byse.sx' });
  await coord2.releaseHoster('mega://file/LEG1', 'byse.sx', { preserveOnError: true });
  await coord2.cleanupBatch({ preserveRetained: true });

  const legacyRes = await MegaStageCoordinator.cleanupOrphanedStages(tempRoot);
  assert.equal(legacyRes.removedCount, 2);
  assert.equal(fs.existsSync(path.join(tempRoot, STAGE_DIR_NAME)), false);
});
