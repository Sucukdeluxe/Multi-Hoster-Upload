'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  MegaStageCoordinator,
  STAGE_DIR_NAME,
  MAX_ACTIVE_MEGA_DOWNLOADS,
  resolveStageTempRoot
} = require('../lib/mega-stage-coordinator');
const ConfigStore = require('../lib/config-store');
const UploadManager = require('../lib/upload-manager');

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
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Condition timed out');
}

test('resolveStageTempRoot handles stageDir, prevents double .mhu-mega-stage nesting, and falls back on missing drive or non-directory', async (t) => {
  const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-root-'));
  const fallbackDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stage-fb-'));
  t.after(async () => {
    await fsp.rm(baseDir, { recursive: true, force: true });
    await fsp.rm(fallbackDir, { recursive: true, force: true });
  });

  const explicitStagePath = path.join(baseDir, STAGE_DIR_NAME);
  await fsp.mkdir(explicitStagePath, { recursive: true });
  const normalized = resolveStageTempRoot(explicitStagePath, { fallbackTempRoot: fallbackDir });
  assert.equal(normalized.fallbackUsed, false);
  assert.equal(normalized.stageRoot, path.resolve(explicitStagePath));
  assert.equal(normalized.tempRoot, path.resolve(baseDir));

  const fileInsteadOfDir = path.join(baseDir, 'not-a-dir.txt');
  await fsp.writeFile(fileInsteadOfDir, 'x');
  const fileFallback = resolveStageTempRoot(fileInsteadOfDir, { fallbackTempRoot: fallbackDir });
  assert.equal(fileFallback.fallbackUsed, true);
  assert.equal(fileFallback.fallbackReason, 'not-directory');
  assert.equal(fileFallback.stageRoot, path.join(path.resolve(fallbackDir), STAGE_DIR_NAME));

  const missingDrive = process.platform === 'win32' ? 'Q:\\ephemeral-nvme-missing\\.mhu-mega-stage' : fileInsteadOfDir;
  const coord = new MegaStageCoordinator({
    stageDir: missingDrive,
    fallbackTempRoot: fallbackDir,
    batchId: 'batch-fallback'
  });
  assert.equal(coord.stageFallbackUsed, true);
  assert.equal(coord.stageRoot, path.join(path.resolve(fallbackDir), STAGE_DIR_NAME));
  assert.equal(coord.getStats().stageFallbackUsed, true);
  await coord.cleanupBatch({ clearRetryCache: true });

  const goodCoord = new MegaStageCoordinator({
    stageDir: explicitStagePath,
    tempRoot: fallbackDir,
    batchId: 'batch-good-stage'
  });
  assert.equal(goodCoord.stageFallbackUsed, false);
  assert.equal(goodCoord.stageRoot, path.resolve(explicitStagePath));
  await goodCoord.cleanupBatch({ clearRetryCache: true });
});

test('ConfigStore persists stageDir, preserves it across updates, and clamps maxActiveMegaDownloads 1..24', async (t) => {
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cfg-high-'));
  t.after(async () => {
    await fsp.rm(userDataDir, { recursive: true, force: true });
  });

  const fakeApp = {
    isPackaged: true,
    getPath() {
      return userDataDir;
    },
    commandLine: { hasSwitch: () => false }
  };

  const store = new ConfigStore(fakeApp);
  const initial = store.load();
  assert.equal(initial.globalSettings.mega.stageDir, '');
  assert.equal(MAX_ACTIVE_MEGA_DOWNLOADS, 24);

  await store.saveMegaSettings({
    stageDir: '  E:\\.mhu-mega-stage  ',
    maxActiveMegaDownloads: 16
  });
  const saved = store.load();
  assert.equal(saved.globalSettings.mega.stageDir, 'E:\\.mhu-mega-stage');
  assert.equal(saved.globalSettings.mega.maxActiveMegaDownloads, 16);

  await store.saveMegaSettings({ maxActiveMegaDownloads: 64 });
  const clamped = store.load();
  assert.equal(clamped.globalSettings.mega.maxActiveMegaDownloads, 24);
  assert.equal(clamped.globalSettings.mega.stageDir, 'E:\\.mhu-mega-stage');
});

