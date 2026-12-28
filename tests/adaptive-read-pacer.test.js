'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  uploadViaLease,
  shutdownLeasePool,
  LEASE_READ_SLICE_BYTES
} = require('../lib/clouddrop-lease');
const {
  DEFAULT_UPLOAD_READ_LIMIT,
  createUploadFileReader
} = require('../lib/upload-file-io');
const {
  READ_STATE_ACTIVE,
  READ_STATE_WAITING,
  READ_STATE_MS_SUM,
  READ_STATE_COUNT,
  READ_STATE_BYTES,
  recordReadSample
} = require('../lib/upload-stream-worker');
const {
  UploadWorkerPool,
  AdaptiveReadPacer,
  LEASE_READ_LIMIT_CAP,
  uploadStreamInWorker,
  uploadLeaseInWorker,
  getUploadDiskReads,
  setUploadDiskReadLimit,
  shutdownUploadWorkerPool
} = require('../lib/upload-worker-host');
const { DESIRED_THREADPOOL_SIZE } = require('../lib/threadpool-relaunch');
const {
  sha256,
  cleanUp,
  createTempDir,
  writeRandomFile,
  startServer,
  multipartOptions,
  rawOptions,
  writeWorkerScript
} = require('./helpers/upload-loopback.cjs');

const API_KEY = 'cd_0123456789abcdef0123456789abcdef';
const MIB = 1024 * 1024;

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

