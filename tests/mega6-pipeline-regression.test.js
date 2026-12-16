'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { MegaStageCoordinator } = require('../lib/mega-stage-coordinator');
const { MegaSmartProxyManager } = require('../lib/mega-smart-proxy');
const {
  GLOBAL_DIRECT_SOCKET_CAP,
  GLOBAL_DISK_WRITE_LIMIT,
  GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES,
  GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES,
  CRYPTO_WORKER_POOL_SIZE,
  HYBRID_DIRECT_TIMEOUT_MS,
  HYBRID_DIRECT_MAX_CONSECUTIVE_RETRIES,
  MAX_DISK_WRITE_PAUSE_MS,
  MAX_PAUSED_CHUNK_ELAPSED_MS,
  createDirectSocketGovernor,
  ivForOffset,
  downloadMegaFileToPath,
} = require('../lib/mega-downloader');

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
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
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
    nodeId: `M6NODE${String(seed).padStart(4, '0')}`,
    fileName: `mega6_fixture_${seed}.bin`,
    fileSize: totalBytes,
    sourceKind: 'file',
    fileKey16,
    nonce8,
  };
  return { meta, plain, encrypted, fileKey16, nonce8 };
}

function parseRangeFromChunkUrl(url) {
  const match = /\/(\d+)-(\d+)$/.exec(String(url));
  assert.ok(match, `expected range suffix in ${url}`);
  return { start: Number(match[1]), end: Number(match[2]) };
}

function createAsyncBody(parts, errorAfter) {
  return {
    on() {},
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        yield part;
      }
      if (errorAfter) {
        throw errorAfter;
      }
    },
    destroy() {},
  };
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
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

test('MegaStageCoordinator lost-wakeup fix pumps download waiters and prefetch when cleaned mid-download', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-lostwakeup-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-lost-wakeup',
    maxConcurrentFiles: 4,
    maxActiveMegaDownloads: 1,
  });

  const f1Started = createDeferred();
  const f1Gate = createDeferred();
  const f2Started = createDeferred();
  const prefetched = [];

  coordinator.setDownloadFactory(async (meta, ctx) => {
    prefetched.push(meta.nodeId);
    await fsp.writeFile(ctx.destPath, Buffer.alloc(64, 0x33));
    return { filePath: ctx.destPath, fileSize: 64, fileName: meta.fileName };
  });

  coordinator.registerFilePlan('mega://file/LW1', { nodeId: 'LW1', fileName: 'lw1.bin', fileSize: 64 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/LW2', { nodeId: 'LW2', fileName: 'lw2.bin', fileSize: 64 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/LW3', { nodeId: 'LW3', fileName: 'lw3.bin', fileSize: 64 }, ['voe.sx'], { autoPrefetch: false });

  const p1 = coordinator.acquireStagedFile('mega://file/LW1', async (destPath, ctx) => {
    f1Started.resolve();
    await new Promise((_, reject) => {
      if (ctx.signal.aborted) {
        reject(ctx.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      ctx.signal.addEventListener('abort', () => {
        reject(ctx.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    return { filePath: destPath, fileSize: 64 };
  });

  await f1Started.promise;

  const p2 = coordinator.acquireStagedFile('mega://file/LW2', async (destPath) => {
    f2Started.resolve();
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x44));
    return { filePath: destPath, fileSize: 64, fileName: 'lw2.bin' };
  });

  await waitForCondition(() => coordinator.getStats().downloadQueuedFiles === 1);

  const p1Rejection = assert.rejects(p1, (err) => err && err.name === 'AbortError');
  const entry1 = coordinator._plans.get('mega://file/LW1');
  await coordinator._finalizeCleanup(entry1, { force: true });

  await p1Rejection;
  await f2Started.promise;
  const res2 = await p2;
  assert.equal(res2.fileName, 'lw2.bin');

  await waitForCondition(() => coordinator.getStagedIfReady('mega://file/LW3') !== null);
  assert.deepEqual(prefetched, ['LW3']);
  assert.equal(coordinator.getStats().activeDownloads, 0);

  const f4Started = createDeferred();
  const f4Release = createDeferred();
  coordinator.registerFilePlan('mega://file/LW4', { nodeId: 'LW4', fileName: 'lw4.bin', fileSize: 64 }, ['voe.sx'], { autoPrefetch: false });
  coordinator.registerFilePlan('mega://file/LW5', { nodeId: 'LW5', fileName: 'lw5.bin', fileSize: 64 }, ['voe.sx'], { autoPrefetch: false });

  const p4 = coordinator.acquireStagedFile('mega://file/LW4', async (destPath) => {
    f4Started.resolve();
    await f4Release.promise;
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x55)).catch(() => {});
    return { filePath: destPath, fileSize: 64, fileName: 'lw4.bin' };
  });
  await f4Started.promise;

  const p5 = coordinator.acquireStagedFile('mega://file/LW5', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(64, 0x66));
    return { filePath: destPath, fileSize: 64, fileName: 'lw5.bin' };
  });

  const p4Rejection = assert.rejects(p4, (err) => err && err.name === 'AbortError');
  const entry4 = coordinator._plans.get('mega://file/LW4');
  await coordinator._finalizeCleanup(entry4, { force: true });
  f4Release.resolve();
  await p4Rejection;
  assert.equal(entry4.state, 'cleaned');

  const res5 = await p5;
  assert.equal(res5.fileName, 'lw5.bin');
  assert.equal(coordinator.getStats().activeDownloads, 0);

  f1Gate.resolve();
  await coordinator.cleanupBatch();
});

