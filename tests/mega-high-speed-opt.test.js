'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  MegaSmartProxyManager,
  getRecommendedChunkSize,
} = require('../lib/mega-smart-proxy');
const {
  MegaStageCoordinator,
} = require('../lib/mega-stage-coordinator');
const {
  createProxyFlowGovernor,
  downloadMegaFileToPath,
  prewarmMegaDownloadUrls,
  clearPrewarmedGUrlCache,
  ivForOffset,
  closeDirectAgent,
  teardownCryptoWorkerPool,
  teardownSparseWorker,
} = require('../lib/mega-downloader');

function listenServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server, sockets) {
  return new Promise((resolve) => {
    if (sockets) {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      sockets.clear();
    }
    if (!server) {
      resolve();
      return;
    }
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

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

function createEncryptedFixture(totalBytes, seed = 1) {
  const fileKey16 = Buffer.alloc(16);
  const nonce8 = Buffer.alloc(8);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = (seed * 31 + i * 7 + 5) & 0xff;
  }
  for (let i = 0; i < 8; i += 1) {
    nonce8[i] = (seed * 19 + i * 11 + 3) & 0xff;
  }
  const plain = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) {
    plain[i] = (seed * 13 + i * 29 + (i >> 8)) & 0xff;
  }
  const cipher = crypto.createCipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, 0));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const meta = {
    nodeId: `OPT${String(seed).padStart(4, '0')}`,
    fileName: `opt_fixture_${seed}.bin`,
    fileSize: totalBytes,
    sourceKind: 'file',
    fileKey16,
    nonce8,
  };
  return { meta, plain, encrypted, fileKey16, nonce8 };
}

test('MegaSmartProxyManager Top-K Hot-Set locks on fast proxies and replenishes from reserve on 509', async (t) => {
  const lines = Array.from({ length: 300 }, (_, i) => {
    const oct3 = Math.floor(i / 250);
    const oct4 = (i % 250) + 1;
    return `http://10.77.${oct3}.${oct4}:3129`;
  }).join('\n');

  const manager = new MegaSmartProxyManager({
    customProxies: lines,
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await manager.close();
  });

  manager.registerActiveDownloadSlots('dl-hot', 16);

  const fastKeys = [];
  for (let i = 0; i < 24; i += 1) {
    const key = `http://10.77.0.${i + 1}:3129`;
    fastKeys.push(key);
    manager.markSuccess(key, { bytes: 16 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 15 });
  }

  const seenDuringLock = new Set();
  for (let i = 0; i < 120; i += 1) {
    const p = manager.acquireProxy({ totalActiveSlots: 16 });
    assert.ok(p);
    seenDuringLock.add(p.key);
    manager.releaseProxy(p.key);
  }
  assert.ok(seenDuringLock.size <= 24, `expected locked hot-set <= 24 unique proxies, got ${seenDuringLock.size}`);
  for (const key of seenDuringLock) {
    assert.ok(fastKeys.includes(key), `unexpected cold exploration of ${key} while fast hot-set full`);
  }

  for (const key of fastKeys) {
    manager.blockProxy(key, '509');
  }
  const replacement = manager.acquireProxy({ totalActiveSlots: 16 });
  assert.ok(replacement, 'expected fresh reserve proxy after all hot-set proxies hit 509');
  assert.equal(fastKeys.includes(replacement.key), false);
  manager.releaseProxy(replacement.key);
  manager.unregisterActiveDownloadSlots('dl-hot');
});