async function startLeaseCloud(t, size) {
  const fileKey = crypto.randomBytes(32);
  const received = Buffer.alloc(size);
  const state = { received, fileKey, receivedBytes: 0, finalSha: null };
  const mega = await startServer(t, async (req, res) => {
    try {
      const body = await readBody(req);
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
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/upload/init')) {
      res.end(JSON.stringify({ leaseId: 'lease-slice-1', partBytes: size, parts: [{ index: 0, offset: 0, size }] }));
      return;
    }
    if (req.url.includes('/target')) {
      res.end(JSON.stringify({ attempt: 1, fileKey: fileKey.toString('base64url'), uploadUrl: `${mega}/ul/part` }));
      return;
    }
    if (req.url.endsWith('/finalize')) {
      state.finalSha = body.sha256;
      res.end(JSON.stringify({ fileId: 'file-lease-slice-ok' }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  return { state, baseUrl: api };
}

test('clouddrop-lease slices 5+ MiB chunks into <= 2 MiB handle.read calls, reports per-slice latency, and preserves SHA-256', async (t) => {
  assert.equal(LEASE_READ_SLICE_BYTES, 2 * MIB);
  const dir = await createTempDir(t);
  const size = 5 * MIB + 12345;
  const { filePath, payload } = await writeRandomFile(dir, 'big-lease.bin', size);
  const cloud = await startLeaseCloud(t, size);
  cleanUp(t, () => shutdownLeasePool());

  const readLengths = [];
  const sampledMs = [];
  const originalOpen = fs.promises.open;
  fs.promises.open = async (file, ...rest) => {
    const handle = await originalOpen(file, ...rest);
    if (String(file) !== filePath) return handle;
    const originalRead = handle.read.bind(handle);
    handle.read = (buffer, offset, length, position) => {
      readLengths.push(length);
      return originalRead(buffer, offset, length, position);
    };
    return handle;
  };
  cleanUp(t, () => { fs.promises.open = originalOpen; });

  const fileId = await uploadViaLease({
    apiKey: API_KEY,
    baseUrl: cloud.baseUrl,
    userAgent: 'test-agent',
    filePath,
    fileName: 'big-lease.bin',
    fileSize: size,
    onReadSample: ms => sampledMs.push(ms),
    options: { connections: 2, chunkSize: 8 * MIB, maxPartAttempts: 1 }
  });

  assert.equal(fileId, 'file-lease-slice-ok');
  assert.equal(cloud.state.finalSha, sha256(payload));
  assert.equal(sha256(decrypt(cloud.state.fileKey, cloud.state.received)), sha256(payload));
  assert.ok(readLengths.length >= 3);
  assert.ok(Math.max(...readLengths) <= 2 * MIB);
  assert.equal(readLengths.reduce((sum, n) => sum + n, 0), size);
  assert.equal(sampledMs.length, readLengths.length);
  assert.ok(sampledMs.every(ms => Number.isFinite(ms) && ms >= 0));
});

test('SharedArrayBuffer readState exposes 4 Int32 slots and drains atomically across multipart, raw session, and lease workers', async (t) => {
  assert.equal(READ_STATE_ACTIVE, 0);
  assert.equal(READ_STATE_WAITING, 1);
  assert.equal(READ_STATE_MS_SUM, 2);
  assert.equal(READ_STATE_COUNT, 3);
  assert.equal(READ_STATE_BYTES, 4 * Int32Array.BYTES_PER_ELEMENT);

  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'telemetry.bin', 4 * MIB + 54321);
  const server = await startServer(t, (req, res) => {
    req.resume();
    req.once('end', () => res.end('{}'));
  });
  const pool = new UploadWorkerPool({ maxWorkers: 1 });
  cleanUp(t, () => pool.shutdown());

  const mp = await pool.upload(multipartOptions(`${server}/mp`, file));
  assert.equal(mp.statusCode, 200);
  const firstDrain = pool.drainReadTelemetry();
  assert.ok(firstDrain.totalCount >= 2);
  assert.ok(firstDrain.totalMs >= 0);
  const emptyDrain = pool.drainReadTelemetry();
  assert.equal(emptyDrain.totalCount, 0);
  assert.equal(emptyDrain.totalMs, 0);

  const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize, enableFileHash: true });
  try {
    const chunk = await session.uploadChunk({
      url: `${server}/sess`,
      method: 'PUT',
      rangeOffset: 0,
      rangeLength: 3 * MIB,
      computeChunkSha256: true,
      updateFileHash: true,
      headers: { 'Content-Length': String(3 * MIB) }
    });
    assert.equal(chunk.statusCode, 200);
  } finally {
    await session.close();
  }
  const sessionDrain = pool.drainReadTelemetry();
  assert.ok(sessionDrain.totalCount >= 2);
  assert.equal(pool.drainReadTelemetry().totalCount, 0);

  const cloud = await startLeaseCloud(t, file.fileSize);
  const leasePool = new UploadWorkerPool({ maxWorkers: 1, totalReadLimit: 4 });
  cleanUp(t, () => leasePool.shutdown());
  cleanUp(t, () => shutdownLeasePool());
  const leaseRes = await leasePool.upload({
    mode: 'lease',
    lease: {
      apiKey: API_KEY,
      baseUrl: cloud.baseUrl,
      userAgent: 'test-agent',
      filePath: file.filePath,
      fileName: 'telemetry.bin',
      fileSize: file.fileSize,
      options: { connections: 2, chunkSize: 8 * MIB, maxPartAttempts: 1 }
    }
  });
  assert.equal(leaseRes.fileId, 'file-lease-slice-ok');
  const leaseDrain = leasePool.drainReadTelemetry();
  assert.ok(leaseDrain.totalCount >= 3);
  assert.equal(leasePool.drainReadTelemetry().totalCount, 0);
});

test('AdaptiveReadPacer implements AIMD cut, hold, raise, idle recovery, external ceiling updates, and env opt-out', () => {
  const applied = [];
  let sample = { totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 };
  let disabled = false;
  const pacer = new AdaptiveReadPacer({
    configuredDefaultLimit: DEFAULT_UPLOAD_READ_LIMIT,
    configuredLeaseLimit: LEASE_READ_LIMIT_CAP,
    collectTelemetry: () => sample,
    applyLimits: (defaultLimit, leaseLimit) => applied.push([defaultLimit, leaseLimit]),
    isDisabled: () => disabled
  });

  assert.equal(pacer.effectiveDefaultLimit, 24);
  assert.equal(pacer.effectiveLeaseLimit, 8);

  sample = { totalMs: 300, totalCount: 10, activeReads: 10, waitingReads: 5 };
  pacer.tick();
  pacer.tick();
  pacer.tick();
  pacer.tick();
  pacer.tick();
  assert.deepEqual(applied, [[18, 6], [13, 4], [9, 3], [8, 2]]);
  assert.equal(pacer.effectiveDefaultLimit, 8);
  assert.equal(pacer.effectiveLeaseLimit, 2);

  sample = { totalMs: 180, totalCount: 10, activeReads: 8, waitingReads: 2 };
  pacer.tick();
  sample = { totalMs: 249, totalCount: 10, activeReads: 8, waitingReads: 2 };
  pacer.tick();
  sample = { totalMs: 121, totalCount: 10, activeReads: 8, waitingReads: 2 };
  pacer.tick();
  assert.equal(applied.length, 4);

  sample = { totalMs: 80, totalCount: 10, activeReads: 8, waitingReads: 2 };
  for (let i = 0; i < 10; i += 1) pacer.tick();
  assert.deepEqual(applied.slice(4), [
    [10, 3],
    [12, 4],
    [14, 5],
    [16, 6],
    [18, 7],
    [20, 8],
    [22, 8],
    [24, 8]
  ]);
  assert.equal(pacer.effectiveDefaultLimit, 24);
  assert.equal(pacer.effectiveLeaseLimit, 8);

  applied.length = 0;
  sample = { totalMs: 400, totalCount: 10, activeReads: 10, waitingReads: 0 };
  pacer.tick();
  assert.deepEqual(applied, [[18, 6]]);

  sample = { totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 };
  for (let i = 0; i < 4; i += 1) pacer.tick();
  assert.equal(pacer.effectiveDefaultLimit, 18);
  sample = { totalMs: 0, totalCount: 0, activeReads: 1, waitingReads: 0 };
  pacer.tick();
  sample = { totalMs: 0, totalCount: 0, activeReads: 0, waitingReads: 0 };
  for (let i = 0; i < 4; i += 1) pacer.tick();
  assert.equal(pacer.effectiveDefaultLimit, 18);
  pacer.tick();
  assert.deepEqual(applied, [[18, 6], [24, 8]]);

  applied.length = 0;
  pacer.setConfiguredLimits(6, 6);
  assert.equal(pacer.effectiveDefaultLimit, 6);
  assert.equal(pacer.effectiveLeaseLimit, 6);
  sample = { totalMs: 500, totalCount: 10, activeReads: 6, waitingReads: 0 };
  for (let i = 0; i < 6; i += 1) pacer.tick();
  assert.equal(pacer.effectiveDefaultLimit, 6);
  assert.equal(pacer.effectiveLeaseLimit, 2);
  assert.ok(pacer.effectiveDefaultLimit + pacer.effectiveLeaseLimit < DESIRED_THREADPOOL_SIZE);

  applied.length = 0;
  pacer.setConfiguredLimits(24, 8);
  disabled = true;
  sample = { totalMs: 1000, totalCount: 10, activeReads: 10, waitingReads: 0 };
  pacer.tick();
  assert.equal(applied.length, 0);
  assert.equal(pacer.effectiveDefaultLimit, 24);
  assert.equal(pacer.effectiveLeaseLimit, 8);
});

test('AdaptiveReadPacer live-throttles a slow-disk worker pool without restarting uploads and preserves SHA-256', async (t) => {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'slow-live.bin', 6 * MIB + 777);
  const received = [];
  const server = await startServer(t, (req, res) => {
    const parts = [];
    req.on('data', chunk => parts.push(chunk));
    req.once('end', () => {
      received.push(Buffer.concat(parts));
      res.end('{}');
    });
  });
  const workerPath = await writeWorkerScript(dir, `
    const { promises } = require('node:fs');
    const originalOpen = promises.open;
    promises.open = async (...args) => {
      const handle = await originalOpen(...args);
      const originalRead = handle.read.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        await new Promise(resolve => setTimeout(resolve, 45));
        return originalRead(buffer, offset, length, position);
      };
      return handle;
    };
  `);
  const pool = new UploadWorkerPool({ maxWorkers: 2, totalReadLimit: 24, workerPath });
  const pacer = new AdaptiveReadPacer({
    configuredDefaultLimit: 24,
    configuredLeaseLimit: 8,
    intervalMs: 60,
    collectTelemetry: () => pool.drainReadTelemetry(),
    applyLimits: defaultLimit => pool.setReadLimit(defaultLimit)
  });
  cleanUp(t, async () => {
    pacer.stop();
    await pool.shutdown();
  });
  pacer.start();

  const uploads = [0, 1].map(i => pool.upload(rawOptions(`${server}/u/${i}`, file)));
  const results = await Promise.all(uploads);
  pacer.stop();

  assert.equal(results.length, 2);
  for (const res of results) assert.equal(res.statusCode, 200);
  for (const body of received) assert.equal(sha256(body), sha256(file.payload));
  assert.ok(pacer.cuts >= 1);
  assert.ok(pacer.lastAvgReadMs >= 25);
  assert.ok(pacer.effectiveDefaultLimit < 24);
  assert.ok(pacer.effectiveDefaultLimit >= 8);
  assert.ok(pool.getStats().totalReadCap <= pacer.effectiveDefaultLimit);
});

test('Adaptive pacer honors MHU_DISABLE_ADAPTIVE_READ_PACER=1 and shuts down cleanly with zero ref leaks', async (t) => {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'clean-exit.bin', 256 * 1024);
  const server = await startServer(t, (req, res) => {
    req.resume();
    req.once('end', () => res.end('{}'));
  });
  const hostModulePath = path.join(__dirname, '..', 'lib', 'upload-worker-host.js');
  const script = `
    const { uploadStreamInWorker, getUploadDiskReads, shutdownUploadWorkerPool } = require(${JSON.stringify(hostModulePath)});
    (async () => {
      const res = await uploadStreamInWorker({
        url: ${JSON.stringify(server)},
        method: 'PUT',
        mode: 'raw',
        filePath: ${JSON.stringify(file.filePath)},
        fileSize: ${file.fileSize},
        headers: { 'Content-Length': ${JSON.stringify(String(file.fileSize))} }
      });
      const stats = getUploadDiskReads();
      await shutdownUploadWorkerPool();
      console.log(JSON.stringify({ statusCode: res.statusCode, enabled: stats.adaptivePacer.enabled, running: getUploadDiskReads().adaptivePacer.running }));
    })().catch(err => {
      console.error(err);
      process.exit(1);
    });
  `;

  const runSub = env => new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, ['-e', script], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr, elapsedMs: Date.now() - started }));
  });

  const normalRun = await runSub({ ...process.env, MHU_DISABLE_ADAPTIVE_READ_PACER: '' });
  assert.equal(normalRun.code, 0, normalRun.stderr);
  assert.ok(normalRun.elapsedMs < 3000);
  const normalOut = JSON.parse(normalRun.stdout.trim());
  assert.equal(normalOut.statusCode, 200);
  assert.equal(normalOut.enabled, true);
  assert.equal(normalOut.running, false);

  const disabledRun = await runSub({ ...process.env, MHU_DISABLE_ADAPTIVE_READ_PACER: '1' });
  assert.equal(disabledRun.code, 0, disabledRun.stderr);
  assert.ok(disabledRun.elapsedMs < 3000);
  const disabledOut = JSON.parse(disabledRun.stdout.trim());
  assert.equal(disabledOut.statusCode, 200);
  assert.equal(disabledOut.enabled, false);
  assert.equal(disabledOut.running, false);
});

