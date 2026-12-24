'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { MockAgent, request: undiciRequest, Agent } = require('undici');

const UploadManager = require('../lib/upload-manager');
const {
  createUploadFileReader,
  admitUploadRead,
  getUploadReadSnapshot,
  DEFAULT_UPLOAD_READ_LIMIT
} = require('../lib/upload-file-io');
const SourceDeleteJournal = require('../lib/source-delete-journal');
const {
  CloudLogSync,
  LOCAL_FLUSH_DEBOUNCE_MS,
  DEFAULT_SYNC_DELAY_MS
} = require('../lib/cloud-log-sync');
const ConfigStore = require('../lib/config-store');
const { UploadStatistics } = require('../lib/upload-statistics');
const hosters = require('../lib/hosters');
const DoodstreamUploader = require('../lib/doodstream-upload');
const VoeUploader = require('../lib/voe-upload');
const VidmolyUploader = require('../lib/vidmoly-upload');
const ClouddropUploader = require('../lib/clouddrop-upload');
const clouddropLease = require('../lib/clouddrop-lease');
const { e64 } = require('../lib/clouddrop-lease-crypto');
const megaRangeReader = require('../lib/mega-range-reader');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTrackedHttpServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    }),
    close: () => new Promise((resolve) => {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      server.close(() => resolve());
    })
  };
}

function extractRendererFunction(source, name) {
  const signature = `function ${name}(`;
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `Missing renderer function ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated renderer function ${name}`);
}

