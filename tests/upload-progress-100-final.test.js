'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const UploadManager = require('../lib/upload-manager');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('primary upload loop bypasses 250ms throttle on final 100% transfer tick before server finalize and never duplicates it', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-progress-primary-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const fileSize = 1000;
  const localFile = path.join(tempRoot, 'clip.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(fileSize, 0x41));

  const acc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'key-1' };
  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [acc1] }
  );

  const progressEvents = [];
  manager.on('progress', (ev) => {
    progressEvents.push({ ...ev, ts: Date.now() });
  });

  let eventsBeforeServerReturn = null;
  let serverReturnTs = 0;

  manager._executeUpload = async (task, progressCb) => {
    progressCb(980, fileSize);
    await wait(80);
    progressCb(fileSize, fileSize);
    progressCb(fileSize, fileSize);
    await wait(270);
    progressCb(fileSize + 64, fileSize);
    await wait(40);
    eventsBeforeServerReturn = progressEvents.filter(
      (ev) => ev.status === 'uploading' && ev.progress === 1
    );
    serverReturnTs = Date.now();
    return {
      file_code: 'prim100ok',
      download_url: 'https://byse.sx/prim100ok',
      embed_url: 'https://byse.sx/e/prim100ok'
    };
  };

  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([{
    jobId: 'job-primary-100',
    hoster: 'byse.sx',
    accountId: acc1.id,
    accountLabel: acc1.label,
    authType: acc1.authType,
    apiKey: acc1.apiKey,
    file: localFile
  }]);

  assert.equal(summary.succeeded, 1);
  assert.equal(eventsBeforeServerReturn.length, 1);

  const finalUploadingEvents = progressEvents.filter(
    (ev) => ev.status === 'uploading' && ev.progress === 1
  );
  assert.equal(finalUploadingEvents.length, 1);

  const finalTick = finalUploadingEvents[0];
  assert.equal(finalTick.bytesUploaded, fileSize);
  assert.equal(finalTick.bytesTotal, fileSize);
  assert.equal(finalTick.remaining, 0);
  assert.equal(finalTick.statusDetail, 'Wird bestätigt…');
  assert.ok(finalTick.ts < serverReturnTs);

  const uploading98 = progressEvents.filter(
    (ev) => ev.status === 'uploading' && ev.bytesUploaded === 980
  );
  assert.equal(uploading98.length, 1);
  assert.equal(uploading98[0].statusDetail, null);

  const doneEvents = progressEvents.filter((ev) => ev.status === 'done');
  assert.equal(doneEvents.length, 1);
  assert.equal(doneEvents[0].progress, 1);
});

test('rotated fallback loop bypasses 250ms throttle on final 100% transfer tick before server finalize and never duplicates it', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-progress-rotated-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const fileSize = 1000;
  const localFile = path.join(tempRoot, 'fallback.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(fileSize, 0x42));

  const acc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'key-1' };
  const acc2 = { id: 'byse-2', label: 'BYSE 2', authType: 'api', apiKey: 'key-2' };
  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [acc1, acc2] }
  );

  const progressEvents = [];
  manager.on('progress', (ev) => {
    progressEvents.push({ ...ev, ts: Date.now() });
  });

  let eventsBeforeServerReturn = null;
  let serverReturnTs = 0;

  manager._executeUpload = async (task, progressCb) => {
    if (task.accountId === 'byse-1') {
      const err = new Error('not enough disk space');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    progressCb(980, fileSize);
    await wait(80);
    progressCb(fileSize, fileSize);
    progressCb(fileSize + 32, fileSize);
    await wait(270);
    progressCb(fileSize, fileSize);
    await wait(40);
    eventsBeforeServerReturn = progressEvents.filter(
      (ev) => ev.accountId === 'byse-2' && ev.status === 'uploading' && ev.progress === 1
    );
    serverReturnTs = Date.now();
    return {
      file_code: 'rot100ok1',
      download_url: 'https://byse.sx/rot100ok1',
      embed_url: 'https://byse.sx/e/rot100ok1'
    };
  };

  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([{
    jobId: 'job-rotated-100',
    hoster: 'byse.sx',
    accountId: acc1.id,
    accountLabel: acc1.label,
    authType: acc1.authType,
    apiKey: acc1.apiKey,
    file: localFile
  }]);

  assert.equal(summary.succeeded, 1);
  assert.equal(eventsBeforeServerReturn.length, 1);

  const finalUploadingEvents = progressEvents.filter(
    (ev) => ev.accountId === 'byse-2' && ev.status === 'uploading' && ev.progress === 1
  );
  assert.equal(finalUploadingEvents.length, 1);

  const finalTick = finalUploadingEvents[0];
  assert.equal(finalTick.bytesUploaded, fileSize);
  assert.equal(finalTick.bytesTotal, fileSize);
  assert.equal(finalTick.remaining, 0);
  assert.equal(finalTick.statusDetail, 'Wird bestätigt…');
  assert.ok(finalTick.ts < serverReturnTs);

  const doneEvents = progressEvents.filter((ev) => ev.status === 'done');
  assert.equal(doneEvents.length, 1);
  assert.equal(doneEvents[0].accountId, 'byse-2');
  assert.equal(doneEvents[0].progress, 1);
});

test('_getMegaConfig defaults preferVoeNative to false unless explicitly true', () => {
  const defaultMgr = new UploadManager({}, {}, {});
  assert.equal(defaultMgr._getMegaConfig().preferVoeNative, false);

  const emptyMegaMgr = new UploadManager({}, { mega: {} }, {});
  assert.equal(emptyMegaMgr._getMegaConfig().preferVoeNative, false);

  const falseMgr = new UploadManager({}, { mega: { preferVoeNative: false } }, {});
  assert.equal(falseMgr._getMegaConfig().preferVoeNative, false);

  const trueMgr = new UploadManager({}, { mega: { preferVoeNative: true } }, {});
  assert.equal(trueMgr._getMegaConfig().preferVoeNative, true);
});
