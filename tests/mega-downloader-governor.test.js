'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  createProxyFlowGovernor,
  computeAdaptiveProxyChunkSize,
  consumeEncryptedStream,
  downloadMegaFileToPath,
  ivForOffset,
  closeDirectAgent,
  teardownCryptoWorkerPool,
  teardownSparseWorker,
} = require('../lib/mega-downloader');
const { MegaRangeReader, isDecodedRange } = require('../lib/mega-range-reader');
const { MegaSmartProxyManager } = require('../lib/mega-smart-proxy');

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

function createEncryptedFixture(totalBytes, seed = 1) {
  const fileKey16 = Buffer.alloc(16);
  const nonce8 = Buffer.alloc(8);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = (seed * 37 + i * 11 + 3) & 0xff;
  }
  for (let i = 0; i < 8; i += 1) {
    nonce8[i] = (seed * 23 + i * 13 + 7) & 0xff;
  }
  const plain = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) {
    plain[i] = (seed * 17 + i * 31 + (i >> 9)) & 0xff;
  }
  const cipher = crypto.createCipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, 0));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const meta = {
    nodeId: `GOV${String(seed).padStart(4, '0')}`,
    fileName: `gov_fixture_${seed}.bin`,
    fileSize: totalBytes,
    sourceKind: 'file',
    fileKey16,
    nonce8,
  };
  return { meta, plain, encrypted, fileKey16, nonce8 };
}

test('createProxyFlowGovernor avoids false collapse on isolated proxy noise during large-chunk progress and decays ceiling quickly', async () => {
  const gov = createProxyFlowGovernor({
    initialLimit: 96,
    minLimit: 16,
    maxLimit: 320,
    evalWindowMs: 1000,
    holdMs: 4000,
    ceilingDecayMs: 8000,
  });

  gov.registerDownload('dl-a', 64);
  gov.registerDownload('dl-b', 64);
  gov.registerDownload('dl-c', 64);

  const held = [];
  for (let i = 0; i < 96; i += 1) {
    held.push(await gov.acquire(`dl-${['a', 'b', 'c'][i % 3]}`));
  }

  let now = 100000;
  gov.recordProgressBytes(300 * 1024 * 1024, now);
  for (let i = 0; i < 10; i += 1) {
    gov.recordCompletion(16 * 1024 * 1024, now + 50 * i);
  }
  gov.recordCongestion('http://10.1.0.1:3129', 'ECONNRESET', now + 600);
  gov.recordCongestion('http://10.1.0.2:3129', 'ECONNRESET', now + 650);
  gov.recordCongestion('http://10.1.0.3:3129', 'ETIMEDOUT', now + 700);
  gov.recordProgressBytes(250 * 1024 * 1024, now + 900);
  gov.recordCompletion(16 * 1024 * 1024, now + 1100);

  assert.ok(gov.getState().currentLimit >= 96, `isolated 3/96 resets should not collapse limit, got ${gov.getState().currentLimit}`);

  now += 2000;
  for (let i = 0; i < 12; i += 1) {
    gov.recordCongestion(`http://10.2.0.${i + 1}:3129`, 'ECONNRESET', now + i * 10);
  }
  const afterBurst = gov.getState();
  assert.ok(afterBurst.currentLimit < 96, `broad burst should back off limit, got ${afterBurst.currentLimit}`);
  const trappedCeiling = afterBurst.congestionCeiling;

  now += 9000;
  gov.recordProgressBytes(200 * 1024 * 1024, now);
  for (let i = 0; i < 8; i += 1) {
    gov.recordCompletion(16 * 1024 * 1024, now + 100 * i);
  }
  gov.recordCompletion(16 * 1024 * 1024, now + 1200);
  assert.ok(
    gov.getState().congestionCeiling > trappedCeiling,
    `expected congestionCeiling to decay above ${trappedCeiling}, got ${gov.getState().congestionCeiling}`
  );

  for (const rel of held) rel();
  gov.unregisterDownload('dl-a');
  gov.unregisterDownload('dl-b');
  gov.unregisterDownload('dl-c');
});

