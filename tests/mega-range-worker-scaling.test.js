'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { MegaRangeReader, isDecodedRange, agentOptions, resolveMaxReaders } = require('../lib/mega-range-reader');
const { openProxyChunkStream, parseProxyLine } = require('../lib/mega-smart-proxy');
const { ivForOffset } = require('../lib/mega-downloader');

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
  return new Promise(resolve => {
    if (sockets) {
      for (const socket of sockets) {
        try {
          socket.destroy();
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

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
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
  return { plain, encrypted, fileKey16, nonce8 };
}

test('resolveMaxReaders scales with options/env/clamping and agentOptions enables keep-alive and TLS reuse', () => {
  assert.equal(resolveMaxReaders(6, ''), 6);
  assert.equal(resolveMaxReaders(undefined, '5'), 5);
  assert.equal(resolveMaxReaders(99, ''), 12);
  assert.equal(resolveMaxReaders(1, ''), 1);
  assert.equal(resolveMaxReaders(undefined, '', 4), 2);
  assert.equal(resolveMaxReaders(undefined, '', 8), 4);
  assert.equal(resolveMaxReaders(undefined, '', 16), 6);
  assert.equal(resolveMaxReaders(undefined, 'invalid', 8), 4);

  assert.ok(agentOptions.connections >= 64);
  assert.ok(agentOptions.keepAliveTimeout >= 30000);
  assert.ok(agentOptions.keepAliveMaxTimeout >= 120000);
  assert.equal(agentOptions.connect.keepAlive, true);
  assert.equal(agentOptions.connect.noDelay, true);
  assert.ok(agentOptions.connect.maxCachedSessions >= 256);
  assert.ok(agentOptions.connect.highWaterMark >= 128 * 1024);
});

test('MegaRangeReader spawns lazily, scales across workers, and balances concurrent direct streams with exact AES-CTR', { timeout: 15000 }, async t => {
  const { encrypted, plain, fileKey16, nonce8 } = createEncryptedFixture(1024 * 1024 + 137, 91);
  const sockets = new Set();
  const heldResponses = [];
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (req.url.startsWith('/hold/')) {
      const gate = createDeferred();
      heldResponses.push({ res, gate });
      res.writeHead(206, { 'Content-Length': encrypted.length });
      res.write(encrypted.subarray(0, 64 * 1024));
      gate.promise.then(() => {
        if (!res.destroyed) res.end(encrypted.subarray(64 * 1024));
      });
      return;
    }
    const start = Number(req.url.slice(1)) || 0;
    res.writeHead(206, { 'Content-Length': encrypted.length - start });
    res.end(encrypted.subarray(start));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const reader = new MegaRangeReader(256 * 1024, { maxReaders: 4 });
  t.after(async () => {
    for (const item of heldResponses) item.gate.resolve();
    await reader.close();
    await closeServer(server, sockets);
  });

  const port = await listenServer(server);
  assert.equal(reader.size, 0);

  const first = await reader.read(`http://127.0.0.1:${port}/0`, {
    signal: new AbortController().signal,
    key: fileKey16,
    iv: ivForOffset(nonce8, 0),
    skip: 0
  });
  const firstChunks = [];
  for await (const chunk of first.body) firstChunks.push(chunk);
  assert.ok(plain.equals(Buffer.concat(firstChunks)));
  assert.equal(reader.size, 1);

  const second = await reader.read(`http://127.0.0.1:${port}/19`, {
    signal: new AbortController().signal,
    key: fileKey16,
    iv: ivForOffset(nonce8, 19),
    skip: 19 % 16
  });
  const secondChunks = [];
  for await (const chunk of second.body) secondChunks.push(chunk);
  assert.ok(plain.subarray(19).equals(Buffer.concat(secondChunks)));
  assert.equal(reader.size, 1);

  const concurrent = await Promise.all(
    Array.from({ length: 12 }, (_, idx) =>
      reader.read(`http://127.0.0.1:${port}/hold/${idx}`, {
        signal: new AbortController().signal,
        key: fileKey16,
        iv: ivForOffset(nonce8, 0),
        skip: 0
      })
    )
  );

  const stats = reader.getStats();
  assert.equal(stats.workers, 4);
  assert.equal(stats.pending, 12);
  const perWorkerPending = stats.slots.map(s => s.pending).sort((a, b) => a - b);
  assert.deepEqual(perWorkerPending, [3, 3, 3, 3]);

  for (const item of heldResponses) item.gate.resolve();
  await Promise.all(concurrent.map(async res => {
    assert.equal(isDecodedRange(res.body), true);
    const parts = [];
    for await (const chunk of res.body) parts.push(chunk);
    assert.ok(plain.equals(Buffer.concat(parts)));
  }));

  assert.equal(reader.getStats().pending, 0);
});

test('MegaRangeReader distributes proxy TransferPools evenly across workers and routes direct streams away from busy workers', { timeout: 15000 }, async t => {
  const { encrypted, plain, fileKey16, nonce8 } = createEncryptedFixture(512 * 1024 + 55, 77);
  const sockets = new Set();
  const heldProxy = [];
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (req.url.includes('/hold-proxy')) {
      const gate = createDeferred();
      heldProxy.push(gate);
      res.writeHead(200, { 'Content-Length': encrypted.length, Connection: 'keep-alive' });
      res.write(encrypted.subarray(0, 32 * 1024));
      gate.promise.then(() => {
        if (!res.destroyed) res.end(encrypted.subarray(32 * 1024));
      });
      return;
    }
    res.writeHead(200, { 'Content-Length': encrypted.length, Connection: 'keep-alive' });
    res.end(encrypted);
  });
  server.keepAliveTimeout = 60000;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const reader = new MegaRangeReader(256 * 1024, { maxReaders: 4 });
  t.after(async () => {
    for (const gate of heldProxy) gate.resolve();
    await reader.close();
    await closeServer(server, sockets);
  });

  const port = await listenServer(server);
  const agentCache = new Map();
  const poolIndex = new Map();
  const pools = [];

  for (let i = 0; i < 8; i += 1) {
    const entry = parseProxyLine(`http://127.0.0.1:${port}`);
    entry.key = `http://127.0.0.1:${port}#p${i}`;
    const response = await openProxyChunkStream(`http://127.0.0.1:1/file/${i}`, entry, {
      agentCache,
      poolIndex,
      reader,
      range: { key: fileKey16, iv: ivForOffset(nonce8, 0), skip: 0 },
      connectPacer: { async acquire() {}, recordSuccess() {}, recordCongestion() {} }
    });
    const parts = [];
    for await (const chunk of response.body) parts.push(chunk);
    response.release(true);
    assert.ok(plain.equals(Buffer.concat(parts)));
    pools.push(agentCache.get(entry.key));
  }

  const afterPools = reader.getStats();
  assert.equal(afterPools.workers, 4);
  assert.equal(afterPools.pools, 8);
  assert.deepEqual(afterPools.slots.map(s => s.pools).sort((a, b) => a - b), [2, 2, 2, 2]);

  const pinnedEntry = parseProxyLine(`http://127.0.0.1:${port}`);
  pinnedEntry.key = `http://127.0.0.1:${port}#p0`;
  const busyProxyRes = await openProxyChunkStream('http://127.0.0.1:1/hold-proxy', pinnedEntry, {
    agentCache,
    poolIndex,
    reader,
    range: { key: fileKey16, iv: ivForOffset(nonce8, 0), skip: 0 },
    connectPacer: { async acquire() {}, recordSuccess() {}, recordCongestion() {} }
  });
  const busySlot = pools[0].slot;
  assert.equal(busySlot.pending.size, 1);

  const directRes = await reader.read(`http://127.0.0.1:${port}/direct`, {
    signal: new AbortController().signal,
    key: fileKey16,
    iv: ivForOffset(nonce8, 0),
    skip: 0
  });
  assert.equal(busySlot.pending.size, 1);

  const directParts = [];
  for await (const chunk of directRes.body) directParts.push(chunk);
  assert.ok(plain.equals(Buffer.concat(directParts)));

  for (const gate of heldProxy) gate.resolve();
  const proxyParts = [];
  for await (const chunk of busyProxyRes.body) proxyParts.push(chunk);
  busyProxyRes.release(true);
  assert.ok(plain.equals(Buffer.concat(proxyParts)));

  await Promise.all(pools.map(p => p.close()));
  assert.equal(reader.getStats().pools, 0);
});

test('proxy 509 and body.dump() preserve HTTP/1.1 Keep-Alive sockets and keep error bodies undecrypted', { timeout: 15000 }, async t => {
  const { encrypted, plain, fileKey16, nonce8 } = createEncryptedFixture(128 * 1024, 42);
  const sockets = new Set();
  let tcpConnects = 0;
  let reqCount = 0;

  const server = http.createServer((req, res) => {
    reqCount += 1;
    res.on('error', () => {});
    if (req.url.includes('/quota')) {
      res.writeHead(509, { 'Content-Length': '12', 'x-mega-error': '509', Connection: 'keep-alive' });
      res.end('quota-exceed');
      return;
    }
    if (req.url.includes('/not-found')) {
      res.writeHead(404, { 'Content-Length': '15', Connection: 'keep-alive' });
      res.end('missing-segment');
      return;
    }
    if (req.url.includes('/forbidden')) {
      res.writeHead(403, { 'Content-Length': '19', Connection: 'keep-alive' });
      res.end('proxy access denied');
      return;
    }
    res.writeHead(200, { 'Content-Length': encrypted.length, Connection: 'keep-alive' });
    res.end(encrypted);
  });
  server.keepAliveTimeout = 60000;
  server.on('connection', socket => {
    tcpConnects += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const reader = new MegaRangeReader(256 * 1024, { maxReaders: 2 });
  t.after(async () => {
    await reader.close();
    await closeServer(server, sockets);
  });

  const port = await listenServer(server);
  const entry = parseProxyLine(`http://127.0.0.1:${port}`);
  const agentCache = new Map();
  const poolIndex = new Map();
  const baseOpts = {
    agentCache,
    poolIndex,
    reader,
    range: { key: fileKey16, iv: ivForOffset(nonce8, 0), skip: 0 },
    connectPacer: { async acquire() {}, recordSuccess() {}, recordCongestion() {} }
  };

  const quotaRes = await openProxyChunkStream('http://127.0.0.1:1/quota', entry, baseOpts);
  assert.equal(quotaRes.status, 509);
  assert.equal(typeof quotaRes.body.dump, 'function');
  await quotaRes.body.dump();
  quotaRes.release(true);

  const notFoundRes = await openProxyChunkStream('http://127.0.0.1:1/not-found', entry, baseOpts);
  assert.equal(notFoundRes.status, 404);
  await notFoundRes.body.dump();
  notFoundRes.release(true);

  const forbiddenRes = await openProxyChunkStream('http://127.0.0.1:1/forbidden', entry, baseOpts);
  assert.equal(forbiddenRes.status, 403);
  const errChunks = [];
  for await (const chunk of forbiddenRes.body) errChunks.push(chunk);
  assert.equal(Buffer.concat(errChunks).toString('utf8'), 'proxy access denied');
  forbiddenRes.release(true);

  const okRes = await openProxyChunkStream('http://127.0.0.1:1/ok', entry, baseOpts);
  assert.equal(okRes.status, 200);
  const okChunks = [];
  for await (const chunk of okRes.body) okChunks.push(chunk);
  okRes.release(true);
  assert.ok(plain.equals(Buffer.concat(okChunks)));

  assert.equal(reqCount, 4);
  assert.equal(tcpConnects, 1);
  assert.equal(sockets.size, 1);
});

test('raw unencrypted reads, batched credit resume, idle teardown, worker crash isolation, and pacer cancel cleanup', { timeout: 15000 }, async t => {
  const payload = Buffer.alloc(600 * 1024 + 33);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) & 0xff;
  const sockets = new Set();
  const held = [];

  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    if (req.url === '/hold') {
      const gate = createDeferred();
      held.push(gate);
      res.writeHead(200, { 'Content-Length': payload.length });
      res.write(payload.subarray(0, 64 * 1024));
      gate.promise.then(() => {
        if (!res.destroyed) res.end(payload.subarray(64 * 1024));
      });
      return;
    }
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const reader = new MegaRangeReader(256 * 1024, { maxReaders: 3, idleMs: 120, poolIdleMs: 400 });
  t.after(async () => {
    for (const gate of held) gate.resolve();
    await reader.close();
    await closeServer(server, sockets);
  });

  const port = await listenServer(server);

  const rawRes = await reader.read(`http://127.0.0.1:${port}/raw`, {
    signal: new AbortController().signal
  });
  assert.equal(isDecodedRange(rawRes.body), false);
  await waitForCondition(() => rawRes.body.readableLength >= 256 * 1024);
  assert.ok(rawRes.body.readableLength <= 2 * 256 * 1024);
  const rawChunks = [];
  for await (const chunk of rawRes.body) rawChunks.push(chunk);
  assert.ok(payload.equals(Buffer.concat(rawChunks)));

  await waitForCondition(() => reader.size === 0, 3000);
  assert.equal(reader.size, 0);

  const [r1, r2] = await Promise.all([
    reader.read(`http://127.0.0.1:${port}/hold`, { signal: new AbortController().signal }),
    reader.read(`http://127.0.0.1:${port}/hold`, { signal: new AbortController().signal })
  ]);
  assert.equal(reader.size, 2);
  await waitForCondition(() => Array.from(reader.slots).every(slot => slot.ready));

  const [victimSlot] = Array.from(reader.slots);
  const victimErr = new Promise(resolve => {
    r1.body.once('error', resolve);
    r2.body.once('error', resolve);
  });
  await victimSlot.worker.terminate();
  await victimErr;
  assert.equal(reader.blockedUntil, 0);

  for (const gate of held) gate.resolve();
  const survivor = r1.body.destroyed ? r2 : r1;
  const survivorChunks = [];
  for await (const chunk of survivor.body) survivorChunks.push(chunk);
  assert.ok(payload.equals(Buffer.concat(survivorChunks)));

  const fresh = await reader.read(`http://127.0.0.1:${port}/raw`, {
    signal: new AbortController().signal
  });
  assert.ok(fresh);
  const freshChunks = [];
  for await (const chunk of fresh.body) freshChunks.push(chunk);
  assert.ok(payload.equals(Buffer.concat(freshChunks)));

  const pacerGate = createDeferred();
  const blockedPool = reader.createPool(
    {
      entry: null,
      useHttpForward: true,
      origin: `http://127.0.0.1:${port}`,
      connectTimeoutMs: 5000,
      poolConnections: 1
    },
    { tickets: [] },
    signal => new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason || new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason || new Error('Aborted')), { once: true });
      pacerGate.promise.then(resolve, reject);
    }),
    () => { throw new Error('Should not fall back to local pool'); }
  );

  const pendingReq = blockedPool.request({
    path: `http://127.0.0.1:${port}/raw`,
    method: 'GET',
    headers: { host: `127.0.0.1:${port}` },
    signal: new AbortController().signal
  });
  const rejected = assert.rejects(pendingReq);
  await waitForCondition(() => Boolean(blockedPool.slot));
  await Promise.all([blockedPool.destroy(), rejected]);
  assert.equal(blockedPool.stats.running, 0);
});