test('MegaStageCoordinator does not pre-lock stage slots or disk budget for waiting-download entries and avoids budget/slot deadlock', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-nolock-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-nolock',
    maxConcurrentFiles: 40,
    maxActiveMegaDownloads: 6,
    maxDiskBytes: 25000,
  });

  const gates = new Map();
  for (let i = 1; i <= 30; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/NL${i}`,
      { nodeId: `NL${i}`, fileName: `nl${i}.bin`, fileSize: 1000 },
      ['doodstream.com'],
      { autoPrefetch: false }
    );
  }

  const allPromises = Array.from({ length: 30 }, (_, idx) => {
    const i = idx + 1;
    const key = `mega://file/NL${i}`;
    return coordinator.acquireStagedFile(key, async (destPath) => {
      const gate = createDeferred();
      gates.set(key, gate);
      await gate.promise;
      await fsp.writeFile(destPath, Buffer.alloc(1000, 0x22));
      return { filePath: destPath, fileSize: 1000, fileName: `nl${i}.bin` };
    });
  });

  await waitForCondition(() => gates.size === 6);
  const stats = coordinator.getStats();
  assert.equal(stats.activeDownloads, 6);
  assert.equal(stats.activeFiles, 6);
  assert.equal(stats.reservedDiskBytes, 6000);
  assert.equal(stats.downloadQueuedFiles, 24);

  let heldCount = 0;
  for (const entry of coordinator._plans.values()) {
    if (entry.slotHeld) heldCount += 1;
  }
  assert.equal(heldCount, 6);

  let settledAll = false;
  const isSettledAll = () => settledAll;
  const allDone = Promise.all(allPromises).then((res) => {
    settledAll = true;
    return res;
  });

  while (!isSettledAll()) {
    await waitForCondition(() => {
      if (isSettledAll() || gates.size > 0) return true;
      for (const entry of coordinator._plans.values()) {
        if (entry.state === 'ready') return true;
      }
      return false;
    });
    const entries = Array.from(gates.entries());
    for (const [k, gate] of entries) {
      gates.delete(k);
      gate.resolve();
    }
    const readyKeys = [];
    for (const [k, entry] of coordinator._plans.entries()) {
      if (entry.state === 'ready') readyKeys.push(k);
    }
    for (const k of readyKeys) {
      await coordinator.releaseHoster(k, 'doodstream.com');
    }
    if (!isSettledAll() && gates.size === 0 && readyKeys.length === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  const results = await allDone;
  assert.equal(results.length, 30);
  await coordinator.cleanupBatch();

  const fullCoord = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-nodeadlock',
    maxConcurrentFiles: 3,
    maxActiveMegaDownloads: 2,
    maxDiskBytes: 10000,
  });

  for (let i = 1; i <= 5; i += 1) {
    fullCoord.registerFilePlan(
      `mega://file/ND${i}`,
      { nodeId: `ND${i}`, fileName: `nd${i}.bin`, fileSize: 500 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
  }

  for (let i = 1; i <= 3; i += 1) {
    await fullCoord.acquireStagedFile(`mega://file/ND${i}`, async (destPath) => {
      await fsp.writeFile(destPath, Buffer.alloc(500, 0x31));
      return { filePath: destPath, fileSize: 500, fileName: `nd${i}.bin` };
    });
  }

  assert.equal(fullCoord.getStats().activeFiles, 3);
  assert.equal(fullCoord.getStats().activeDownloads, 0);

  const nd4 = fullCoord.acquireStagedFile('mega://file/ND4', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(500, 0x32));
    return { filePath: destPath, fileSize: 500, fileName: 'nd4.bin' };
  });
  const nd5 = fullCoord.acquireStagedFile('mega://file/ND5', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(500, 0x33));
    return { filePath: destPath, fileSize: 500, fileName: 'nd5.bin' };
  });

  await waitForCondition(() => fullCoord.getStats().budgetWaitingFiles === 2);
  assert.equal(fullCoord.getStats().activeDownloads, 0);

  await fullCoord.releaseHoster('mega://file/ND1', 'voe.sx');
  await nd4;
  await fullCoord.releaseHoster('mega://file/ND2', 'voe.sx');
  await nd5;
  assert.equal(fullCoord.getStats().activeDownloads, 0);
  assert.equal(fullCoord.getStats().readyFiles, 3);

  await fullCoord.cleanupBatch();
});