test('createProxyFlowGovernor decays bestBps and ignores active-download count drops on tail drain', async () => {
  const gov = createProxyFlowGovernor({
    initialLimit: 64,
    minLimit: 16,
    maxLimit: 256,
    evalWindowMs: 1000,
    holdMs: 4000,
  });

  gov.registerDownload('dl-1', 64);
  gov.registerDownload('dl-2', 64);
  gov.registerDownload('dl-3', 64);
  gov.registerDownload('dl-4', 64);

  const held = [];
  for (let i = 0; i < 64; i += 1) {
    held.push(await gov.acquire(`dl-${(i % 4) + 1}`));
  }

  let now = 200000;
  for (let i = 0; i < 12; i += 1) {
    gov.recordCompletion(32 * 1024 * 1024, now + i * 50);
  }
  gov.recordCompletion(32 * 1024 * 1024, now + 700);
  const ramped = gov.getState().currentLimit;
  assert.ok(ramped > 64);

  for (let i = 0; i < ramped - 64; i += 1) {
    held.push(await gov.acquire(`dl-${(i % 4) + 1}`));
  }

  gov.unregisterDownload('dl-4', now + 800);
  gov.unregisterDownload('dl-3', now + 850);

  now += 1000;
  for (let i = 0; i < 6; i += 1) {
    gov.recordCompletion(16 * 1024 * 1024, now + i * 150);
  }
  gov.recordCompletion(16 * 1024 * 1024, now + 1100);

  assert.ok(
    gov.getState().currentLimit >= ramped,
    `dropping from 4 to 2 active files should not trigger belowBestCliff rollback (${gov.getState().currentLimit} vs ${ramped})`
  );

  for (const rel of held) rel();
  gov.unregisterDownload('dl-1');
  gov.unregisterDownload('dl-2');
});

test('createProxyFlowGovernor updateDesiredSlots redistributes freed tail slots immediately', () => {
  const gov = createProxyFlowGovernor({
    initialLimit: 64,
    minLimit: 16,
    maxLimit: 192,
  });

  const updates = new Map();
  gov.registerDownload('dl-1', 64, (slots) => updates.set('dl-1', slots));
  gov.registerDownload('dl-2', 64, (slots) => updates.set('dl-2', slots));

  assert.equal(gov.getEffectiveSlotsForDownload('dl-1'), 32);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-2'), 32);

  gov.updateDesiredSlots('dl-1', 4);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-1'), 4);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-2'), 60);
  assert.equal(updates.get('dl-2'), 60);

  gov.updateDesiredSlots('dl-1', 64);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-1'), 32);
  assert.equal(gov.getEffectiveSlotsForDownload('dl-2'), 32);

  gov.unregisterDownload('dl-1');
  gov.unregisterDownload('dl-2');
});

test('downloadMegaFileToPath writes bit-exact output with vectored decoded write coalescing across streaming proxy chunks', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-gov-writev-'));
  const fixture = createEncryptedFixture(14 * 1024 * 1024 + 137, 91);
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const m = /\/dl\/vec\/(\d+)-(\d+)$/.exec(req.url || '');
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const start = Number(m[1]);
    const end = Number(m[2]);
    const slice = fixture.encrypted.subarray(start, end + 1);
    res.writeHead(200, { 'Content-Length': String(slice.length), Connection: 'keep-alive' });
    res.end(slice);
  });
  server.keepAliveTimeout = 60000;
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  const port = await listenServer(server);

  const proxyManager = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  t.after(async () => {
    await proxyManager.close().catch(() => {});
    await closeDirectAgent().catch(() => {});
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
    await Promise.resolve(teardownCryptoWorkerPool()).catch(() => {});
    await Promise.resolve(teardownSparseWorker()).catch(() => {});
  });

  const dest = path.join(tempDir, 'vectored.bin');
  const result = await downloadMegaFileToPath(fixture.meta, dest, {
    downloadMode: 'proxy-swarm',
    proxyManager,
    proxyMaxParallelSlots: 4,
    proxyChunkSizeBytes: 4 * 1024 * 1024,
    prefetchedGUrls: [`http://127.0.0.1:${port}/dl/vec`],
    requestDownloadUrlImpl: async () => ({
      downloadUrl: `http://127.0.0.1:${port}/dl/vec`,
      size: fixture.plain.length,
    }),
  });

  assert.equal(result.verifiedOnDisk, true);
  assert.equal(result.fileSize, fixture.plain.length);
  const actual = await fsp.readFile(dest);
  assert.ok(actual.equals(fixture.plain));
});