test('setUploadDiskReadLimit resets adaptive ceilings cleanly and respects DESIRED_THREADPOOL_SIZE', async (t) => {
  cleanUp(t, async () => {
    setUploadDiskReadLimit(DEFAULT_UPLOAD_READ_LIMIT);
    await shutdownUploadWorkerPool();
  });
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'ceilings.bin', 256 * 1024);
  const server = await startServer(t, (req, res) => {
    req.resume();
    req.once('end', () => res.end('{}'));
  });
  await uploadStreamInWorker(rawOptions(server, file));
  const cloud = await startLeaseCloud(t, file.fileSize);
  cleanUp(t, () => shutdownLeasePool());
  await uploadLeaseInWorker({
    apiKey: API_KEY,
    baseUrl: cloud.baseUrl,
    userAgent: 'test-agent',
    filePath: file.filePath,
    fileName: 'ceilings.bin',
    fileSize: file.fileSize,
    options: { connections: 2, chunkSize: 128 * 1024, maxPartAttempts: 1 }
  });

  const raised = setUploadDiskReadLimit(32);
  assert.equal(raised.limit, 32);
  assert.equal(raised.workerPool.totalReadCap, 32);
  assert.equal(raised.leaseWorker.totalReadCap, 8);
  assert.ok(raised.workerPool.totalReadCap + raised.leaseWorker.totalReadCap < DESIRED_THREADPOOL_SIZE);

  const lowered = setUploadDiskReadLimit(12);
  assert.equal(lowered.limit, 12);
  assert.equal(lowered.workerPool.totalReadCap, 12);
  assert.equal(lowered.leaseWorker.totalReadCap, 8);
});