test('MegaStageCoordinator hoster-fair admission prevents wave-1 hoster from starving wave-2 hoster in both demand and prefetch', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-fair-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const coordinator = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-fair-demand',
    maxConcurrentFiles: 40,
    maxActiveMegaDownloads: 2,
    maxDiskBytes: 100000,
  });

  const startOrder = [];
  const gates = [];

  for (let i = 1; i <= 15; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/DOOD${i}`,
      { nodeId: `DOOD${i}`, fileName: `dood${i}.bin`, fileSize: 200 },
      ['doodstream.com'],
      { autoPrefetch: false }
    );
  }
  for (let i = 1; i <= 15; i += 1) {
    coordinator.registerFilePlan(
      `mega://file/VOE${i}`,
      { nodeId: `VOE${i}`, fileName: `voe${i}.bin`, fileSize: 200 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
  }

  const allKeys = [
    ...Array.from({ length: 15 }, (_, i) => `mega://file/DOOD${i + 1}`),
    ...Array.from({ length: 15 }, (_, i) => `mega://file/VOE${i + 1}`),
  ];

  const promises = allKeys.map((key) => coordinator.acquireStagedFile(key, async (destPath, ctx) => {
    startOrder.push(ctx.meta.nodeId);
    const gate = createDeferred();
    gates.push(gate);
    await gate.promise;
    await fsp.writeFile(destPath, Buffer.alloc(200, 0x41));
    return { filePath: destPath, fileSize: 200, fileName: ctx.meta.fileName };
  }));

  await waitForCondition(() => startOrder.length === 2);

  while (startOrder.length < 12) {
    const started = startOrder.length;
    gates.shift().resolve();
    await waitForCondition(() => startOrder.length > started);
  }

  const first12 = startOrder.slice(0, 12);
  const voeInFirst12 = first12.filter((id) => id.startsWith('VOE')).length;
  const doodInFirst12 = first12.filter((id) => id.startsWith('DOOD')).length;
  assert.ok(voeInFirst12 >= 5, `expected >= 5 VOE downloads in first 12, got ${voeInFirst12} (${first12.join(',')})`);
  assert.ok(doodInFirst12 >= 5, `expected >= 5 DOOD downloads in first 12, got ${doodInFirst12} (${first12.join(',')})`);

  while (startOrder.length < allKeys.length) {
    while (gates.length > 0) gates.shift().resolve();
    await waitForCondition(() => gates.length > 0);
  }
  while (gates.length > 0) gates.shift().resolve();
  await Promise.all(promises);
  await coordinator.cleanupBatch();

  const prefetchCoord = new MegaStageCoordinator({
    tempRoot,
    batchId: 'batch-fair-prefetch',
    maxConcurrentFiles: 40,
    maxActiveMegaDownloads: 6,
    maxDiskBytes: 100000,
  });

  const prefetchStarted = [];
  const prefetchGates = [];
  prefetchCoord.setDownloadFactory(async (meta, ctx) => {
    prefetchStarted.push(meta.nodeId);
    const gate = createDeferred();
    prefetchGates.push(gate);
    await gate.promise;
    await fsp.writeFile(ctx.destPath, Buffer.alloc(200, 0x42));
    return { filePath: ctx.destPath, fileSize: 200, fileName: meta.fileName };
  });

  for (let i = 1; i <= 10; i += 1) {
    prefetchCoord.registerFilePlan(
      `mega://file/PD${i}`,
      { nodeId: `PD${i}`, fileName: `pd${i}.bin`, fileSize: 200 },
      ['doodstream.com'],
      { autoPrefetch: false }
    );
  }
  for (let i = 1; i <= 10; i += 1) {
    prefetchCoord.registerFilePlan(
      `mega://file/PV${i}`,
      { nodeId: `PV${i}`, fileName: `pv${i}.bin`, fileSize: 200 },
      ['voe.sx'],
      { autoPrefetch: false }
    );
  }

  const launched = prefetchCoord.kickPrefetch();
  assert.equal(launched, 6);
  await waitForCondition(() => prefetchStarted.length === 6);
  const pdCount = prefetchStarted.filter((id) => id.startsWith('PD')).length;
  const pvCount = prefetchStarted.filter((id) => id.startsWith('PV')).length;
  assert.equal(pdCount, 3);
  assert.equal(pvCount, 3);

  while (prefetchGates.length > 0) {
    prefetchGates.shift().resolve();
  }
  await prefetchCoord.cleanupBatch();
});