test('MegaSmartProxyManager reuses 1 TCP socket for sequential Keep-Alive chunks and prevents probe/API EWMA poisoning', async (t) => {
  const payload = Buffer.alloc(64 * 1024, 0x5a);
  const sockets = new Set();
  let tcpConnects = 0;
  let httpRequests = 0;

  const server = http.createServer((req, res) => {
    httpRequests += 1;
    if (req.method === 'POST') {
      const body = JSON.stringify([{ g: 'http://cdn.test/dl/a', s: 1024 }]);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
        Connection: 'keep-alive',
      });
      res.end(body);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
      Connection: 'keep-alive',
    });
    res.end(payload);
  });
  server.keepAliveTimeout = 60000;
  server.on('connection', (sock) => {
    tcpConnects += 1;
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  const port = await listenServer(server);
  const proxyKey = `http://127.0.0.1:${port}`;
  const manager = new MegaSmartProxyManager({
    customProxies: proxyKey,
    usePublicProxyFallback: false,
  });

  t.after(async () => {
    await manager.close();
    await closeServer(server, sockets);
  });

  for (let i = 0; i < 6; i += 1) {
    const p = manager.acquireProxy();
    assert.ok(p);
    const res = await manager.fetchChunkViaProxy('http://gfs1.userstorage.mega.co.nz/dl/x/0-65535', p, {
      expectedLength: payload.length,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, payload.length);
  }

  assert.equal(httpRequests, 6);
  assert.equal(tcpConnects, 1, `expected 1 reused TCP socket for 6 sequential KA chunks, got ${tcpConnects}`);

  manager.markSuccess(proxyKey, { bytes: 16 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 10 });
  const beforeEma = manager.proxyEmaBps.get(proxyKey);
  assert.ok(beforeEma >= 15 * 1024 * 1024);

  manager.markSuccess(proxyKey, { bytes: 65536, elapsedMs: 200, ttfbMs: 12, isProbe: true });
  assert.equal(manager.proxyEmaBps.get(proxyKey), beforeEma);

  const apiRes = await manager.postMegaApiViaProxy('http://g.api.mega.co.nz/cs?id=1', [{ a: 'g', p: 'X' }]);
  assert.equal(apiRes.status, 200);
  assert.equal(manager.proxyEmaBps.get(proxyKey), beforeEma);

  assert.equal(
    getRecommendedChunkSize(15 * 1024 * 1024, { fileSize: 600 * 1024 * 1024, unassignedBytes: 512 * 1024 * 1024, activeSlots: 16 }),
    32 * 1024 * 1024
  );
  assert.equal(
    getRecommendedChunkSize(0, { fileSize: 256 * 1024 * 1024, unassignedBytes: 256 * 1024 * 1024, activeSlots: 16 }),
    4 * 1024 * 1024
  );
});

test('createProxyFlowGovernor ramps cleanly, rolls back in 1 window on BBR cliff, cuts on real congestion, and preserves fairness', async () => {
  const gov = createProxyFlowGovernor({
    initialLimit: 64,
    minLimit: 16,
    maxLimit: 192,
    evalWindowMs: 1000,
    holdMs: 5000,
  });

  gov.registerDownload('dl-1', 32);
  gov.registerDownload('dl-2', 32);
  gov.registerDownload('dl-3', 32);
  gov.registerDownload('dl-4', 32);
  assert.equal(gov.getState().currentLimit, 64);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-1'), 16);

  const held = [];
  for (let i = 0; i < 64; i += 1) {
    held.push(await gov.acquire(`dl-${(i % 4) + 1}`));
  }
  assert.equal(gov.getState().inFlight, 64);

  const now0 = 100000;
  for (let i = 0; i < 8; i += 1) {
    gov.recordCompletion(16 * 1024 * 1024, now0 + i * 50);
  }
  gov.recordCompletion(16 * 1024 * 1024, now0 + 700);
  const rampedLimit = gov.getState().currentLimit;
  assert.ok(rampedLimit > 64, `expected slow-start ramp > 64, got ${rampedLimit}`);

  for (let i = 0; i < 32; i += 1) {
    held.push(await gov.acquire(`dl-${(i % 4) + 1}`));
  }
  for (let i = 0; i < 6; i += 1) {
    gov.recordCompletion(4 * 1024 * 1024, now0 + 800 + i * 100);
  }
  gov.recordCompletion(4 * 1024 * 1024, now0 + 1500);
  assert.ok(
    gov.getState().currentLimit <= 64,
    `expected immediate 1-window BBR rollback to <= 64 on throughput collapse, got ${gov.getState().currentLimit}`
  );
  assert.equal(gov.tryAcquireBonus('dl-1', now0 + 1600), null);

  for (const rel of held) {
    rel();
  }

  gov.reset();
  const baseLimit = gov.getState().currentLimit;
  const now1 = 200000;
  for (let i = 0; i < 6; i += 1) {
    gov.recordCongestion(`http://10.0.0.${i + 1}:3129`, 'ECONNRESET', now1 + i * 10);
  }
  assert.ok(
    gov.getState().currentLimit < baseLimit,
    `expected severeBurst real network resets to cut limit below ${baseLimit}, got ${gov.getState().currentLimit}`
  );

  gov.unregisterDownload('dl-1');
  gov.unregisterDownload('dl-2');
  gov.unregisterDownload('dl-3');
  gov.unregisterDownload('dl-4');
});

test('downloadMegaFileToPath uses prefetchedGUrls with 0 API calls, shares direct-509 cooldown across files, and returns verifiedOnDisk', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-opt-dl-'));
  const f1 = createEncryptedFixture(1024 * 1024, 501);
  const f2 = createEncryptedFixture(1024 * 1024, 502);
  const sockets = new Set();
  let directHits = 0;
  let proxyHits = 0;
  let direct509Active = true;

  const cdnServer = http.createServer((req, res) => {
    const m = /\/dl\/f(\d+)\/(\d+)-(\d+)$/.exec(req.url || '');
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const isProxy = Boolean(req.headers['proxy-connection'] || /^http:\/\//i.test(req.url || ''));
    if (isProxy) {
      proxyHits += 1;
    } else {
      directHits += 1;
      if (direct509Active) {
        res.writeHead(509, { 'Content-Length': '0', 'X-MEGA-Error': '509' });
        res.end();
        return;
      }
    }
    const fx = Number(m[1]) === 1 ? f1 : f2;
    const start = Number(m[2]);
    const end = Number(m[3]);
    const slice = fx.encrypted.subarray(start, end + 1);
    res.writeHead(200, { 'Content-Length': String(slice.length), Connection: 'keep-alive' });
    res.end(slice);
  });
  cdnServer.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  const port = await listenServer(cdnServer);

  const proxyManager = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  t.after(async () => {
    clearPrewarmedGUrlCache();
    await proxyManager.close().catch(() => {});
    await closeDirectAgent().catch(() => {});
    await closeServer(cdnServer, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
    await Promise.resolve(teardownCryptoWorkerPool()).catch(() => {});
    await Promise.resolve(teardownSparseWorker()).catch(() => {});
  });

  let prewarmApiCalls = 0;
  const prewarmed = await prewarmMegaDownloadUrls(f1.meta, {
    count: 2,
    requestDownloadUrlImpl: async () => {
      prewarmApiCalls += 1;
      return { downloadUrl: `http://127.0.0.1:${port}/dl/f1`, size: f1.plain.length };
    },
  });
  assert.equal(prewarmApiCalls, 2);
  assert.equal(prewarmed.urls.length, 1);
  assert.equal(prewarmed.staticMode, true);

  let dl1ApiCalls = 0;
  const dest1 = path.join(tempDir, 'f1.bin');
  const res1 = await downloadMegaFileToPath(f1.meta, dest1, {
    downloadMode: 'auto',
    proxyManager,
    directConcurrency: 2,
    proxyMaxParallelSlots: 4,
    recheck509WindowMs: 60000,
    prefetchedGUrls: prewarmed.urls,
    requestDownloadUrlImpl: async () => {
      dl1ApiCalls += 1;
      return { downloadUrl: `http://127.0.0.1:${port}/dl/f1`, size: f1.plain.length };
    },
  });
  assert.equal(dl1ApiCalls, 0, 'expected 0 API calls when prefetchedGUrls supplied');
  assert.equal(res1.verifiedOnDisk, true);
  assert.equal(res1.mode, 'proxy-swarm');
  assert.ok(directHits >= 1);
  assert.ok(proxyHits >= 1);
  assert.deepEqual(await fsp.readFile(dest1), f1.plain);

  const directHitsAfterFile1 = directHits;
  const dest2 = path.join(tempDir, 'f2.bin');
  const res2 = await downloadMegaFileToPath(f2.meta, dest2, {
    downloadMode: 'auto',
    proxyManager,
    directConcurrency: 2,
    proxyMaxParallelSlots: 4,
    recheck509WindowMs: 60000,
    prefetchedGUrls: [`http://127.0.0.1:${port}/dl/f2`, `http://127.0.0.1:${port}/dl/f2`],
    requestDownloadUrlImpl: async () => {
      throw new Error('Should not call API when prefetchedGUrls supplied');
    },
  });
  assert.equal(res2.verifiedOnDisk, true);
  assert.equal(res2.mode, 'proxy-swarm');
  assert.equal(
    directHits,
    directHitsAfterFile1,
    `expected file 2 to skip wasted direct requests during shared 509 cooldown (${directHits} vs ${directHitsAfterFile1})`
  );
  assert.deepEqual(await fsp.readFile(dest2), f2.plain);
});

test('MegaStageCoordinator proactive prewarm, bounded tail-overlap, non-starvation on waiting-budget, and verifiedOnDisk stat skip', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-opt-stage-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-opt-stage',
    maxConcurrentFiles: 12,
    maxDiskBytes: 2000,
    maxActiveMegaDownloads: 3,
    prewarmLookahead: 4,
    prewarmConcurrency: 2,
  });

  const prewarmStarted = [];
  let prewarmInFlight = 0;
  let prewarmPeak = 0;
  coordinator.setPrewarmFactory(async (meta) => {
    prewarmInFlight += 1;
    prewarmPeak = Math.max(prewarmPeak, prewarmInFlight);
    prewarmStarted.push(meta.nodeId);
    await new Promise((r) => setTimeout(r, 15));
    prewarmInFlight -= 1;
    return [{ downloadUrl: `http://cdn.test/pre/${meta.nodeId}`, size: meta.fileSize }];
  });

  const gates = new Map();
  const receivedPrefetched = new Map();
  const origStat = fsp.stat;
  let statCallsOnReady = 0;
  fsp.stat = async function wrappedStat(target, ...rest) {
    if (String(target).includes('batch-opt-stage')) {
      statCallsOnReady += 1;
    }
    return origStat.call(this, target, ...rest);
  };
  t.after(() => {
    fsp.stat = origStat;
  });

  coordinator.setDownloadFactory(async (meta, ctx) => {
    receivedPrefetched.set(meta.nodeId, ctx.prefetchedGUrls || null);
    const gate = createDeferred();
    gates.set(meta.nodeId, { gate, onProgress: ctx.onProgress, destPath: ctx.destPath, size: meta.fileSize });
    await gate.promise;
    await fsp.writeFile(ctx.destPath, Buffer.alloc(meta.fileSize, 0x33));
    return { filePath: ctx.destPath, fileSize: meta.fileSize, fileName: meta.fileName, verifiedOnDisk: true };
  });

  for (let i = 1; i <= 2; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/BIG${i}`,
      { nodeId: `BIG${i}`, fileName: `big${i}.bin`, fileSize: 1500 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
  }
  for (let i = 1; i <= 5; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/SM${i}`,
      { nodeId: `SM${i}`, fileName: `sm${i}.bin`, fileSize: 100 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
  }

  const big1P = coordinator.acquireStagedFile('mega://file/BIG1', (destPath, ctx) => coordinator._downloadFactory(ctx.meta, { ...ctx, destPath }), { hoster: 'voe.sx' });
  const big2P = coordinator.acquireStagedFile('mega://file/BIG2', (destPath, ctx) => coordinator._downloadFactory(ctx.meta, { ...ctx, destPath }), { hoster: 'voe.sx' });
  await waitForCondition(() => gates.has('BIG1'));

  coordinator.kickPrefetch();
  await waitForCondition(() => gates.has('SM1') && gates.has('SM2'));

  assert.equal(coordinator.getStats().activeDownloads, 3);
  assert.ok(prewarmPeak <= 2 && prewarmStarted.length >= 2);

  gates.get('SM1').onProgress({ percent: 95, downloadedBytes: 95, totalBytes: 100, tailDraining: true });
  await waitForCondition(() => gates.has('SM3'));
  assert.ok(coordinator.getStats().activeDownloads <= 3);
  assert.ok(
    Array.isArray(receivedPrefetched.get('SM3')) && receivedPrefetched.get('SM3').length === 1,
    'expected SM3 to receive pre-warmed gUrls from setPrewarmFactory'
  );

  for (const id of ['BIG1', 'SM1', 'SM2', 'SM3']) {
    gates.get(id).gate.resolve();
  }
  await big1P;
  await coordinator.releaseHoster('mega://file/BIG1', 'voe.sx');
  await waitForCondition(() => gates.has('BIG2'));

  while (gates.size > 0) {
    for (const [id, item] of Array.from(gates.entries())) {
      gates.delete(id);
      item.gate.resolve();
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  await big2P;
  await waitForCondition(() => coordinator.getStats().activeDownloads === 0);
  assert.equal(coordinator._tailOverlapCount, 0);
  assert.equal(statCallsOnReady, 0, `expected verifiedOnDisk: true to skip redundant fsp.stat, got ${statCallsOnReady}`);

  await coordinator.cleanupBatch({ clearRetryCache: true });
});

test('parallel direct reads preserve AES-CTR offsets, packet boundaries and cancellation under backpressure', async t => {
  const { MegaRangeReader, isDecodedRange } = require('../lib/mega-range-reader');
  const { encrypted, plain, fileKey16, nonce8 } = createEncryptedFixture(5 * 1024 * 1024 + 97, 81);
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (req.url === '/pending') return;
    if (req.url === '/quota') {
      res.writeHead(200, { 'x-mega-error': '509' });
      res.end('quota');
      return;
    }
    const start = Number(req.url.slice(1));
    res.writeHead(206, { 'Content-Length': encrypted.length - start });
    res.write(encrypted.subarray(start, start + 113));
    res.end(encrypted.subarray(start + 113));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const reader = new MegaRangeReader(512 * 1024);
  t.after(async () => {
    await reader.close();
    await closeServer(server, sockets);
  });
  const port = await listenServer(server);
  const read = (part, signal, start = 0) => reader.read('http://127.0.0.1:' + port + '/' + part, {
    signal, key: fileKey16, iv: ivForOffset(nonce8, start), skip: start % 16
  });
  const controller = new AbortController();
  const waiting = new AbortController();
  const pending = read('pending', waiting.signal);
  waiting.abort(new Error('stop-before-headers'));
  await assert.rejects(pending, /stop-before-headers/);
  const held = await read(0, controller.signal);
  assert.equal(held.statusCode, 206);
  assert.equal(isDecodedRange(held.body), true);
  assert.equal(isDecodedRange({}), false);
  await waitForCondition(() => held.body.readableLength > 0);
  await Promise.all([0, 7, 524287, 786443, 2097152, 4000001].map(async start => {
    const { statusCode, body } = await read(start, new AbortController().signal, start);
    assert.equal(statusCode, 206);
    const received = [];
    for await (const chunk of body) received.push(chunk);
    assert.ok(plain.subarray(start).equals(Buffer.concat(received)), 'AES-CTR offset ' + start);
  }));
  assert.ok(held.body.readableLength <= 2 * 512 * 1024);
  const stopped = new Promise(resolve => held.body.once('error', resolve));
  controller.abort(new Error('stop-after-headers'));
  assert.match((await stopped).message, /stop-after-headers/);
  const quota = await read('quota', new AbortController().signal);
  assert.equal(quota.headers['x-mega-error'], '509');
  quota.body.destroy();
  await reader.close();
  assert.equal(reader.size, 0);
});

test('direct worker commits checked bytes at their file offsets after a partial range retry', async t => {
  const { encrypted, plain, meta } = createEncryptedFixture(13 * 1024 * 1024 + 37, 82);
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-parallel-read-'));
  const dest = path.join(temp, 'output.bin');
  const ranges = [];
  let short = true;
  const server = http.createServer((req, res) => {
    const [, startRaw, endRaw] = req.url.match(/(\d+)-(\d+)$/);
    const start = Number(startRaw);
    const end = Number(endRaw) + 1;
    ranges.push([start, end]);
    res.on('error', () => {});
    res.writeHead(200, { 'Content-Length': end - start });
    if (short && end - start > 1024 * 1024) {
      short = false;
      res.write(encrypted.subarray(start, start + 720013), () => res.destroy());
    } else res.end(encrypted.subarray(start, end));
  });
  t.after(async () => {
    await closeDirectAgent();
    await teardownCryptoWorkerPool();
    server.closeAllConnections();
    await closeServer(server);
    await fsp.rm(temp, { recursive: true, force: true });
  });
  const port = await listenServer(server);
  const file = await downloadMegaFileToPath(meta, dest, {
    downloadMode: 'direct-only', directChunkSizeBytes: 4 * 1024 * 1024, directConcurrency: 3,
    directRetryBaseDelayMs: 1, directRetryMaxDelayMs: 5,
    requestDownloadUrlImpl: async () => ({ downloadUrl: 'http://127.0.0.1:' + port + '/file', size: plain.length })
  });
  assert.equal(short, false);
  assert.ok(ranges.length > 3);
  assert.equal(file.verifiedOnDisk, true);
  assert.ok(plain.equals(await fsp.readFile(dest)));
  assert.deepEqual(await fsp.readdir(temp), ['output.bin']);
});

test('direct reader handles startup failure, shutdown before headers and connection failures without replay', { timeout: 10000 }, async t => {
  const { MegaRangeReader } = require('../lib/mega-range-reader');
  const reader = new MegaRangeReader(512 * 1024);
  const controller = new AbortController();
  const options = { signal: controller.signal, key: Buffer.alloc(16), iv: Buffer.alloc(16), skip: 0 };
  const accepted = createDeferred();
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    accepted.resolve();
    if (req.url === '/broken') res.destroy();
  });
  const port = await listenServer(server);
  t.after(async () => {
    await reader.close();
    server.closeAllConnections();
    await closeServer(server);
  });
  const url = 'http://127.0.0.1:' + port;
  const pending = reader.read(url + '/pending', options);
  const rejected = assert.rejects(pending, /interrupted/);
  await Promise.all([reader.close(), rejected]);
  const loadFailure = new MegaRangeReader(512 * 1024);
  loadFailure._acquire = () => { throw Error('Worker initialization failed'); };
  assert.equal(await loadFailure.read(url + '/missing', options), null);
  assert.equal(requests, 0);
  const started = reader.read(url + '/pending', options);
  await accepted.promise;
  controller.abort(new Error('user cancelled'));
  await assert.rejects(started, /user cancelled/);
  await assert.rejects(reader.read(url + '/broken', { ...options, signal: new AbortController().signal }), error => {
    assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.code));
    return true;
  });
  assert.equal(requests, 2);
});

