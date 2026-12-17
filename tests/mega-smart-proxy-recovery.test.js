'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const {
  createGlobalConnectPacer,
  MegaSmartProxyManager,
  openProxyChunkStream,
  parseProxyLine,
} = require('../lib/mega-smart-proxy');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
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

test('connect pacer ignores isolated bad proxies and low error ratios across healthy traffic', () => {
  const pacer = createGlobalConnectPacer();
  const t0 = 1000000;
  const initial = pacer.getState(t0);
  assert.equal(initial.congested, false);
  assert.ok(initial.baseRatePerSec >= 160);
  assert.ok(initial.maxRatePerSec >= 400);

  for (let i = 0; i < 12; i += 1) {
    pacer.recordCongestion(t0 + i * 50, 'http://10.0.0.1:3129');
  }
  assert.equal(pacer.isCongested(t0 + 600), false);
  assert.equal(pacer.getState(t0 + 600).currentRatePerSec, initial.baseRatePerSec);
  assert.equal(pacer.getState(t0 + 600).softCeilingPerSec, initial.maxRatePerSec);

  const tMid = t0 + 3000;
  for (let i = 0; i < 3; i += 1) {
    pacer.recordCongestion(tMid + i * 20, `http://10.0.0.${i + 2}:3129`);
  }
  assert.equal(pacer.isCongested(tMid + 100), false);

  const t1 = tMid + 3000;
  for (let i = 0; i < 60; i += 1) {
    pacer.recordSuccess(t1 + i * 10);
  }
  for (let i = 0; i < 6; i += 1) {
    pacer.recordCongestion(t1 + 650 + i * 10, `http://10.0.1.${i + 1}:3129`);
  }
  const afterLowRatio = pacer.getState(t1 + 750);
  assert.equal(afterLowRatio.congested, false);
  assert.equal(afterLowRatio.currentRatePerSec, initial.baseRatePerSec);
  assert.equal(afterLowRatio.softCeilingPerSec, initial.maxRatePerSec);
});

test('connect pacer backs off proportionally on systemic congestion and smoothly recovers rate and softCeilingPerSec without idle', () => {
  const pacer = createGlobalConnectPacer();
  const t0 = 2000000;
  const initial = pacer.getState(t0);

  for (let i = 0; i < 4; i += 1) {
    pacer.recordCongestion(t0 + i * 20, `http://10.10.0.${i + 1}:3129`);
  }
  const tripped = pacer.getState(t0 + 100);
  assert.equal(tripped.congested, true);
  assert.ok(tripped.currentRatePerSec < initial.baseRatePerSec);
  assert.ok(tripped.currentRatePerSec >= 80);
  assert.ok(tripped.softCeilingPerSec < initial.maxRatePerSec);
  assert.ok(tripped.holdUntilMs - (t0 + 60) <= 3000);

  pacer.recordSuccess(t0 + 1000);
  assert.equal(pacer.getState(t0 + 1000).currentRatePerSec, tripped.currentRatePerSec);

  let now = tripped.holdUntilMs + 100;
  for (let step = 0; step < 30; step += 1) {
    now += 600;
    pacer.recordSuccess(now);
  }
  const recovered = pacer.getState(now);
  assert.equal(recovered.congested, false);
  assert.equal(recovered.currentRatePerSec, initial.baseRatePerSec);

  for (let step = 0; step < 20; step += 1) {
    now += 3100;
    pacer.recordSuccess(now);
  }
  const ceilingRecovered = pacer.getState(now);
  assert.equal(ceilingRecovered.softCeilingPerSec, initial.maxRatePerSec);
});

test('connect pacer prioritizes live acquire waiters ahead of background probe waiters', async () => {
  const pacer = createGlobalConnectPacer(1, 50);
  const initialBurst = pacer.getState().currentBurst;
  for (let i = 0; i < initialBurst; i += 1) {
    await pacer.acquire();
  }

  const order = [];
  const probe1 = pacer.acquire(null, { priority: false }).then(() => order.push('probe1'));
  const probe2 = pacer.acquire(null, { priority: false }).then(() => order.push('probe2'));
  const live1 = pacer.acquire(null, { priority: true }).then(() => order.push('live1'));
  const live2 = pacer.acquire(null, { priority: true }).then(() => order.push('live2'));

  await Promise.all([probe1, probe2, live1, live2]);
  assert.deepEqual(order.slice(0, 2), ['live1', 'live2']);
  assert.deepEqual(order.slice(2), ['probe1', 'probe2']);
});