test('hybrid mode hedges stalled direct chunks via proxy workers and aborts hung direct request quickly', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-hybrid-hedge-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const destPath = path.join(tempDir, 'hybrid-hedged.bin');
  const fixture = createEncryptedFixture(2 * 1024 * 1024, 201);
  let hungDirectAbortedWithHedgeWon = false;
  let directCalls = 0;

  const proxies = Array.from({ length: 4 }, (_, idx) => ({
    key: `http://198.51.201.${idx + 1}:3129`,
    host: `198.51.201.${idx + 1}`,
    port: 3129,
    protocol: 'http',
    tier: 'private',
  }));
  let cursor = 0;

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) continue;
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      await new Promise((r) => setTimeout(r, 15));
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 4, privateTotal: 4, verifiedHealthy: 4, blocked: 0, banned509: 0, topLaneCount: 4 };
    },
  };

  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'hybrid',
    directConcurrency: 1,
    directChunkSizeBytes: 512 * 1024,
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 512 * 1024,
    directTimeoutMs: 15000,
    hedgeMinAgeMs: 120,
    hedgeTailMinAgeMs: 80,
    proxyManager,
    directSocketGovernor: createDirectSocketGovernor({ maxLimit: 24 }),
    requestDownloadUrlImpl: async () => ({
      downloadUrl: 'http://cdn-hybrid-hedge.test/dl/file201',
      size: fixture.plain.length,
    }),
    fetchImpl: (_url, init) => {
      directCalls += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const reason = init.signal.reason || new Error('Aborted');
          if (reason && reason.code === 'HEDGE_WON') {
            hungDirectAbortedWithHedgeWon = true;
          }
          reject(reason);
        }, { once: true });
      });
    },
  });

  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3000, `expected hybrid direct hedge to beat 15s direct timeout in <3s, took ${elapsedMs}ms`);
  assert.ok(directCalls >= 1);
  assert.equal(hungDirectAbortedWithHedgeWon, true);
  assert.ok(result.stats.hedgedWins >= 1, `expected hedgedWins >= 1, got ${result.stats.hedgedWins}`);
  assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
});

test('hybrid mode uses fast 2-retry direct failover and exposes scaled 6x global limits', async (t) => {
  assert.equal(GLOBAL_STREAM_BACKPRESSURE_HIGH_WATER_BYTES, 320 * 1024 * 1024);
  assert.equal(GLOBAL_STREAM_BACKPRESSURE_LOW_WATER_BYTES, 160 * 1024 * 1024);
  assert.equal(CRYPTO_WORKER_POOL_SIZE, Math.min(6, Math.max(2, Math.floor((os.cpus().length || 4) / 2))));
  assert.equal(GLOBAL_DISK_WRITE_LIMIT, 20);
  assert.equal(GLOBAL_DIRECT_SOCKET_CAP, 24);
  assert.equal(HYBRID_DIRECT_TIMEOUT_MS, 12000);
  assert.equal(HYBRID_DIRECT_MAX_CONSECUTIVE_RETRIES, 2);
  assert.equal(MAX_DISK_WRITE_PAUSE_MS, 20000);
  assert.equal(MAX_PAUSED_CHUNK_ELAPSED_MS, 30000);

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-hybrid-failover-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const destPath = path.join(tempDir, 'hybrid-failover.bin');
  const fixture = createEncryptedFixture(512 * 1024, 202);
  let directAttempts = 0;
  let proxyCalls = 0;

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy() {
      return { key: 'http://198.51.202.1:3129', host: '198.51.202.1', port: 3129, protocol: 'http', tier: 'private' };
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      proxyCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 1, privateTotal: 1, verifiedHealthy: 1, blocked: 0, banned509: 0, topLaneCount: 1 };
    },
  };

  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'hybrid',
    directConcurrency: 1,
    directChunkSizeBytes: 512 * 1024,
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 512 * 1024,
    directRetryBaseDelayMs: 5,
    directRetryMaxDelayMs: 10,
    hedgeMinAgeMs: 60000,
    hedgeTailMinAgeMs: 60000,
    proxyManager,
    directSocketGovernor: createDirectSocketGovernor({ maxLimit: 24 }),
    requestDownloadUrlImpl: async () => ({
      downloadUrl: 'http://cdn-hybrid-failover.test/dl/file202',
      size: fixture.plain.length,
    }),
    fetchImpl: async () => {
      directAttempts += 1;
      const err = new Error('read ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    },
  });

  assert.equal(directAttempts, 2);
  assert.ok(proxyCalls >= 1);
  assert.equal(result.mode, 'proxy-swarm');
  assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
});

