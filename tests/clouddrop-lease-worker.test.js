'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const {
  UploadWorkerPool,
  uploadLeaseInWorker,
  getUploadDiskReads,
  shutdownUploadWorkerPool
} = require('../lib/upload-worker-host');
const { shutdownLeasePool } = require('../lib/clouddrop-lease');
const {
  sha256,
  cleanUp,
  createDeferred,
  waitFor,
  createTempDir,
  writeRandomFile,
  startServer,
  writeWorkerScript
} = require('./helpers/upload-loopback.cjs');

const API_KEY = 'cd_0123456789abcdef0123456789abcdef';
const CHUNK = 256 * 1024;

function decrypt(fileKey, cipher) {
  const aesKey = fileKey.subarray(0, 16);
  const iv = Buffer.concat([fileKey.subarray(16, 24), Buffer.alloc(8)]);
  return crypto.createDecipheriv('aes-128-ctr', aesKey, iv).update(cipher);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function startCloud(t, { size, onChunk = null, initReply = null }) {
  const fileKey = crypto.randomBytes(32);
  const received = Buffer.alloc(size);
  const state = { received, fileKey, receivedBytes: 0, finalSha: null, posts: 0 };
  const mega = await startServer(t, async (req, res) => {
    try {
      const body = await readBody(req);
      state.posts += 1;
      if (onChunk) await onChunk(state.posts);
      body.copy(received, Number(req.url.split('/').pop()));
      state.receivedBytes += body.length;
      res.end(state.receivedBytes >= size ? 'LEASE_HANDLE_OK_999' : '');
    } catch {
      res.destroy();
    }
  });
  const api = await startServer(t, async (req, res) => {
    const raw = await readBody(req).catch(() => Buffer.alloc(0));
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const reply = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url.endsWith('/upload/init')) {
      if (initReply) return reply(initReply.status, initReply.payload);
      return reply(200, { leaseId: 'lease-1', partBytes: size, parts: [{ index: 0, offset: 0, size }] });
    }
    if (req.url.includes('/target')) {
      return reply(200, { attempt: 1, fileKey: fileKey.toString('base64url'), uploadUrl: `${mega}/ul/part` });
    }
    if (req.url.endsWith('/finalize')) {
      state.finalSha = body.sha256;
      return reply(200, { fileId: 'file-lease-ok' });
    }
    return reply(200, { ok: true });
  });
  return { state, baseUrl: api };
}

function leaseJob(cloud, file, size, overrides = {}) {
  return {
    apiKey: API_KEY,
    baseUrl: cloud.baseUrl,
    userAgent: 'test-agent',
    filePath: file,
    fileName: 'video.bin',
    fileSize: size,
    options: { connections: 3, chunkSize: CHUNK, maxPartAttempts: 1 },
    ...overrides
  };
}

function poolUpload(pool, { progressCb, signal, throttle, ...lease }) {
  return pool.upload({ mode: 'lease', lease, onProgress: progressCb, signal, throttle });
}

async function setup(t, size, cloudOptions) {
  const dir = await createTempDir(t);
  const { filePath, payload } = await writeRandomFile(dir, 'video.bin', size);
  const cloud = await startCloud(t, { size, ...cloudOptions });
  cleanUp(t, () => shutdownLeasePool());
  cleanUp(t, () => shutdownUploadWorkerPool());
  return { dir, filePath, payload, cloud };
}

test('a CloudDrop direct upload reads, hashes and sends the file in its own worker thread', async t => {
  const size = 5 * CHUNK + 4321;
  const { filePath, payload, cloud } = await setup(t, size);
  const opened = [];
  const originalOpen = fs.promises.open;
  fs.promises.open = (file, ...rest) => {
    opened.push(String(file));
    return originalOpen(file, ...rest);
  };
  cleanUp(t, () => { fs.promises.open = originalOpen; });

  const progress = [];
  const fileId = await uploadLeaseInWorker(leaseJob(cloud, filePath, size, {
    progressCb: (uploaded, total) => progress.push([uploaded, total])
  }));

  assert.equal(fileId, 'file-lease-ok');
  assert.equal(cloud.state.finalSha, sha256(payload));
  assert.equal(sha256(decrypt(cloud.state.fileKey, cloud.state.received)), sha256(payload));
  assert.deepEqual(progress.at(-1), [size, size]);
  assert.deepEqual(opened, []);
  assert.equal(getUploadDiskReads().leaseWorker.workers, 1);

  await shutdownUploadWorkerPool();
  assert.equal(getUploadDiskReads().leaseWorker.workers, 0);
});