test('UploadManager RAM-aware maxActiveLocalFiles tiers, MAX_LOCAL_FILE_LEAD=4, lockstep sharing, stall release, and idle-hoster deadlock guard', async (t) => {
  const GiB = 1024 ** 3;
  assert.equal(UploadManager.MAX_LOCAL_FILE_LEAD, 4);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 8 * GiB), 3);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 16 * GiB), 3);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 24 * GiB), 4);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 32 * GiB), 6);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 48 * GiB), 6);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, undefined, '', 64 * GiB), 8);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, 5, '', 16 * GiB), 5);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(undefined, 0, '7', 16 * GiB), 7);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(2, 5, '7', 64 * GiB), 2);
  assert.equal(UploadManager.resolveMaxActiveLocalFiles(false, 5, '7', 64 * GiB), 0);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-workset-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 10; i += 1) {
    const filePath = path.join(tmpDir, `Movie_${String(i).padStart(2, '0')}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const hosterList = ['byse.sx', 'voe.sx', 'doodstream.com', 'clouddrop.cc'];
  const lockstepMgr = new UploadManager(
    Object.fromEntries(hosterList.map(h => [h, { parallelCount: 10, retries: 0 }])),
    {},
    {},
    { maxActiveLocalFiles: 3, maxLocalFileLead: 4, localLeadRecheckMs: 10, localLeadPeerStallMs: 5000 }
  );

  const activeFilesNow = new Map();
  let peakDistinctFiles = 0;
  let peakTotalConcurrent = 0;
  let currentConcurrent = 0;

  lockstepMgr._executeUpload = async (task, progressCb) => {
    const prev = activeFilesNow.get(task.file) || 0;
    activeFilesNow.set(task.file, prev + 1);
    currentConcurrent += 1;
    peakDistinctFiles = Math.max(peakDistinctFiles, activeFilesNow.size);
    peakTotalConcurrent = Math.max(peakTotalConcurrent, currentConcurrent);
    progressCb(512, 1024);
    await new Promise(r => setTimeout(r, 15));
    progressCb(1024, 1024);
    currentConcurrent -= 1;
    const next = (activeFilesNow.get(task.file) || 1) - 1;
    if (next <= 0) activeFilesNow.delete(task.file);
    else activeFilesNow.set(task.file, next);
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const lockstepTasks = [];
  for (let i = 0; i < 8; i += 1) {
    for (const h of hosterList) {
      lockstepTasks.push({ jobId: `ls-${h}-${i}`, hoster: h, file: files[i] });
    }
  }
  let lockstepSummary = null;
  lockstepMgr.once('batch-done', s => { lockstepSummary = s; });
  await lockstepMgr.startBatch(lockstepTasks);

  assert.equal(lockstepSummary.succeeded, 32);
  assert.ok(peakDistinctFiles <= 3, `Expected <= 3 distinct active files, got ${peakDistinctFiles}`);
  assert.ok(peakTotalConcurrent >= 8, `Expected shared lockstep concurrency >= 8, got ${peakTotalConcurrent}`);
  assert.equal(lockstepMgr._activeLocalTokens.size, 0);
  assert.equal(lockstepMgr._activeLocalFileRefs.size, 0);

  const idleGuardMgr = new UploadManager(
    {
      'voe.sx': { parallelCount: 3, retries: 0 },
      'byse.sx': { parallelCount: 3, retries: 0 }
    },
    {},
    {},
    { maxActiveLocalFiles: 3, maxLocalFileLead: 4, localLeadRecheckMs: 10, localLeadPeerStallMs: 5000 }
  );

  const voeHeld = createDeferred();
  let voeActiveCount = 0;
  const voeAllThreeActive = createDeferred();
  let byseActive = 0;
  let bysePeakActive = 0;
  let byseDone = 0;
  const byseFinished = createDeferred();

  idleGuardMgr._executeUpload = async (task, progressCb) => {
    if (task.hoster === 'voe.sx') {
      voeActiveCount += 1;
      if (voeActiveCount === 3) voeAllThreeActive.resolve();
      const ticker = setInterval(() => progressCb(512, 1024), 20);
      ticker.unref?.();
      try {
        await voeHeld.promise;
      } finally {
        clearInterval(ticker);
      }
    } else {
      byseActive += 1;
      bysePeakActive = Math.max(bysePeakActive, byseActive);
      await new Promise(r => setTimeout(r, 10));
      byseActive -= 1;
      byseDone += 1;
      if (byseDone === 3) byseFinished.resolve();
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const idleGuardTasks = [
    { jobId: 'ig-voe-0', hoster: 'voe.sx', file: files[0] },
    { jobId: 'ig-voe-1', hoster: 'voe.sx', file: files[1] },
    { jobId: 'ig-voe-2', hoster: 'voe.sx', file: files[2] },
    { jobId: 'ig-byse-3', hoster: 'byse.sx', file: files[3] },
    { jobId: 'ig-byse-4', hoster: 'byse.sx', file: files[4] },
    { jobId: 'ig-byse-5', hoster: 'byse.sx', file: files[5] }
  ];
  const idleBatch = idleGuardMgr.startBatch(idleGuardTasks);
  await voeAllThreeActive.promise;
  await Promise.race([
    byseFinished.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Idle hoster deadlocked under full working-set cap')), 2500))
  ]);
  assert.equal(byseDone, 3);
  assert.equal(bysePeakActive, 1);
  voeHeld.resolve();
  await idleBatch;

  const stallMgr = new UploadManager(
    {
      'voe.sx': { parallelCount: 3, retries: 0 },
      'byse.sx': { parallelCount: 3, retries: 0 }
    },
    {},
    {},
    { maxActiveLocalFiles: 3, maxLocalFileLead: 4, localLeadRecheckMs: 15, localLeadPeerStallMs: 60 }
  );

  const voeStallRelease = createDeferred();
  const byseParallelReached = createDeferred();
  let byseParallelActive = 0;
  let byseParallelPeak = 0;
  let byseStallDone = 0;
  const byseStallFinished = createDeferred();

  stallMgr._executeUpload = async (task) => {
    if (task.hoster === 'voe.sx') {
      await voeStallRelease.promise;
    } else {
      byseParallelActive += 1;
      byseParallelPeak = Math.max(byseParallelPeak, byseParallelActive);
      if (byseParallelPeak >= 2) byseParallelReached.resolve();
      await new Promise(r => setTimeout(r, 90));
      byseParallelActive -= 1;
      byseStallDone += 1;
      if (byseStallDone === 4) byseStallFinished.resolve();
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const stallTasks = [
    { jobId: 'st-voe-0', hoster: 'voe.sx', file: files[0] },
    { jobId: 'st-voe-1', hoster: 'voe.sx', file: files[1] },
    { jobId: 'st-voe-2', hoster: 'voe.sx', file: files[2] },
    { jobId: 'st-byse-3', hoster: 'byse.sx', file: files[3] },
    { jobId: 'st-byse-4', hoster: 'byse.sx', file: files[4] },
    { jobId: 'st-byse-5', hoster: 'byse.sx', file: files[5] },
    { jobId: 'st-byse-6', hoster: 'byse.sx', file: files[6] }
  ];
  const stallBatch = stallMgr.startBatch(stallTasks);
  await Promise.race([
    byseStallFinished.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Stalled hoster blocked peer hoster')), 3000))
  ]);
  assert.equal(byseStallDone, 4);
  assert.ok(byseParallelPeak >= 2, `Expected peer to expand beyond 1 once stalled peer excluded, got ${byseParallelPeak}`);
  voeStallRelease.resolve();
  await stallBatch;
});

test('upload-file-io double-buffered read-ahead preserves byte-for-byte SHA-256 over HTTP and awaits in-flight prefetch before closing handle on abort/return', async (t) => {
  assert.equal(DEFAULT_UPLOAD_READ_LIMIT, 8);
  assert.equal(getUploadReadSnapshot().limit, 8);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-readahead-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payloadSize = 5 * 1024 * 1024 + 321_987;
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'sample.bin');
  await fsp.writeFile(filePath, payload);

  const seenBufferObjs = new Set();
  const observedReadStarts = [];
  let openedCount = 0;
  let closedCount = 0;

  const reader = createUploadFileReader({
    limit: 8,
    open: async (file) => {
      const real = await fsp.open(file, 'r');
      openedCount += 1;
      let readSeq = 0;
      return {
        async read(buf, offset, length, pos) {
          seenBufferObjs.add(buf.buffer);
          observedReadStarts.push(++readSeq);
          return real.read(buf, offset, length, pos);
        },
        async close() {
          closedCount += 1;
          return real.close();
        }
      };
    }
  });

  const directHash = crypto.createHash('sha256');
  let chunkIndex = 0;
  let prefetchOverlapped = false;
  for await (const chunk of reader.read(filePath, undefined, { expectedSize: payloadSize })) {
    chunkIndex += 1;
    if (chunkIndex === 1 && observedReadStarts.length >= 2) {
      prefetchOverlapped = true;
    }
    directHash.update(chunk);
  }
  assert.equal(directHash.digest('hex'), expectedSha);
  assert.equal(prefetchOverlapped, true);
  assert.equal(seenBufferObjs.size, 2);
  assert.equal(openedCount, 1);
  assert.equal(closedCount, 1);
  assert.equal(reader.snapshot().active, 0);

  const serverHash = crypto.createHash('sha256');
  let receivedBytes = 0;
  const server = createTrackedHttpServer((req, res) => {
    req.on('data', (chunk) => {
      receivedBytes += chunk.length;
      serverHash.update(chunk);
    });
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  const port = await server.listen();
  t.after(() => server.close());

  const smallChunkReader = createUploadFileReader({ limit: 8, chunkBytes: 64 * 1024 });
  const testAgent = new Agent({
    connect: { keepAlive: true, keepAliveInitialDelay: 10000, noDelay: true, maxCachedSessions: 256, highWaterMark: 256 * 1024 }
  });
  t.after(() => testAgent.close());
  const res = await undiciRequest(`http://127.0.0.1:${port}/upload`, {
    method: 'POST',
    dispatcher: testAgent,
    headers: { 'Content-Length': String(payloadSize) },
    body: smallChunkReader.read(filePath, undefined, { expectedSize: payloadSize })
  });
  await res.body.text();
  assert.equal(receivedBytes, payloadSize);
  assert.equal(serverHash.digest('hex'), expectedSha);
  assert.equal(smallChunkReader.snapshot().active, 0);

  let secondReadStarted = createDeferred();
  let releaseSecondRead = createDeferred();
  let secondReadFinished = false;
  let closedBeforeSecondReadDone = false;
  let closeCalled = 0;
  let openCalls = 0;
  const abortReader = createUploadFileReader({
    limit: 2,
    open: async () => {
      openCalls += 1;
      let calls = 0;
      return {
        async read(buf) {
          calls += 1;
          if (calls === 1) {
            buf.fill(0x41);
            return { bytesRead: buf.length };
          }
          secondReadStarted.resolve();
          await releaseSecondRead.promise;
          secondReadFinished = true;
          return { bytesRead: 0 };
        },
        async close() {
          closeCalled += 1;
          if (!secondReadFinished) closedBeforeSecondReadDone = true;
        }
      };
    }
  });

  const iter = abortReader.read('virtual.bin');
  const firstChunk = await iter.next();
  assert.equal(firstChunk.done, false);
  await secondReadStarted.promise;

  const returnPromise = iter.return();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(closeCalled, 0);
  releaseSecondRead.resolve();
  await returnPromise;

  assert.equal(openCalls, 1);
  assert.equal(closeCalled, 1);
  assert.equal(closedBeforeSecondReadDone, false);
  assert.equal(abortReader.snapshot().active, 0);

  secondReadStarted = createDeferred();
  releaseSecondRead = createDeferred();
  secondReadFinished = false;
  closedBeforeSecondReadDone = false;
  const controller = new AbortController();
  const abortIter = abortReader.read('virtual-abort.bin', controller.signal);
  await abortIter.next();
  await secondReadStarted.promise;
  controller.abort(new Error('cancel-now'));
  const nextPromise = assert.rejects(() => abortIter.next(), /cancel-now/);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(closeCalled, 1);
  releaseSecondRead.resolve();
  await nextPromise;
  assert.equal(closeCalled, 2);
  assert.equal(closedBeforeSecondReadDone, false);
  assert.equal(abortReader.snapshot().active, 0);
});