test('bounded diskWritePaused does not freeze proxy timeout/eviction indefinitely', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-pause-bound-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const destPath = path.join(tempDir, 'pause-bounded.bin');
  const fixture = createEncryptedFixture(512 * 1024, 203);
  const badProxy = { key: 'http://198.51.203.1:3129', host: '198.51.203.1', port: 3129, protocol: 'http', tier: 'private' };
  const goodProxy = { key: 'http://198.51.203.2:3129', host: '198.51.203.2', port: 3129, protocol: 'http', tier: 'private' };
  const softExcluded = new Set();
  const blocked = new Set();
  let badAborted = false;

  const origOpen = fs.promises.open;
  let firstWriteDelayed = false;
  fs.promises.open = async function wrappedOpen(filePath, flags, mode) {
    const handle = await origOpen.call(this, filePath, flags, mode);
    if (String(filePath) === `${destPath}.part`) {
      const origWrite = handle.write.bind(handle);
      handle.write = async (...args) => {
        if (!firstWriteDelayed) {
          firstWriteDelayed = true;
          await new Promise((r) => setTimeout(r, 450));
        }
        return origWrite(...args);
      };
    }
    return handle;
  };

  t.after(() => {
    fs.promises.open = origOpen;
  });

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (const p of [badProxy, goodProxy]) {
        if (blocked.has(p.key) || softExcluded.has(p.key)) continue;
        if (excludeSet && excludeSet.has(p.key)) continue;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async openProxyChunkStream(url, proxy, opts) {
      const { start, end } = parseRangeFromChunkUrl(url);
      const slice = fixture.encrypted.subarray(start, end + 1);
      if (proxy.key === badProxy.key) {
        let destroyed = false;
        const body = {
          on() {},
          destroy() {
            destroyed = true;
          },
          async *[Symbol.asyncIterator]() {
            yield slice.subarray(0, 512 * 1024 - 16);
            await new Promise((resolve) => {
              const onAbort = () => {
                badAborted = true;
                resolve();
              };
              if (opts.signal.aborted) {
                onAbort();
                return;
              }
              opts.signal.addEventListener('abort', onAbort, { once: true });
            });
            if (destroyed || opts.signal.aborted) {
              throw opts.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
          },
        };
        return {
          status: 200,
          headers: { 'content-length': String(slice.length) },
          body,
          destroyPool() {},
          release() {},
        };
      }
      return {
        status: 200,
        headers: { 'content-length': String(slice.length) },
        body: createAsyncBody([slice]),
        destroyPool() {},
        release() {},
      };
    },
    markSuccess() {},
    softExclude(key) {
      softExcluded.add(key);
    },
    blockProxy(key) {
      blocked.add(key);
    },
    getStats() {
      return { total: 2, privateTotal: 2, verifiedHealthy: 2, blocked: blocked.size, softExcluded: softExcluded.size, banned509: 0 };
    },
  };

  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 512 * 1024,
    proxyIdleTimeoutMs: 120,
    proxyTotalTimeoutMs: 220,
    maxDiskWritePauseMs: 150,
    maxPausedChunkElapsedMs: 220,
    hedgeMinAgeMs: 60000,
    hedgeTailMinAgeMs: 60000,
    proxyManager,
    requestDownloadUrlImpl: async () => ({
      downloadUrl: 'http://cdn-pause-bound.test/dl/file203',
      size: fixture.plain.length,
    }),
  });

  assert.equal(badAborted, true);
  assert.equal(result.fileSize, fixture.plain.length);
  assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
});

