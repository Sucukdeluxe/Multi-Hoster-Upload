'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const UploadManager = require('../lib/upload-manager');
const { UploadWorkerPool } = require('../lib/upload-worker-host');
const { cleanUp, createDeferred, createTempDir, waitFor, writeRandomFile, startServer } = require('./helpers/upload-loopback.cjs');

const MIB = 1024 * 1024;
const FILE_SIZE = 24 * MIB;

async function startUpload(t, { mode, hosterSettings = {}, globalSettings = {} }) {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'limit.bin', FILE_SIZE);
  const arrived = createDeferred();
  const release = createDeferred();
  const state = { received: 0 };
  const url = await startServer(t, (req, res) => {
    req.once('data', chunk => {
      req.pause();
      state.received += chunk.length;
      arrived.resolve();
      release.promise.then(() => {
        req.on('data', next => { state.received += next.length; });
        req.on('end', () => res.end('ok'));
        req.resume();
      });
    });
  });
  const pool = new UploadWorkerPool({ maxWorkers: 1 });
  cleanUp(t, () => pool.shutdown());
  const manager = new UploadManager({ 'voe.sx': { parallelCount: 1, retries: 0, ...hosterSettings } }, globalSettings, {});
  const upload = pool.upload({
    url,
    method: 'PUT',
    mode: 'raw',
    filePath: file.filePath,
    fileSize: file.fileSize,
    headers: { 'content-length': String(file.fileSize) },
    inline: mode === 'inline',
    throttle: manager._createUploadThrottle('voe.sx')
  });
  upload.catch(() => {});
  await arrived.promise;
  return { manager, state, release: release.resolve, upload };
}

for (const mode of ['worker', 'inline']) {
  test(`A limit that is switched on during an upload slows that upload down (${mode})`, async (t) => {
    const { manager, release, upload } = await startUpload(t, { mode });
    manager.updateSettings(null, { globalMaxSpeedKbs: 16_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    const startedAt = performance.now();
    release();
    assert.equal((await upload).statusCode, 200);
    assert.ok(performance.now() - startedAt > 700, `took ${Math.round(performance.now() - startedAt)} ms`);
  });

  test(`A limit for one hoster also reaches its running upload (${mode})`, async (t) => {
    const { manager, release, upload } = await startUpload(t, { mode });
    manager.updateSettings({ 'voe.sx': { parallelCount: 1, retries: 0, maxSpeedKbs: 16_000 } }, null);
    await new Promise(resolve => setTimeout(resolve, 50));
    const startedAt = performance.now();
    release();
    assert.equal((await upload).statusCode, 200);
    assert.ok(performance.now() - startedAt > 700, `took ${Math.round(performance.now() - startedAt)} ms`);
  });

  test(`A limit that is switched off, on and off again always applies at once (${mode})`, async (t) => {
    const { manager, state, release, upload } = await startUpload(t, { mode, globalSettings: { globalMaxSpeedKbs: 1000 } });
    release();
    manager.updateSettings(null, { globalMaxSpeedKbs: 0 });
    manager.updateSettings(null, { globalMaxSpeedKbs: 1000 });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok(state.received < FILE_SIZE / 2, `${state.received} bytes arrived`);
    const startedAt = performance.now();
    manager.updateSettings(null, { globalMaxSpeedKbs: 0 });
    assert.equal((await upload).statusCode, 200);
    assert.equal(state.received, FILE_SIZE);
    assert.ok(performance.now() - startedAt < 3000, `took ${Math.round(performance.now() - startedAt)} ms`);
  });
}

test('An unlimited upload never asks the main thread for permission', async (t) => {
  const { manager, release, upload } = await startUpload(t, { mode: 'worker' });
  let asked = 0;
  const { consume } = manager.globalThrottle;
  manager.globalThrottle.consume = (...args) => {
    asked += 1;
    return consume.apply(manager.globalThrottle, args);
  };
  release();
  assert.equal((await upload).statusCode, 200);
  assert.equal(asked, 0);
});

test('A finished upload no longer listens for new limits', async (t) => {
  const { manager, release, upload } = await startUpload(t, { mode: 'worker' });
  assert.equal(manager._speedLimitListeners.size, 1);
  release();
  await upload;
  await waitFor(() => manager._speedLimitListeners.size === 0);
});