test('ClouddropUploader Express overlaps readChunk with PUT while preserving sequential SHA-256, and clouddrop-lease enforces RAM connections and disk-wait slow-start guard', async (t) => {
  const GiB = 1024 ** 3;
  assert.equal(clouddropLease.resolveDefaultConnections(16 * GiB), 5);
  assert.equal(clouddropLease.resolveDefaultConnections(8 * GiB), 5);
  assert.equal(clouddropLease.resolveDefaultConnections(32 * GiB), 12);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cd-perf-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  t.after(() => clouddropLease.shutdownLeasePool());

  const chunkSize = 64 * 1024;
  const payload = crypto.randomBytes(chunkSize * 3 + 12345);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'express.bin');
  await fsp.writeFile(filePath, payload);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  t.after(() => mockAgent.close());

  const receivedChunks = new Map();
  let completedSha = '';
  const relayPool = mockAgent.get('https://relay.clouddrop.cc');
  for (let i = 0; i < 4; i += 1) {
    relayPool.intercept({ path: `/upload/sess-exp/chunk/${i}`, method: 'PUT' }).reply((opts) => {
      receivedChunks.set(i, opts.headers['x-chunk-sha256'] || opts.headers['X-Chunk-SHA256']);
      return { statusCode: 200, data: '{}' };
    });
  }
  const apiPool = mockAgent.get('https://clouddrop.cc');
  apiPool.intercept({ path: '/api/cloud/upload/sess-exp/complete', method: 'POST' }).reply((opts) => {
    const body = JSON.parse(String(opts.body || '{}'));
    completedSha = body.clientSha256;
    return { statusCode: 200, data: JSON.stringify({ ok: true }) };
  });

  const uploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: mockAgent,
    sleep: async () => {},
    lease: false
  });
  const outcome = await uploader._uploadExpress(
    {
      sessionId: 'sess-exp',
      jobId: 'job-exp',
      uploadBaseUrl: 'https://relay.clouddrop.cc',
      uploadTicket: 'tok-exp',
      chunkSize
    },
    filePath,
    payload.length,
    null,
    undefined,
    null
  );
  assert.ok(outcome.clouddropJob);
  assert.equal(completedSha, expectedSha);
  assert.equal(receivedChunks.size, 4);
  for (let i = 0; i < 4; i += 1) {
    const expectedChunkSha = crypto.createHash('sha256')
      .update(payload.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, payload.length)))
      .digest('hex');
    assert.equal(receivedChunks.get(i), expectedChunkSha);
  }
  assert.equal(getUploadReadSnapshot().active, 0);

  let leaseClientConnections = 0;
  let leaseSlowEvents = 0;
  let leaseFinalSha = '';
  const leaseMegaServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200);
      res.end(req.url.endsWith('/0') ? '' : 'LEASE_HANDLE_OK_999');
    });
  });
  const leaseMegaPort = await leaseMegaServer.listen();
  t.after(() => leaseMegaServer.close());

  const leaseApiServer = createTrackedHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.once('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/upload/init')) {
        leaseClientConnections = body?.client?.settings?.connections || 0;
        res.end(JSON.stringify({
          leaseId: 'lease-disk-guard',
          partBytes: payload.length,
          parts: [{ index: 0, offset: 0, size: payload.length }]
        }));
      } else if (req.url.includes('/target')) {
        res.end(JSON.stringify({
          attempt: 1,
          fileKey: e64(Buffer.alloc(32, 9)),
          uploadUrl: `http://127.0.0.1:${leaseMegaPort}/ul/guard`
        }));
      } else if (req.url.includes('/telemetry')) {
        const recs = Array.isArray(body.records) ? body.records : [];
        leaseSlowEvents += recs.filter(r => r.type === 'part_slow').length;
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url.endsWith('/finalize')) {
        leaseFinalSha = body.sha256;
        res.end(JSON.stringify({ fileId: 'file-lease-ok' }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  const leaseApiPort = await leaseApiServer.listen();
  t.after(() => leaseApiServer.close());

  const blockers = [];
  const releaseBlockers = createDeferred();
  for (let i = 0; i < 8; i += 1) {
    blockers.push(admitUploadRead(undefined, () => releaseBlockers.promise));
  }
  const releaseTimer = setTimeout(() => releaseBlockers.resolve(), 1100);
  releaseTimer.unref?.();

  const fileId = await clouddropLease.uploadViaLease({
    apiKey: 'cd_0123456789abcdef0123456789abcdef',
    baseUrl: `http://127.0.0.1:${leaseApiPort}`,
    userAgent: 'test-agent',
    filePath,
    fileName: 'express.bin',
    fileSize: payload.length,
    sleep: async () => {},
    options: {
      totalMemBytes: 16 * GiB,
      chunkSize: 128 * 1024,
      minStartRate: 50 * 1024 * 1024,
      warmupMs: 200,
      windowMs: 500,
      maxPartAttempts: 1
    }
  });
  await Promise.all(blockers);
  assert.equal(fileId, 'file-lease-ok');
  assert.equal(leaseClientConnections, 5);
  assert.equal(leaseSlowEvents, 0);
  assert.equal(leaseFinalSha, expectedSha);
  assert.equal(getUploadReadSnapshot().active, 0);
});

test('SourceDeleteJournal compacts at runtime every 64 clears when active.size===0 and skips compaction while active.size>0', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-journal-compact-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const journalPath = path.join(tmpDir, 'source-delete-journal.jsonl');
  const journal = new SourceDeleteJournal(journalPath);

  for (let i = 1; i <= 63; i += 1) {
    const token = `tok-${i}`;
    await journal.plan({ token, file: `C:\\src\\ep${i}.mkv`, stagedFile: `C:\\src\\.del-${i}` });
    await journal.clear(token);
  }
  assert.equal(journal.active.size, 0);
  assert.equal(journal.clearsSinceCompact, 63);
  const statBefore = await fsp.stat(journalPath);
  assert.ok(statBefore.size > 4096, `Expected uncompacted size > 4 KB before 64th clear, got ${statBefore.size}`);

  await journal.plan({ token: 'tok-64', file: 'C:\\src\\ep64.mkv', stagedFile: 'C:\\src\\.del-64' });
  await journal.clear('tok-64');
  assert.equal(journal.active.size, 0);
  assert.equal(journal.clearsSinceCompact, 0);
  const statAfter = await fsp.stat(journalPath);
  assert.equal(statAfter.size, 0);

  await journal.plan({ token: 'active-hold', file: 'C:\\src\\held.mkv', stagedFile: 'C:\\src\\.del-held' });
  for (let i = 65; i <= 128; i += 1) {
    const token = `tok-${i}`;
    await journal.plan({ token, file: `C:\\src\\ep${i}.mkv`, stagedFile: `C:\\src\\.del-${i}` });
    await journal.clear(token);
  }
  assert.equal(journal.active.size, 1);
  assert.equal(journal.clearsSinceCompact, 64);
  const statWhileActive = await fsp.stat(journalPath);
  assert.ok(statWhileActive.size > 4096, 'Journal must NOT compact while active.size > 0');
  const rawWhileActive = await fsp.readFile(journalPath, 'utf8');
  assert.ok(rawWhileActive.includes('active-hold'));

  await journal.clear('active-hold');
  assert.equal(journal.active.size, 0);
  assert.equal(journal.clearsSinceCompact, 0);
  const statAfterFinalClear = await fsp.stat(journalPath);
  assert.equal(statAfterFinalClear.size, 0);
});