test('async gUrl pool warmup starts downloading after 2 tokens while expanding remaining tokens in background', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-async-gurl-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const destPath = path.join(tempDir, 'async-gurl.bin');
  const fixture = createEncryptedFixture(6 * 1024 * 1024, 204);
  let issuedTokens = 0;
  let firstChunkRequestedBeforeToken3 = false;
  let partFileExistedBeforeToken3 = false;
  const releaseExtraTokens = createDeferred();
  const token3Started = createDeferred();

  const proxies = Array.from({ length: 24 }, (_, idx) => ({
    key: `http://198.51.204.${idx + 1}:3129`,
    host: `198.51.204.${idx + 1}`,
    port: 3129,
    protocol: 'http',
    tier: 'private',
  }));
  let cursor = 0;

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) continue;
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      if (issuedTokens <= 2) {
        firstChunkRequestedBeforeToken3 = true;
        if (fs.existsSync(`${destPath}.part`)) {
          partFileExistedBeforeToken3 = true;
        }
        releaseExtraTokens.resolve();
      }
      await new Promise((r) => setTimeout(r, 25));
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 24, privateTotal: 24, verifiedHealthy: 24, blocked: 0, banned509: 0, topLaneCount: 24 };
    },
  };

  let requestCount = 0;
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 24,
    proxyChunkSizeBytes: 512 * 1024,
    proxyManager,
    requestDownloadUrlImpl: async (_meta, opts) => {
      requestCount += 1;
      const mySeq = requestCount;
      if (mySeq > 2) {
        token3Started.resolve();
        await Promise.race([
          releaseExtraTokens.promise,
          new Promise((_, reject) => {
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => reject(opts.signal.reason || new Error('Aborted')), { once: true });
            }
          }),
        ]);
      }
      issuedTokens += 1;
      return {
        downloadUrl: `http://cdn-async-gurl.test/dl/tok-${mySeq}`,
        size: fixture.plain.length,
      };
    },
  });

  assert.equal(firstChunkRequestedBeforeToken3, true);
  assert.equal(partFileExistedBeforeToken3, true);
  assert.ok(result.stats.gUrlTokens >= 4, `expected background expansion to reach >= 4 tokens, got ${result.stats.gUrlTokens}`);
  assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
});