test('prewarm dead-proxy probes do not trip global connect pacer and cap concurrency during active downloads', async (t) => {
  const blackholeSockets = new Set();
  const blackholeServer = net.createServer((sock) => {
    blackholeSockets.add(sock);
    sock.once('close', () => blackholeSockets.delete(sock));
  });
  const deadPort = await listenServer(blackholeServer);

  let liveConcurrentProbes = 0;
  let peakProbes = 0;
  const goodSockets = new Set();
  const goodServer = http.createServer((_req, res) => {
    liveConcurrentProbes += 1;
    if (liveConcurrentProbes > peakProbes) {
      peakProbes = liveConcurrentProbes;
    }
    const payload = Buffer.alloc(65536, 0x41);
    setTimeout(() => {
      liveConcurrentProbes = Math.max(0, liveConcurrentProbes - 1);
      if (res.destroyed) {
        return;
      }
      res.writeHead(206, { 'Content-Length': String(payload.length), Connection: 'keep-alive' });
      res.end(payload);
    }, 35);
  });
  goodServer.on('connection', (s) => {
    goodSockets.add(s);
    s.once('close', () => goodSockets.delete(s));
  });
  const goodPort = await listenServer(goodServer);

  const deadLines = Array.from({ length: 6 }, (_, i) => `u${i}:p@127.0.0.1:${deadPort}`);
  const goodLines = Array.from({ length: 16 }, (_, i) => `g${i}:p@127.0.0.1:${goodPort}`);
  const manager = new MegaSmartProxyManager({
    customProxies: deadLines.concat(goodLines).join('\n'),
    usePublicProxyFallback: false,
    connectTimeoutMs: 120,
    idleTimeoutMs: 500,
    totalTimeoutMs: 2000,
  });

  t.after(async () => {
    await manager.close();
    await closeServer(blackholeServer, blackholeSockets);
    await closeServer(goodServer, goodSockets);
  });

  const held = manager.acquireProxy();
  assert.ok(held);

  const res = await manager.prewarm(
    ['http://mega.test/dl/a', 'http://mega.test/dl/b', 'http://mega.test/dl/c', 'http://mega.test/dl/d'],
    null,
    {
      targetHealthy: 12,
      probeConcurrency: 24,
      probeTimeoutMs: 120,
      maxPerUrl: 6,
    }
  );
  manager.releaseProxy(held.key);

  assert.ok(res.promoted >= 1);
  assert.ok(peakProbes <= 8, `expected prewarm concurrency <= 8 while live slot active, got ${peakProbes}`);
  assert.equal(manager.getPacerState().congested, false);
});

test('warm-socket affinity favors fast warm proxies, avoids slow warm stickiness, and prefers low-TTFB proxies', async (t) => {
  const manager = new MegaSmartProxyManager({
    customProxies: [
      'http://10.88.0.1:3129',
      'http://10.88.0.2:3129',
      'http://10.88.0.3:3129',
      'http://10.88.0.4:3129',
    ].join('\n'),
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await manager.close();
  });

  const warmFast = 'http://10.88.0.1:3129';
  const coldSlightlyFaster = 'http://10.88.0.2:3129';
  const warmSlow = 'http://10.88.0.3:3129';
  const highTtfb = 'http://10.88.0.4:3129';

  manager.markSuccess(warmFast, { bytes: 9 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 25 });
  manager.markSuccess(coldSlightlyFaster, { bytes: 10 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 25 });
  manager.markSuccess(warmSlow, { bytes: 800 * 1024, elapsedMs: 1000, ttfbMs: 20 });
  manager.markSuccess(highTtfb, { bytes: 10 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 1800 });

  manager.agentCache.set(warmFast, { stats: { connected: 1, running: 0 }, destroy: () => Promise.resolve() });
  manager.agentCache.set(warmSlow, { stats: { connected: 1, running: 0 }, destroy: () => Promise.resolve() });

  const pick1 = manager.acquireProxy({ allowExplore: false });
  assert.equal(pick1.key, warmFast);

  const pick2 = manager.acquireProxy({ allowExplore: false });
  assert.equal(pick2.key, coldSlightlyFaster);

  const pick3 = manager.acquireProxy({ allowExplore: false });
  assert.equal(pick3.key, highTtfb);

  const pick4 = manager.acquireProxy({ allowExplore: false });
  assert.equal(pick4.key, warmSlow);

  manager.releaseProxy(pick1.key);
  manager.releaseProxy(pick2.key);
  manager.releaseProxy(pick3.key);
  manager.releaseProxy(pick4.key);
});