test('several direct uploads at once share one lease worker', async t => {
  const size = 2 * CHUNK + 77;
  const { filePath, payload, cloud } = await setup(t, size);
  const second = await startCloud(t, { size });
  const third = await startCloud(t, { size });
  const clouds = [cloud, second, third];

  await Promise.all(clouds.map(entry => uploadLeaseInWorker(leaseJob(entry, filePath, size))));

  for (const entry of clouds) assert.equal(entry.state.finalSha, sha256(payload));
  assert.equal(getUploadDiskReads().leaseWorker.workers, 1);
  assert.equal(getUploadDiskReads().leaseWorker.pending, 0);
});

test('the speed limit of the app counts every byte of a direct upload', async t => {
  const size = 4 * CHUNK;
  const { filePath, cloud } = await setup(t, size);
  const consumed = [];
  const throttle = {
    maxBps: 50 * 1024 * 1024,
    consume: async bytes => { consumed.push(bytes); }
  };

  await uploadLeaseInWorker(leaseJob(cloud, filePath, size, { throttle }));

  assert.equal(consumed.reduce((sum, bytes) => sum + bytes, 0), size);
});

test('aborting a direct upload rejects with the reason, frees the limit and releases the file', async t => {
  const size = 6 * CHUNK;
  const { filePath, cloud } = await setup(t, size);
  const controller = new AbortController();
  const waiting = createDeferred();
  const released = createDeferred();
  const throttle = {
    maxBps: 1024,
    consume: (bytes, signal) => {
      waiting.resolve();
      return new Promise(resolve => signal.addEventListener('abort', () => { released.resolve(); resolve(); }, { once: true }));
    }
  };
  const upload = uploadLeaseInWorker(leaseJob(cloud, filePath, size, { throttle, signal: controller.signal }));
  const outcome = assert.rejects(upload, error => error === controller.signal.reason);
  await waiting.promise;
  controller.abort(new Error('Vom Nutzer gestoppt'));

  await outcome;
  await released.promise;
  assert.equal(cloud.state.posts, 0);
  await fsp.rm(filePath);
  await waitFor(() => getUploadDiskReads().leaseWorker.activeReads === 0);
});

test('a refused direct upload keeps the details that decide about the fallback', async t => {
  const size = CHUNK;
  const { filePath, cloud } = await setup(t, size, {
    initReply: { status: 403, payload: { error: 'Direkt-Upload ist aus', code: 'MEGA_LEASE_DISABLED', reason: 'disabled' } }
  });

  await assert.rejects(uploadLeaseInWorker(leaseJob(cloud, filePath, size)), error => {
    assert.equal(error.code, 'MEGA_LEASE_DISABLED');
    assert.equal(error.status, 403);
    assert.equal(error.reason, 'disabled');
    assert.equal(error.accountError, true);
    assert.ok(!error.leaseStarted);
    return true;
  });
});

test('a direct upload whose worker dies fails as a network error and the next one runs in a new worker', async t => {
  const size = 3 * CHUNK;
  const { dir, filePath, payload, cloud } = await setup(t, size);
  const flag = `${filePath}.crashed`;
  const workerPath = await writeWorkerScript(dir, `
    const fs = require('node:fs');
    const lease = require(${JSON.stringify(require.resolve('../lib/clouddrop-lease'))});
    const original = lease.uploadViaLease;
    lease.uploadViaLease = job => {
      if (fs.existsSync(${JSON.stringify(flag)})) return original(job);
      fs.writeFileSync(${JSON.stringify(flag)}, '');
      process.exit(3);
    };
  `);
  const pool = new UploadWorkerPool({ maxWorkers: 1, workerPath, logger: () => {} });
  cleanUp(t, () => pool.shutdown());

  await assert.rejects(poolUpload(pool, leaseJob(cloud, filePath, size)), error => {
    assert.equal(error.workerCrashed, true);
    assert.equal(error.transientNetwork, true);
    return true;
  });
  const { fileId } = await poolUpload(pool, leaseJob(cloud, filePath, size));

  assert.equal(fileId, 'file-lease-ok');
  assert.equal(cloud.state.finalSha, sha256(payload));
});

test('a direct upload runs in the main process when no worker can start', async t => {
  const size = 2 * CHUNK;
  const { filePath, payload, cloud } = await setup(t, size);
  const pool = new UploadWorkerPool({ maxWorkers: 1, workerPath: `${filePath}.missing.js`, logger: () => {} });
  cleanUp(t, () => pool.shutdown());

  const { fileId } = await poolUpload(pool, leaseJob(cloud, filePath, size));

  assert.equal(fileId, 'file-lease-ok');
  assert.equal(cloud.state.finalSha, sha256(payload));
});