test('MegaSmartProxyManager tracks global active download slots across 6 parallel downloads and unregisters cleanly in finally', async (t) => {
  const lines = Array.from({ length: 10 }, (_, i) => `u:p@10.88.0.${i + 1}:3129`).join('\n');
  const manager = new MegaSmartProxyManager({
    customProxies: lines,
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await manager.close();
  });

  for (let i = 1; i <= 10; i += 1) {
    manager.markSuccess(`http://u@10.88.0.${i}:3129`, { bytes: 10000000, elapsedMs: 1000 });
  }

  assert.equal(manager.getTotalActiveDownloadSlots(), 0);
  assert.equal(manager.getMaxInFlightForProxy('http://u@10.88.0.1:3129', { totalActiveSlots: 4 }), 1);

  for (let d = 1; d <= 6; d += 1) {
    manager.registerActiveDownloadSlots(`dl-${d}`, 4);
  }
  assert.equal(manager.getTotalActiveDownloadSlots(), 24);
  assert.equal(manager.getStats().registeredDownloadSlots, 24);
  assert.equal(manager.getMaxInFlightForProxy('http://u@10.88.0.1:3129', { totalActiveSlots: 4 }), 3);

  const acquired = [];
  for (let i = 0; i < 20; i += 1) {
    const p = manager.acquireProxy({ totalActiveSlots: 4, allowExplore: false });
    assert.ok(p, `expected acquireProxy #${i + 1} to succeed with global slots=24 across 10 fast proxies`);
    acquired.push(p.key);
  }
  assert.equal(manager.getStats().activeInFlight, 20);
  for (const k of acquired) {
    manager.releaseProxy(k);
  }

  for (let d = 1; d <= 6; d += 1) {
    manager.unregisterActiveDownloadSlots(`dl-${d}`);
  }
  assert.equal(manager.getTotalActiveDownloadSlots(), 0);
  assert.equal(manager.getMaxInFlightForProxy('http://u@10.88.0.1:3129', { totalActiveSlots: 4 }), 1);

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-6dl-slots-'));
  const proxies = [];
  const fixtures = Array.from({ length: 6 }, (_, i) => createEncryptedFixture(1024 * 1024, 300 + i));
  let peakInFlightRequests = 0;
  let currentInFlightRequests = 0;
  let peakRegisteredSlots = 0;

  let sharedMgr = null;
  t.after(async () => {
    if (sharedMgr) await sharedMgr.close().catch(() => {});
    for (const p of proxies) {
      await closeServer(p.server);
    }
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 4; i += 1) {
    const server = http.createServer((req, res) => {
      const m = /\/dl\/file(\d+)\/(\d+)-(\d+)$/.exec(req.url || '');
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      const fIdx = Number(m[1]);
      const start = Number(m[2]);
      const end = Number(m[3]);
      currentInFlightRequests += 1;
      if (currentInFlightRequests > peakInFlightRequests) {
        peakInFlightRequests = currentInFlightRequests;
      }
      if (sharedMgr && sharedMgr.getTotalActiveDownloadSlots() > peakRegisteredSlots) {
        peakRegisteredSlots = sharedMgr.getTotalActiveDownloadSlots();
      }
      const slice = fixtures[fIdx].encrypted.subarray(start, end + 1);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Length': String(slice.length) });
        res.end(slice, () => {
          currentInFlightRequests = Math.max(0, currentInFlightRequests - 1);
        });
      }, 30);
    });
    const port = await listenServer(server);
    proxies.push({ server, port });
  }

  sharedMgr = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => `http://127.0.0.1:${p.port}`).join('\n'),
    usePublicProxyFallback: false,
  });
  for (const p of proxies) {
    sharedMgr.markSuccess(`http://127.0.0.1:${p.port}`, { bytes: 12000000, elapsedMs: 1000 });
  }

  const downloads = fixtures.map((fx, idx) => downloadMegaFileToPath(fx.meta, path.join(tempDir, `f${idx}.bin`), {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 256 * 1024,
    proxyManager: sharedMgr,
    requestDownloadUrlImpl: async () => ({
      downloadUrl: `http://gfs208n100.userstorage.mega.co.nz/dl/file${idx}`,
      size: fx.plain.length,
    }),
  }));

  await Promise.all(downloads);
  assert.ok(peakRegisteredSlots >= 12, `expected global registered slots to sum across parallel downloads (>=12), got ${peakRegisteredSlots}`);
  assert.ok(peakInFlightRequests > 4, `expected >4 concurrent proxy streams across 4 fast proxies, got ${peakInFlightRequests}`);
  assert.equal(sharedMgr.getTotalActiveDownloadSlots(), 0);

  for (let i = 0; i < fixtures.length; i += 1) {
    assert.deepEqual(await fsp.readFile(path.join(tempDir, `f${i}.bin`)), fixtures[i].plain);
  }

  const abortCtl = new AbortController();
  const abortPromise = downloadMegaFileToPath(fixtures[0].meta, path.join(tempDir, 'aborted.bin'), {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 256 * 1024,
    proxyManager: sharedMgr,
    signal: abortCtl.signal,
    requestDownloadUrlImpl: async () => {
      setTimeout(() => abortCtl.abort(Object.assign(new Error('Cancelled'), { name: 'AbortError' })), 10);
      return {
        downloadUrl: 'http://gfs208n100.userstorage.mega.co.nz/dl/file0',
        size: fixtures[0].plain.length,
      };
    },
  });
  await assert.rejects(abortPromise);
  assert.equal(sharedMgr.getTotalActiveDownloadSlots(), 0);
});

test('async gUrl expansion finishing after download return spawns zero zombie proxy workers', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-no-zombie-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const destPath = path.join(tempDir, 'no-zombie.bin');
  const fixture = createEncryptedFixture(512 * 1024, 401);
  let requestSeq = 0;
  let completedDownload = false;
  let getStatsAfterComplete = 0;
  let acquireAfterComplete = 0;
  const releaseLateTokens = createDeferred();

  const proxy = {
    key: 'http://198.51.240.1:3129',
    host: '198.51.240.1',
    port: 3129,
    protocol: 'http',
    tier: 'private',
  };

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy() {
      if (completedDownload) {
        acquireAfterComplete += 1;
      }
      return proxy;
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      if (completedDownload) {
        getStatsAfterComplete += 1;
      }
      return { total: 24, privateTotal: 24, verifiedHealthy: 24, blocked: 0, banned509: 0, topLaneCount: 24 };
    },
  };

  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 24,
    proxyChunkSizeBytes: 512 * 1024,
    proxyManager,
    requestDownloadUrlImpl: async () => {
      requestSeq += 1;
      const seq = requestSeq;
      if (seq > 2) {
        await releaseLateTokens.promise;
      }
      return {
        downloadUrl: `http://cdn-no-zombie.test/dl/tok-${seq}`,
        size: fixture.plain.length,
      };
    },
  });

  completedDownload = true;
  releaseLateTokens.resolve();
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(result.fileSize, fixture.plain.length);
  assert.equal(getStatsAfterComplete, 0);
  assert.equal(acquireAfterComplete, 0);
  assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
});