test('CloudLogSync debounces local/remote writes, avoids per-line sha256 and double _saveDocument, and flushes durably via flushLocalSync', async (t) => {
  assert.equal(LOCAL_FLUSH_DEBOUNCE_MS, 5000);
  assert.equal(DEFAULT_SYNC_DELAY_MS, 15000);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cloudlog-perf-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const defaultInstance = new CloudLogSync({
    directory: tmpDir,
    loadSettings: () => ({ enabled: false }),
    saveSettings: async () => {}
  });
  assert.equal(defaultInstance.delayMs, 15000);
  assert.equal(defaultInstance.localFlushDebounceMs, 5000);

  const remoteFiles = new Map();
  let seq = 0;
  let settings = { enabled: false, apiKey: '', accountId: '', ip: '', folderId: '' };
  const sync = new CloudLogSync({
    directory: tmpDir,
    delayMs: 30,
    localFlushDebounceMs: 5000,
    loadSettings: () => settings,
    saveSettings: async (next) => { settings = { ...next }; },
    apiFactory: () => ({
      async identify() { return { accountId: 'acc_perf', folderName: '198.51.100.1', ip: '198.51.100.1' }; },
      async ensureFolder() { return 'fld_perf'; },
      async createFile(_folderId, filename) {
        seq += 1;
        const id = `r_${seq}`;
        remoteFiles.set(id, { filename, content: '' });
        return id;
      },
      async writeFile(remoteId, content) {
        remoteFiles.get(remoteId).content = content;
      },
      async readFile(remoteId) {
        return { content: remoteFiles.get(remoteId).content };
      }
    })
  });
  await sync.configure({ apiKey: `cd_${'a'.repeat(32)}`, enabled: true });

  let saveCount = 0;
  const origSave = sync._saveDocument.bind(sync);
  sync._saveDocument = async (doc) => {
    saveCount += 1;
    return origSave(doc);
  };

  for (let i = 1; i <= 10; i += 1) {
    await sync.append('C:\\logs\\batch.log', `UPLOAD_${i}\n`);
  }
  const doc = [...sync.documents.values()].find(d => d.filename.startsWith('batch'));
  assert.equal(doc.contentRevision, 10);
  assert.equal(doc.contentHash, '');
  assert.equal(saveCount, 0);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && doc.syncedHash !== doc.contentHash) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(doc.syncedHash, doc.contentHash);
  assert.equal(doc.contentHash.length, 64);
  assert.equal(saveCount, 1);

  sync._clearTimer();
  await sync.append('C:\\logs\\batch.log', 'SHUTDOWN_LINE\n');
  assert.equal(sync.dirty.has(doc.id), true);
  assert.equal(sync.flushLocalSync(), true);
  assert.equal(sync.dirty.size, 0);
  await sync.close();

  const reloaded = new CloudLogSync({
    directory: tmpDir,
    loadSettings: () => settings,
    saveSettings: async () => {}
  });
  await reloaded.initialize();
  const reloadedDoc = reloaded.documents.get(doc.id);
  assert.ok(reloadedDoc);
  assert.ok(reloadedDoc.content.includes('SHUTDOWN_LINE\n'));
  assert.equal(reloadedDoc.contentHash, crypto.createHash('sha256').update(reloadedDoc.content).digest('hex'));
  await reloaded.close();
});