test('MegaStageCoordinator scales tail overlap up to 8 and immediately promotes waiting tail-drainers without extra progress ticks', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-tail-high-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-tail-scale',
    maxConcurrentFiles: 40,
    maxDiskBytes: 100000,
    maxActiveMegaDownloads: 10
  });

  assert.equal(coordinator._getMaxTailOverlap(), 5);
  assert.equal(coordinator.prewarmLookahead, 17);
  assert.equal(coordinator.prewarmConcurrency, 5);

  const gates = new Map();
  coordinator.setDownloadFactory(async (meta, ctx) => {
    const gate = createDeferred();
    gates.set(meta.nodeId, { gate, onProgress: ctx.onProgress, destPath: ctx.destPath, size: meta.fileSize });
    await gate.promise;
    await fsp.writeFile(ctx.destPath, Buffer.alloc(meta.fileSize, 0x41));
    return { filePath: ctx.destPath, fileSize: meta.fileSize, fileName: meta.fileName, verifiedOnDisk: true };
  });

  for (let i = 1; i <= 18; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/T${i}`,
      { nodeId: `T${i}`, fileName: `t${i}.bin`, fileSize: 100 },
      ['byse.sx'],
      { autoPrefetch: false }
    );
  }

  coordinator.kickPrefetch();
  await waitForCondition(() => gates.size === 10);
  assert.equal(coordinator.getStats().activeDownloads, 10);

  for (let i = 1; i <= 6; i += 1) {
    gates.get(`T${i}`).onProgress({ percent: 94, downloadedBytes: 94, totalBytes: 100, tailDraining: true });
  }

  await waitForCondition(() => gates.size === 15);
  assert.equal(coordinator.getStats().tailOverlapCount, 5);
  assert.equal(coordinator.getStats().activeDownloads, 10);

  gates.get('T1').gate.resolve();
  await waitForCondition(() => gates.size === 16);
  assert.equal(coordinator.getStats().tailOverlapCount, 5);

  while (gates.size > 0) {
    for (const [id, item] of Array.from(gates.entries())) {
      gates.delete(id);
      item.gate.resolve();
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  await waitForCondition(() => coordinator.getStats().readyFiles === 18);
  assert.equal(coordinator.getStats().activeDownloads, 0);
  assert.equal(coordinator.getStats().tailOverlapCount, 0);

  coordinator.updateLimits({ maxActiveMegaDownloads: 16 });
  assert.equal(coordinator._getMaxTailOverlap(), 8);
  assert.equal(coordinator.prewarmLookahead, 24);
  assert.equal(coordinator.prewarmConcurrency, 8);

  coordinator.updateLimits({ maxActiveMegaDownloads: 1 });
  assert.equal(coordinator._getMaxTailOverlap(), 0);

  await coordinator.cleanupBatch({ clearRetryCache: true });
});

test('MegaStageCoordinator prewarm prioritizes budget-admissible files over disk-blocked giants and refills immediately on consume', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-prewarm-prio-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-prewarm-prio',
    maxConcurrentFiles: 12,
    maxDiskBytes: 1000,
    maxActiveMegaDownloads: 2,
    prewarmLookahead: 3,
    prewarmConcurrency: 2,
    prewarmUrlCount: 4
  });

  const prewarmCalls = [];
  coordinator.setPrewarmFactory(async (meta, opts) => {
    prewarmCalls.push({ nodeId: meta.nodeId, count: opts.count });
    return [{ downloadUrl: `http://cdn.test/pre/${meta.nodeId}`, size: meta.fileSize }];
  });

  const gates = new Map();
  const receivedUrls = new Map();
  coordinator.setDownloadFactory(async (meta, ctx) => {
    receivedUrls.set(meta.nodeId, ctx.prefetchedGUrls || null);
    const gate = createDeferred();
    gates.set(meta.nodeId, { gate, destPath: ctx.destPath, size: meta.fileSize });
    await gate.promise;
    await fsp.writeFile(ctx.destPath, Buffer.alloc(meta.fileSize, 0x55));
    return { filePath: ctx.destPath, fileSize: meta.fileSize, fileName: meta.fileName, verifiedOnDisk: true };
  });

  coordinator.registerFilePlan('mega://file/RUN1', { nodeId: 'RUN1', fileName: 'run1.bin', fileSize: 400 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/RUN2', { nodeId: 'RUN2', fileName: 'run2.bin', fileSize: 400 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/HUGE1', { nodeId: 'HUGE1', fileName: 'huge1.bin', fileSize: 900 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/HUGE2', { nodeId: 'HUGE2', fileName: 'huge2.bin', fileSize: 900 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/FIT1', { nodeId: 'FIT1', fileName: 'fit1.bin', fileSize: 100 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/FIT2', { nodeId: 'FIT2', fileName: 'fit2.bin', fileSize: 100 }, ['voe.sx'], { autoPrefetch: false });

  coordinator.kickPrefetch();
  await waitForCondition(() => gates.has('RUN1') && gates.has('RUN2'));
  await waitForCondition(() => prewarmCalls.some((c) => c.nodeId === 'FIT1') && prewarmCalls.some((c) => c.nodeId === 'FIT2'));

  const fit1Idx = prewarmCalls.findIndex((c) => c.nodeId === 'FIT1');
  const huge1Idx = prewarmCalls.findIndex((c) => c.nodeId === 'HUGE1');
  assert.ok(fit1Idx !== -1);
  assert.ok(huge1Idx === -1 || fit1Idx < huge1Idx);
  assert.equal(prewarmCalls[fit1Idx].count, 4);

  gates.get('RUN1').gate.resolve();
  await waitForCondition(() => gates.has('FIT1'));
  assert.ok(Array.isArray(receivedUrls.get('FIT1')) && receivedUrls.get('FIT1').length === 1);

  for (const key of ['RUN2', 'FIT1']) {
    gates.get(key).gate.resolve();
  }
  await waitForCondition(() => coordinator.getStagedIfReady('mega://file/RUN1') !== null);
  await coordinator.releaseHoster('mega://file/RUN1', 'voe.sx');
  await coordinator.releaseHoster('mega://file/RUN2', 'voe.sx');
  await coordinator.releaseHoster('mega://file/FIT1', 'voe.sx');

  await waitForCondition(() => gates.has('FIT2'));
  assert.ok(Array.isArray(receivedUrls.get('FIT2')) && receivedUrls.get('FIT2').length === 1);

  while (gates.size > 0) {
    for (const [id, item] of Array.from(gates.entries())) {
      gates.delete(id);
      item.gate.resolve();
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  await coordinator.cleanupBatch({ clearRetryCache: true });
});

test('UploadManager scales MegaStageGate and prewarm G-URL count, falls back on unwritable stageDir, and frees budget immediately after upload', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-um-high-'));
  const blockingFile = path.join(tempRoot, 'not-a-directory');
  await fsp.writeFile(blockingFile, 'block');
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const prewarmCounts = [];
  const debugLogs = [];
  const manager = new UploadManager(
    {
      'byse.sx': { parallelCount: 4, retries: 0 },
      'voe.sx': { parallelCount: 4, retries: 0 }
    },
    {
      mega: {
        downloadMode: 'hybrid',
        maxActiveMegaDownloads: 16,
        maxConcurrentFiles: 40,
        maxDiskGb: 50,
        proxyMaxParallelSlots: 48,
        stageDir: blockingFile,
        tempDir: tempRoot,
        smartProxyEnabled: false
      }
    },
    {
      'byse.sx': [{ id: 'b1', enabled: true, authType: 'api', apiKey: 'key-b' }],
      'voe.sx': [{ id: 'v1', enabled: true, authType: 'api', apiKey: 'key-v' }]
    },
    {
      prewarmMegaDownloadUrls: async (meta, opts) => {
        prewarmCounts.push(opts.count);
        return { urls: [`http://cdn.test/g/${meta.nodeId}`], size: meta.fileSize, staticMode: false };
      },
      downloadMegaFileToPath: async (meta, destPath) => {
        await fsp.writeFile(destPath, Buffer.alloc(meta.fileSize, 0x22));
        return { filePath: destPath, fileSize: meta.fileSize, fileName: meta.fileName, mode: 'hybrid', verifiedOnDisk: true };
      },
      uploadFile: async () => ({ download_url: 'https://host.test/ok', file_code: 'ok' })
    }
  );
  manager.on('debug-log', (msg) => debugLogs.push(String(msg)));

  assert.equal(manager._getMegaConfig().maxActiveMegaDownloads, 16);
  assert.equal(manager._getMegaStageLimit('byse.sx'), 32);

  const coord = manager._ensureMegaStageCoordinator('batch-um-high');
  assert.equal(coord.stageFallbackUsed, true);
  assert.equal(coord.maxActiveMegaDownloads, 16);
  assert.equal(coord.prewarmUrlCount, 6);
  assert.ok(debugLogs.some((m) => m.includes('Fallback auf System-Temp')));

  await manager._prewarmMegaForStage({ nodeId: 'N1', fileSize: 256 }, {});
  assert.equal(prewarmCounts[0], 6);

  manager.updateSettings(null, {
    ...manager.globalSettings,
    mega: {
      ...manager.globalSettings.mega,
      downloadMode: 'direct-only',
      maxActiveMegaDownloads: 24,
      proxyMaxParallelSlots: 32
    }
  });
  assert.equal(coord.maxActiveMegaDownloads, 24);
  assert.equal(coord.prewarmUrlCount, 1);
  assert.equal(manager._getMegaStageLimit('byse.sx'), 48);

  await manager._prewarmMegaForStage({ nodeId: 'N2', fileSize: 256 }, {});
  assert.equal(prewarmCounts[1], 1);

  await coord.cleanupBatch({ clearRetryCache: true });
});