test('AdaptiveReadPacer enforces zero and over-cap bounds, unsigned Int32 drain, and undersized SAB safety', () => {
  const bounded = new AdaptiveReadPacer({ configuredDefaultLimit: 999, configuredLeaseLimit: 99 });
  assert.equal(bounded.configuredDefaultLimit, 32);
  assert.equal(bounded.configuredLeaseLimit, 8);
  assert.ok(bounded.configuredDefaultLimit + bounded.configuredLeaseLimit < DESIRED_THREADPOOL_SIZE);

  const fallback = new AdaptiveReadPacer({ configuredDefaultLimit: 0, configuredLeaseLimit: -5 });
  assert.equal(fallback.configuredDefaultLimit, 24);
  assert.equal(fallback.configuredLeaseLimit, 8);

  assert.throws(() => bounded.setConfiguredLimits(0, 0), /Ungültiges Lese-Limit/);
  assert.throws(() => bounded.setConfiguredLimits(0), /Ungültiges Lese-Limit/);
  assert.throws(() => bounded.setConfiguredLimits(-1), /Ungültiges Lese-Limit/);
  assert.throws(() => bounded.setConfiguredLimits(33), /Ungültiges Lese-Limit/);
  assert.throws(() => bounded.setConfiguredLimits(24, 0), /Ungültiges Lese-Limit/);
  assert.throws(() => bounded.setConfiguredLimits(24, 9), /Ungültiges Lese-Limit/);
  assert.equal(bounded.configuredDefaultLimit, 32);
  assert.equal(bounded.configuredLeaseLimit, 8);

  const shortState = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  recordReadSample(shortState, 50);
  assert.equal(shortState[0], 0);
  assert.equal(shortState[1], 0);

  const pool = new UploadWorkerPool({ maxWorkers: 1 });
  const wrappedState = new Int32Array(new SharedArrayBuffer(READ_STATE_BYTES));
  Atomics.store(wrappedState, READ_STATE_MS_SUM, 0x800000c8 | 0);
  Atomics.store(wrappedState, READ_STATE_COUNT, 0x80000001 | 0);
  pool.slots.add({ readState: wrappedState });
  const drained = pool.drainReadTelemetry();
  pool.slots.clear();
  assert.equal(drained.totalMs, 0x800000c8);
  assert.equal(drained.totalCount, 0x80000001);
  assert.ok(drained.totalMs / drained.totalCount > 0);
});