test('ConfigStore.scheduleRotationCursorsSave coalesces without fsync/.bak and flushes durably on shutdown', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-rot-coalesce-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const store = new ConfigStore({
    isPackaged: false,
    commandLine: { hasSwitch: () => true },
    getPath: () => tmpDir
  });
  await store.save({ globalSettings: { language: 'de' } });

  const writeCalls = [];
  const origAtomicWrite = store._atomicWrite.bind(store);
  store._atomicWrite = async (data, cache, options = {}) => {
    writeCalls.push({ skipFsync: options.skipFsync === true, skipBackup: options.skipBackup === true });
    return origAtomicWrite(data, cache, options);
  };

  for (let i = 1; i <= 15; i += 1) {
    store.scheduleRotationCursorsSave({ 'voe.sx': i, 'byse.sx': i * 2 }, 50);
  }
  assert.equal(writeCalls.length, 0);
  assert.deepEqual(store.load().rotationCursors, { 'voe.sx': 15, 'byse.sx': 30 });

  await new Promise(r => setTimeout(r, 120));
  await store.drainWrites();
  assert.equal(writeCalls.length, 1);
  assert.deepEqual(writeCalls[0], { skipFsync: true, skipBackup: true });

  store.scheduleRotationCursorsSave({ 'voe.sx': 99, 'byse.sx': 198 }, 60_000);
  assert.equal(writeCalls.length, 1);
  const flushed = await store.flushRotationCursors({ durable: true });
  assert.equal(flushed, true);
  assert.equal(writeCalls.length, 2);
  assert.deepEqual(writeCalls[1], { skipFsync: false, skipBackup: false });

  const diskJson = JSON.parse(await fsp.readFile(store.filePath, 'utf8'));
  assert.deepEqual(diskJson.rotationCursors, { 'voe.sx': 99, 'byse.sx': 198 });
  assert.equal(store._rotationCursorsTimer, null);
});