test('slow proxies do not block cold exploration across 1000-proxy pool and ultra-fast proxies scale under shortage', async (t) => {
  const lines = Array.from({ length: 1000 }, (_, i) => {
    const oct3 = Math.floor(i / 250);
    const oct4 = (i % 250) + 1;
    return `http://10.91.${oct3}.${oct4}:3129`;
  }).join('\n');

  const manager = new MegaSmartProxyManager({
    customProxies: lines,
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await manager.close();
  });

  manager.registerActiveDownloadSlots('dl-scale', 64);

  const slowKeys = new Set();
  for (let i = 0; i < 300; i += 1) {
    const oct3 = Math.floor(i / 250);
    const oct4 = (i % 250) + 1;
    const key = `http://10.91.${oct3}.${oct4}:3129`;
    slowKeys.add(key);
    manager.markSuccess(key, { bytes: 400 * 1024, elapsedMs: 1000, ttfbMs: 80 });
  }

  let coldPicks = 0;
  for (let i = 0; i < 20; i += 1) {
    const picked = manager.acquireProxy({ totalActiveSlots: 64, allowExplore: true });
    assert.ok(picked);
    if (!slowKeys.has(picked.key)) {
      coldPicks += 1;
    }
    manager.releaseProxy(picked.key);
  }
  assert.ok(coldPicks >= 15, `expected untested cold proxies to replace slow pool picks, got ${coldPicks}/20`);

  const smallMgr = new MegaSmartProxyManager({
    customProxies: 'http://10.92.0.1:3129\nhttp://10.92.0.2:3129',
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await smallMgr.close();
  });
  const ultraKey = 'http://10.92.0.1:3129';
  smallMgr.markSuccess(ultraKey, { bytes: 16 * 1024 * 1024, elapsedMs: 1000, ttfbMs: 15 });
  assert.equal(smallMgr.getMaxInFlightForProxy(ultraKey, { totalActiveSlots: 12, availableHealthy: 2 }), 6);
});