test('stream pools retain backpressure, live socket accounting, pacing and exact bytes until release', { timeout: 15000 }, async t => {
  const { MegaRangeReader, isDecodedRange } = require('../lib/mega-range-reader');
  const { openProxyChunkStream, parseProxyLine } = require('../lib/mega-smart-proxy');
  const { encrypted, plain, fileKey16, nonce8 } = createEncryptedFixture(2 * 1024 * 1024 + 33, 54);
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    res.writeHead(200, { 'Content-Length': encrypted.length, 'x-test': 'local' });
    res.end(encrypted);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const reader = new MegaRangeReader(512 * 1024);
  t.after(async () => {
    await reader.close();
    await closeServer(server, sockets);
  });
  const port = await listenServer(server);
  const entry = parseProxyLine('http://127.0.0.1:' + port);
  const agentCache = new Map();
  let starts = 0;
  let success = 0;
  let releases = 0;
  const options = {
    agentCache,
    poolIndex: new Map(),
    connectPacer: {
      async acquire() { starts++; },
      recordSuccess() { success++; },
      recordCongestion() {}
    },
    reader,
    range: { key: fileKey16, iv: ivForOffset(nonce8, 0), skip: 0 },
    onRelease() { releases++; }
  };
  for (let i = 0; i < 2; i++) {
    const response = await openProxyChunkStream('http://127.0.0.1:1/files', entry, options);
    assert.equal(response.status, 200);
    assert.equal(response.headers['x-test'], 'local');
    assert.ok(isDecodedRange(response.body));
    const pool = agentCache.get(entry.key);
    await waitForCondition(() => response.body.readableLength > 0);
    assert.ok(pool.stats.running > 0);
    assert.ok(response.body.readableLength <= 1024 * 1024);
    const received = [];
    for await (const chunk of response.body) received.push(chunk);
    response.release(true);
    response.release(true);
    assert.ok(plain.equals(Buffer.concat(received)));
    await waitForCondition(() => pool.stats.running === 0);
    assert.equal(pool.stats.connected, 1);
  }
  assert.equal(starts, 1);
  assert.equal(success, 2);
  assert.equal(releases, 2);
  assert.equal(sockets.size, 1);
  const unread = await openProxyChunkStream('http://127.0.0.1:1/files', entry, options);
  await waitForCondition(() => unread.body.readableLength > 0);
  const pool = agentCache.get(entry.key);
  await pool.destroy();
  assert.ok(unread.body.destroyed);
  unread.release(false);
  assert.equal(releases, 3);
  await waitForCondition(() => sockets.size === 0 && pool.stats.running === 0);
});

test('a rejected local tunnel keeps the original response status and releases exactly one pool slot', { timeout: 10000 }, async t => {
  const { MegaRangeReader } = require('../lib/mega-range-reader');
  const { openProxyChunkStream, parseProxyLine } = require('../lib/mega-smart-proxy');
  const server = http.createServer();
  server.on('connect', (_, socket) => {
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const reader = new MegaRangeReader(512 * 1024);
  t.after(async () => {
    await reader.close();
    await closeServer(server);
  });
  const port = await listenServer(server);
  let releases = 0;
  const agentCache = new Map();
  const response = await openProxyChunkStream(
    'https://127.0.0.1:1/file', parseProxyLine('http://127.0.0.1:' + port),
    { reader, agentCache, poolIndex: new Map(), onRelease: () => { releases++; } }
  );
  assert.equal(response.status, 407);
  assert.equal(response.isProxyAuthError, true);
  response.release();
  response.release();
  assert.equal(releases, 1);
  assert.equal(agentCache.size, 0);
});