test('AdaptiveReadPacer resumes cleanly when worker pools restart after shutdownUploadWorkerPool', async (t) => {
  cleanUp(t, () => shutdownUploadWorkerPool());
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'restart-pacer.bin', 256 * 1024);
  const server = await startServer(t, (req, res) => {
    req.resume();
    req.once('end', () => res.end('{}'));
  });

  await uploadStreamInWorker(rawOptions(`${server}/first`, file));
  assert.equal(getUploadDiskReads().adaptivePacer.running, true);

  await shutdownUploadWorkerPool();
  assert.equal(getUploadDiskReads().adaptivePacer.running, false);
  assert.equal(getUploadDiskReads().workerPool.workers, 0);

  await uploadStreamInWorker(rawOptions(`${server}/second`, file));
  assert.equal(getUploadDiskReads().adaptivePacer.running, true);

  await shutdownUploadWorkerPool();
  assert.equal(getUploadDiskReads().adaptivePacer.running, false);
});

test('clouddrop-lease releases read permits and closes handle on mid-chunk EIO error and mid-chunk abort', async (t) => {
  const dir = await createTempDir(t);
  const size = 5 * MIB + 12345;
  const { filePath } = await writeRandomFile(dir, 'slice-fault.bin', size);
  const cloud = await startLeaseCloud(t, size);
  cleanUp(t, () => shutdownLeasePool());

  const eioReader = createUploadFileReader({ limit: 4 });
  let eioReadCalls = 0;
  let eioClosed = 0;
  const originalOpen = fs.promises.open;
  fs.promises.open = async (file, ...rest) => {
    const handle = await originalOpen(file, ...rest);
    if (String(file) !== filePath) return handle;
    const originalRead = handle.read.bind(handle);
    const originalClose = handle.close.bind(handle);
    handle.read = async (buffer, offset, length, position) => {
      eioReadCalls += 1;
      if (eioReadCalls === 2) {
        throw Object.assign(new Error('EIO: read failed on slice 2'), { code: 'EIO' });
      }
      return originalRead(buffer, offset, length, position);
    };
    handle.close = async () => {
      eioClosed += 1;
      return originalClose();
    };
    return handle;
  };
  cleanUp(t, () => { fs.promises.open = originalOpen; });

  await assert.rejects(
    () => uploadViaLease({
      apiKey: API_KEY,
      baseUrl: cloud.baseUrl,
      userAgent: 'test-agent',
      filePath,
      fileName: 'slice-fault.bin',
      fileSize: size,
      admitRead: (sig, action) => eioReader.admit(sig, action),
      options: { connections: 1, chunkSize: 8 * MIB, maxPartAttempts: 1 }
    }),
    err => err && err.code === 'EIO'
  );
  assert.equal(eioReader.snapshot().active, 0);
  assert.equal(eioReader.snapshot().waiting, 0);
  assert.equal(eioClosed, 1);

  const abortReader = createUploadFileReader({ limit: 4 });
  const controller = new AbortController();
  let abortReadCalls = 0;
  let abortClosed = 0;
  fs.promises.open = async (file, ...rest) => {
    const handle = await originalOpen(file, ...rest);
    if (String(file) !== filePath) return handle;
    const originalRead = handle.read.bind(handle);
    const originalClose = handle.close.bind(handle);
    handle.read = async (buffer, offset, length, position) => {
      abortReadCalls += 1;
      const result = await originalRead(buffer, offset, length, position);
      if (abortReadCalls === 1) controller.abort(new Error('mid-slice-abort'));
      return result;
    };
    handle.close = async () => {
      abortClosed += 1;
      return originalClose();
    };
    return handle;
  };

  await assert.rejects(
    () => uploadViaLease({
      apiKey: API_KEY,
      baseUrl: cloud.baseUrl,
      userAgent: 'test-agent',
      filePath,
      fileName: 'slice-fault.bin',
      fileSize: size,
      signal: controller.signal,
      admitRead: (sig, action) => abortReader.admit(sig, action),
      options: { connections: 1, chunkSize: 8 * MIB, maxPartAttempts: 1 }
    }),
    err => err && err.message === 'mid-slice-abort'
  );
  assert.equal(abortReadCalls, 1);
  assert.equal(abortReader.snapshot().active, 0);
  assert.equal(abortReader.snapshot().waiting, 0);
  assert.equal(abortClosed, 1);
});