test('UploadStatistics skips .bak/fsync on non-durable periodic ticks while preserving durable batch-done and shutdown flushes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-stats-durable-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const statsPath = path.join(tmpDir, 'upload-statistics.json');
  const stats = new UploadStatistics(statsPath);
  await stats.init([]);

  const payloadCalls = [];
  const origWritePayload = stats.writePayload.bind(stats);
  stats.writePayload = async (data, shouldCommit, options = {}) => {
    payloadCalls.push({ skipBackup: options.skipBackup === true, sync: options.sync !== false });
    return origWritePayload(data, shouldCommit, options);
  };

  stats.transfer('voe.sx', 4096);
  await stats.flush({ durable: false });
  assert.equal(payloadCalls.length, 1);
  assert.deepEqual(payloadCalls[0], { skipBackup: true, sync: false });

  await stats.flush();
  assert.equal(payloadCalls.length, 2);
  assert.deepEqual(payloadCalls[1], { skipBackup: false, sync: true });

  stats.transfer('byse.sx', 8192);
  await stats.flush({ durable: false });
  assert.equal(payloadCalls.length, 3);
  assert.equal(stats.flushSync(), true);
  const disk = JSON.parse(await fsp.readFile(statsPath, 'utf8'));
  assert.equal(disk.total.bytes, 12288);
  assert.equal(fs.existsSync(statsPath + '.bak'), true);
});