test('consumeEncryptedStream flushes pendingDecodedBufs before backpressure pause on small decoded packets without deadlocking', { timeout: 5000 }, async (t) => {
  const packetSize = 64 * 1024;
  const totalBytes = 12 * packetSize;
  const fixture = createEncryptedFixture(totalBytes, 93);
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': String(fixture.encrypted.length) });
    res.end(fixture.encrypted);
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  const port = await listenServer(server);
  const reader = new MegaRangeReader(packetSize);

  t.after(async () => {
    await reader.close().catch(() => {});
    await closeServer(server, sockets);
  });

  const controller = new AbortController();
  const res = await reader.read(`http://127.0.0.1:${port}/small`, {
    signal: controller.signal,
    key: fixture.fileKey16,
    iv: ivForOffset(fixture.nonce8, 0),
    skip: 0,
  });
  assert.ok(res && isDecodedRange(res.body));

  const output = Buffer.alloc(totalBytes);
  let writeBatchCalls = 0;
  const outcome = await consumeEncryptedStream({
    bodyStream: res.body,
    chunk: { start: 0, end: totalBytes - 1, size: totalBytes },
    fileKey16: fixture.fileKey16,
    nonce8: fixture.nonce8,
    writeSlice: async (buf, off, len, pos) => {
      await new Promise((r) => setTimeout(r, 5));
      buf.copy(output, pos, off, off + len);
    },
    writeSlices: async (bufs, _len, pos) => {
      writeBatchCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      let cursor = pos;
      for (const b of bufs) {
        b.copy(output, cursor, 0, b.length);
        cursor += b.length;
      }
    },
    shouldAbortForProxy: () => false,
    shouldStopRun: () => false,
    externalSignal: controller.signal,
  });

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.writtenInSeg, totalBytes);
  assert.ok(writeBatchCalls >= 1);
  assert.ok(output.equals(fixture.plain));
});

test('computeAdaptiveProxyChunkSize cuts 1 GiB Connection:close chunk count via 64 MiB bulk chunks and smooth tail', () => {
  const totalBytes = 1024 * 1024 * 1024;
  let remaining = totalBytes;
  const sizes = [];
  while (remaining > 0) {
    const next = computeAdaptiveProxyChunkSize({
      totalBytes,
      unassignedBytes: remaining,
      effectiveSlots: 32,
      activeSlots: 10,
      bps: 14 * 1024 * 1024,
      isPrivate: true,
      isStreaming: true,
    });
    const take = Math.min(remaining, next);
    sizes.push(take);
    remaining -= take;
  }
  assert.equal(sizes[0], 64 * 1024 * 1024);
  assert.ok(sizes.length <= 45, `expected <= 45 chunks for 1 GiB file, got ${sizes.length}`);
  assert.ok(totalBytes / sizes.length >= 22 * 1024 * 1024);
  assert.ok(sizes[sizes.length - 1] <= 4 * 1024 * 1024);

  const coldChunk = computeAdaptiveProxyChunkSize({
    totalBytes: 128 * 1024 * 1024,
    unassignedBytes: 128 * 1024 * 1024,
    effectiveSlots: 16,
    activeSlots: 8,
    bps: 0,
    isPrivate: true,
    isStreaming: true,
  });
  assert.equal(coldChunk, 16 * 1024 * 1024);

  const tier1Chunk = computeAdaptiveProxyChunkSize({
    totalBytes: 512 * 1024 * 1024,
    unassignedBytes: 512 * 1024 * 1024,
    effectiveSlots: 32,
    activeSlots: 10,
    bps: 5 * 1024 * 1024,
    isPrivate: true,
    isStreaming: true,
  });
  assert.equal(tier1Chunk, 32 * 1024 * 1024);

  const tier0Chunk = computeAdaptiveProxyChunkSize({
    totalBytes: 512 * 1024 * 1024,
    unassignedBytes: 512 * 1024 * 1024,
    effectiveSlots: 32,
    activeSlots: 10,
    bps: 10 * 1024 * 1024,
    isPrivate: true,
    isStreaming: true,
  });
  assert.equal(tier0Chunk, 64 * 1024 * 1024);

  const soloSlotChunk = computeAdaptiveProxyChunkSize({
    totalBytes,
    unassignedBytes: 256 * 1024 * 1024,
    effectiveSlots: 32,
    activeSlots: 30,
    bps: 14 * 1024 * 1024,
    isPrivate: true,
    isStreaming: true,
  });
  assert.equal(soloSlotChunk, 16 * 1024 * 1024);
});