test('MegaStageCoordinator retry-cache hit cleaned during fsp.stat preserves cleaned state without entering waiting-download or failed', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-m6-rc-clean-'));
  t.after(async () => {
    await MegaStageCoordinator.clearRetryCache(tempRoot);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const kTarget = 'mega://file/RCCLEAN1';
  const mTarget = { nodeId: 'RCCLEAN1', fileName: 'rc-clean.bin', fileSize: 256 };

  const batch1 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'rc-clean-b1',
    maxConcurrentFiles: 2,
    maxDiskBytes: 4096,
    retainFailedTtlMs: 60_000,
  });
  batch1.registerFilePlan(kTarget, mTarget, ['vidmoly.me'], { autoPrefetch: false });
  await batch1.acquireStagedFile(kTarget, async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(256, 0x4b));
    return { filePath: destPath, fileSize: 256, fileName: mTarget.fileName };
  }, { hoster: 'vidmoly.me', leaseId: 'b1-l1' });
  await batch1.releaseHoster(kTarget, 'vidmoly.me', { leaseId: 'b1-l1', preserveOnError: true });
  await batch1.cleanupBatch({ preserveRetained: true });

  const emittedStates = [];
  const batch2 = new MegaStageCoordinator({
    tempRoot,
    batchId: 'rc-clean-b2',
    maxConcurrentFiles: 1,
    maxDiskBytes: 4096,
    retainFailedTtlMs: 60_000,
    onEntryUpdate: (key, snap) => {
      if (key === kTarget) {
        emittedStates.push(snap.state);
      }
    },
  });

  batch2.registerFilePlan('mega://file/HOLDER1', { nodeId: 'HOLDER1', fileName: 'holder.bin', fileSize: 128 }, ['voe.sx'], { autoPrefetch: false });
  await batch2.acquireStagedFile('mega://file/HOLDER1', async (destPath) => {
    await fsp.writeFile(destPath, Buffer.alloc(128, 0x11));
    return { filePath: destPath, fileSize: 128, fileName: 'holder.bin' };
  }, { hoster: 'voe.sx', leaseId: 'h-1' });

  batch2.registerFilePlan(kTarget, mTarget, ['vidmoly.me'], { allowRetry: true, autoPrefetch: false });
  const targetEntry = batch2._plans.get(kTarget);
  assert.equal(targetEntry.state, 'planned');

  await batch2.releaseHoster('mega://file/HOLDER1', 'voe.sx', { leaseId: 'h-1', preserveOnError: false });

  const origStat = fsp.stat;
  let injectedCleanup = false;
  fsp.stat = async function wrappedStat(targetPath, ...rest) {
    const res = await origStat.call(this, targetPath, ...rest);
    if (!injectedCleanup && String(targetPath).includes(`${path.sep}rc${path.sep}`)) {
      injectedCleanup = true;
      await batch2._finalizeCleanup(targetEntry, { force: true });
    }
    return res;
  };
  t.after(() => {
    fsp.stat = origStat;
  });

  let downloadFnCalls = 0;
  await assert.rejects(
    batch2.acquireStagedFile(kTarget, async () => {
      downloadFnCalls += 1;
      throw new Error('Should not download cleaned retry-cache entry');
    }, { hoster: 'vidmoly.me', meta: mTarget }),
    (err) => err && err.name === 'AbortError'
  );

  assert.equal(injectedCleanup, true);
  assert.equal(downloadFnCalls, 0);
  assert.equal(targetEntry.state, 'cleaned');
  assert.equal(emittedStates.includes('waiting-download'), false);
  assert.equal(emittedStates.includes('failed'), false);
  assert.equal(batch2.getStats().activeFiles, 0);
  assert.equal(batch2.getStats().activeDownloads, 0);

  await batch2.cleanupBatch();
});