test('fast EWMA collapse demotion, flapping quarantine, escalating trickle cooldown, and 429 keep-alive preservation', async (t) => {
  const manager = new MegaSmartProxyManager({
    customProxies: [
      'http://10.93.0.1:3129',
      'http://10.93.0.2:3129',
      'http://10.93.0.3:3129',
      'http://10.93.0.4:3129',
    ].join('\n'),
    usePublicProxyFallback: false,
  });
  t.after(async () => {
    await manager.close();
  });

  const collapseKey = 'http://10.93.0.1:3129';
  manager.markSuccess(collapseKey, { bytes: 16 * 1024 * 1024, elapsedMs: 1000 });
  assert.equal(manager.getProxySpeedTier(collapseKey), 0);
  manager.markSuccess(collapseKey, { bytes: 512 * 1024, elapsedMs: 1000 });
  assert.ok(manager.proxyEmaBps.get(collapseKey) < 7 * 1024 * 1024);
  assert.equal(manager.getProxySpeedTier(collapseKey), 1);

  const flapKey = 'http://10.93.0.2:3129';
  manager.markSuccess(flapKey, { bytes: 4 * 1024 * 1024, elapsedMs: 1000 });
  manager.softExclude(flapKey, 50);
  assert.equal(manager.blockedUntil.has(flapKey), false);
  manager.markSuccess(flapKey, { bytes: 512 * 1024, elapsedMs: 1000 });
  manager.softExclude(flapKey, 50);
  assert.equal(manager.blockedUntil.has(flapKey), false);
  manager.markSuccess(flapKey, { bytes: 512 * 1024, elapsedMs: 1000 });
  manager.softExclude(flapKey, 50);
  assert.equal(manager.blockedUntil.has(flapKey), true);
  assert.equal(manager.blockedUntil.get(flapKey).banCause, 'flapping_failures');

  const trickleKey = 'http://10.93.0.3:3129';
  manager.markSuccess(trickleKey, { bytes: 8 * 1024 * 1024, elapsedMs: 1000 });
  const tBefore1 = Date.now();
  manager.softExclude(trickleKey, 2000, { reason: 'trickle' });
  const cd1 = manager.softExcludedUntil.get(trickleKey) - tBefore1;
  assert.ok(cd1 >= 1800 && cd1 <= 2600);
  assert.equal(manager.blockedUntil.has(trickleKey), false);
  assert.equal(manager.healthyPool.has(trickleKey), true);

  const tBefore2 = Date.now();
  manager.softExclude(trickleKey, 2000, { reason: 'trickle' });
  const cd2 = manager.softExcludedUntil.get(trickleKey) - tBefore2;
  assert.ok(cd2 >= 3600, `expected escalated 2nd trickle cooldown >= 3600ms, got ${cd2}ms`);
  assert.equal(manager.blockedUntil.has(trickleKey), false);

  manager.markSuccess(trickleKey, { bytes: 8 * 1024 * 1024, elapsedMs: 1000 });
  const tBeforeReset = Date.now();
  manager.softExclude(trickleKey, 2000, { reason: 'trickle' });
  const cdReset = manager.softExcludedUntil.get(trickleKey) - tBeforeReset;
  assert.ok(cdReset <= 2600, `expected reset trickle cooldown <= 2600ms after fast success, got ${cdReset}ms`);

  const keep429Key = 'http://10.93.0.4:3129';
  let singleDestroyed = 0;
  manager.agentCache.set(keep429Key, {
    _mhuConnections: 1,
    destroy: () => {
      singleDestroyed += 1;
      return Promise.resolve();
    },
  });
  manager.record429(keep429Key, 100);
  assert.equal(singleDestroyed, 0);
  assert.equal(manager.agentCache.has(keep429Key), true);

  let multiDestroyed = 0;
  manager.agentCache.set(keep429Key, {
    _mhuConnections: 4,
    destroy: () => {
      multiDestroyed += 1;
      return Promise.resolve();
    },
  });
  manager.record429(keep429Key, 100);
  assert.equal(multiDestroyed, 1);
  assert.equal(manager.agentCache.has(keep429Key), false);
});

test('lenient proxy stream reports success to connect pacer so recovery never stalls', async (t) => {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    sock.on('data', () => {
      const body = Buffer.from('ok-lenient');
      sock.end(
        'HTTP/1.1 200 OK\r\n' +
        `Content-Length: ${body.length}\r\n` +
        'X-Bare-LF: yes\n' +
        'Connection: close\r\n' +
        '\r\n' +
        body.toString('latin1')
      );
    });
  });
  const port = await listenServer(server);
  t.after(async () => {
    await closeServer(server, sockets);
  });

  let successes = 0;
  const pacer = {
    async acquire() {},
    recordSuccess() {
      successes += 1;
    },
    recordCongestion() {},
  };

  const entry = parseProxyLine(`http://127.0.0.1:${port}`);
  const stream = await openProxyChunkStream('http://mega.test/dl/lenient-pacer', entry, {
    insecureHTTPParser: true,
    connectPacer: pacer,
  });
  const chunks = [];
  for await (const c of stream.body) {
    chunks.push(c);
  }
  stream.release(true);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'ok-lenient');
  assert.equal(successes, 1);
});