test('All 6 hoster undici.Agent configs share tuned socket connect options and renderer throttles queue persistence & unfocused sparkline', async () => {
  const expectedConnect = megaRangeReader.agentOptions.connect;
  assert.deepEqual(expectedConnect, {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: 256 * 1024
  });
  assert.deepEqual(hosters.__test.UPLOAD_AGENT_OPTIONS.connect, expectedConnect);
  assert.deepEqual(DoodstreamUploader.AGENT_OPTIONS.connect, expectedConnect);
  assert.deepEqual(VoeUploader.AGENT_OPTIONS.connect, expectedConnect);
  assert.deepEqual(VidmolyUploader.AGENT_OPTIONS.connect, expectedConnect);
  assert.deepEqual(ClouddropUploader.AGENT_OPTIONS.connect, expectedConnect);
  assert.deepEqual(clouddropLease.AGENT_OPTIONS.connect, expectedConnect);

  const rendererSrc = await fsp.readFile(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const requests = [];
  let intervalCalls = [];
  let clearIntervalCalls = 0;
  let focused = true;
  let hidden = false;
  let nextId = 1;
  const ctx = {
    closePreparationState: 'open',
    uploading: true,
    megaSpeedBps: 0,
    lastUploadStats: { globalSpeedKbs: 5000 },
    uploadSpeedState: { history: [100] },
    uploadSpeedTimer: null,
    _sparklineInitialized: true,
    _uploadSpeedTimerIntervalMs: 0,
    queuePersistThrottle: {
      cancel() {},
      request(_fn, delay, maxWait) { requests.push({ delay, maxWait }); }
    },
    persistQueueStateNow: () => Promise.resolve(),
    updateUploadSpeedSparkline: () => {},
    updateUploadSpeedDisplays: () => {},
    drawUploadSpeedSparkline: () => {},
    document: {
      get hidden() { return hidden; },
      hasFocus: () => focused
    },
    window: {
      setInterval(_fn, ms) {
        intervalCalls.push(ms);
        return nextId++;
      },
      clearInterval() {
        clearIntervalCalls += 1;
      }
    }
  };
  vm.runInNewContext([
    extractRendererFunction(rendererSrc, 'persistQueueStateSoon'),
    extractRendererFunction(rendererSrc, '_shouldRunSparklineTimer'),
    extractRendererFunction(rendererSrc, '_getSparklineIntervalMs'),
    extractRendererFunction(rendererSrc, '_syncUploadSpeedSparklineTimer')
  ].join('\n'), ctx);

  ctx.persistQueueStateSoon(false);
  ctx.uploading = false;
  ctx.persistQueueStateSoon(false);
  assert.deepEqual(requests, [
    { delay: 3000, maxWait: 20000 },
    { delay: 500, maxWait: undefined }
  ]);

  ctx.uploading = true;
  ctx._syncUploadSpeedSparklineTimer();
  assert.deepEqual(intervalCalls, [250]);
  focused = false;
  ctx._syncUploadSpeedSparklineTimer();
  assert.deepEqual(intervalCalls, [250, 1000]);
  assert.equal(clearIntervalCalls, 1);
  hidden = true;
  ctx._syncUploadSpeedSparklineTimer();
  assert.equal(clearIntervalCalls, 2);
  assert.equal(ctx.uploadSpeedTimer, null);
});
