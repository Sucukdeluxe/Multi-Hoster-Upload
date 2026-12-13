'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');

const {
  clearLenientHttpHosts,
  isLenientHttpHost,
} = require('../lib/http-error-utils');

const {
  BAN_509_DURATION_MS,
  MegaSmartProxyManager,
  parseProxyLine,
  parseProxyConfig,
  fetchChunkViaProxy,
  resolvePublicIp,
  getProxySpeedTier,
  getRecommendedChunkSize,
} = require('../lib/mega-smart-proxy');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(addr.port);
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

function createMockHttpProxyServer(handler) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    handler(req, res);
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return {
    server,
    destroyAll: async () => {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await closeServer(server);
    },
  };
}

function createMockSocks5Server({ onHttpRequest, hangBeforeConnect = false }) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    if (hangBeforeConnect) {
      return;
    }
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const processBuf = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) {
          return;
        }
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) {
          return;
        }
        buf = buf.subarray(2 + nMethods);
        stage = 'request';
        sock.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 'request') {
        if (buf.length < 4) {
          return;
        }
        const atyp = buf[3];
        let reqLen = 0;
        if (atyp === 0x01) {
          reqLen = 4 + 4 + 2;
        } else if (atyp === 0x03) {
          if (buf.length < 5) {
            return;
          }
          reqLen = 4 + 1 + buf[4] + 2;
        } else if (atyp === 0x04) {
          reqLen = 4 + 16 + 2;
        }
        if (buf.length < reqLen) {
          return;
        }
        buf = buf.subarray(reqLen);
        stage = 'http';
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
      }
      if (stage === 'http') {
        const marker = buf.indexOf('\r\n\r\n');
        if (marker === -1) {
          return;
        }
        const reqText = buf.subarray(0, marker).toString('latin1');
        buf = buf.subarray(marker + 4);
        stage = 'done';
        onHttpRequest(sock, reqText);
      }
    };
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      processBuf();
    });
  });

  return {
    server,
    destroyAll: async () => {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await closeServer(server);
    },
  };
}

test('close(), blockProxy(), and softExclude() tear down hanging proxy agents in <100ms via destroy()', async () => {
  const manager = new MegaSmartProxyManager({
    rawProxyConfig: 'http://10.0.0.1:8080\nhttp://10.0.0.2:8080\nhttp://10.0.0.3:8080',
    useDefaultProxyLists: false,
  });

  let closeCalls = 0;
  let destroyCalls = 0;
  const makeHangingAgent = () => ({
    close() {
      closeCalls += 1;
      return new Promise(() => {});
    },
    destroy() {
      destroyCalls += 1;
      return Promise.resolve();
    },
  });

  for (let i = 0; i < 128; i += 1) {
    manager.agentCache.set(`http://10.1.0.${i}:8080`, makeHangingAgent());
  }
  manager.agentCache.set('http://10.0.0.1:8080', makeHangingAgent());
  manager.agentCache.set('http://10.0.0.2:8080', makeHangingAgent());

  manager.softExclude('http://10.0.0.1:8080', 10000);
  manager.blockProxy('http://10.0.0.2:8080', '509');
  assert.equal(destroyCalls, 2);
  assert.equal(closeCalls, 0);

  const startedAt = Date.now();
  await manager.close();
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 100, `Expected close() < 100ms, got ${elapsedMs}ms`);
  assert.equal(destroyCalls, 130);
  assert.equal(closeCalls, 0);
  assert.equal(manager.agentCache.size, 0);
});

test('close() tears down real hanging HTTP ProxyAgent connections in <100ms', async () => {
  const hangingSockets = new Set();
  const blackholeServer = net.createServer((sock) => {
    hangingSockets.add(sock);
    sock.once('close', () => hangingSockets.delete(sock));
  });
  const port = await listenServer(blackholeServer);

  const manager = new MegaSmartProxyManager({
    rawProxyConfig: `http://127.0.0.1:${port}`,
    useDefaultProxyLists: false,
    connectTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 10000,
  });

  const proxy = manager.acquireProxy();
  const pendingReq = manager.fetchChunkViaProxy('http://127.0.0.1:9/chunk', proxy, {
    connectTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 10000,
  }).catch((err) => err);

  await new Promise((r) => setTimeout(r, 40));

  const startedAt = Date.now();
  await manager.close();
  const elapsedMs = Date.now() - startedAt;
  await pendingReq;

  for (const sock of hangingSockets) {
    sock.destroy();
  }
  await closeServer(blackholeServer);

  assert.ok(elapsedMs < 100, `Expected real ProxyAgent close() < 100ms, got ${elapsedMs}ms`);
});

test('HTTP proxy split timeout survives 512 KB stream slower than connectTimeoutMs and fails on idle stall', async () => {
  const totalPayload = Buffer.alloc(512 * 1024, 0x61);
  const chunkSize = 32 * 1024;
  const mockProxy = createMockHttpProxyServer((req, res) => {
    if (req.url.includes('/slow-stream')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(totalPayload.length),
      });
      let offset = 0;
      const sendNext = () => {
        if (res.destroyed) {
          return;
        }
        if (offset >= totalPayload.length) {
          res.end();
          return;
        }
        const slice = totalPayload.subarray(offset, offset + chunkSize);
        offset += chunkSize;
        res.write(slice);
        setTimeout(sendNext, 25);
      };
      sendNext();
      return;
    }
    if (req.url.includes('/idle-stall')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(totalPayload.length),
      });
      res.write(totalPayload.subarray(0, 16384));
      return;
    }
    if (req.url.includes('/connect-hang')) {
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await listenServer(mockProxy.server);
  const proxyUrl = `http://127.0.0.1:${port}`;

  try {
    const startMs = Date.now();
    const res = await fetchChunkViaProxy('http://mega.test/slow-stream', proxyUrl, {
      connectTimeoutMs: 180,
      idleTimeoutMs: 400,
      totalTimeoutMs: 5000,
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 512 * 1024);
    assert.ok(elapsedMs >= 300, `Expected stream duration >= 300ms (exceeding 180ms connectTimeoutMs), got ${elapsedMs}ms`);

    await assert.rejects(
      () => fetchChunkViaProxy('http://mega.test/idle-stall', proxyUrl, {
        connectTimeoutMs: 300,
        idleTimeoutMs: 150,
        totalTimeoutMs: 5000,
      }),
      (err) => err && err.code === 'ETIMEDOUT' && err.phase === 'idle'
    );

    await assert.rejects(
      () => fetchChunkViaProxy('http://mega.test/connect-hang', proxyUrl, {
        connectTimeoutMs: 150,
        idleTimeoutMs: 600,
        totalTimeoutMs: 5000,
      }),
      (err) => err && err.code === 'ETIMEDOUT' && err.phase === 'connect'
    );
  } finally {
    await mockProxy.destroyAll();
  }
});

test('SOCKS5 split timeout survives 512 KB stream slower than connectTimeoutMs and fails on idle stall', async () => {
  const totalPayload = Buffer.alloc(512 * 1024, 0x62);
  const chunkSize = 32 * 1024;
  const mockSocks = createMockSocks5Server({
    onHttpRequest: (sock, reqText) => {
      if (reqText.includes('/slow-stream')) {
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Length: ${totalPayload.length}\r\nConnection: close\r\n\r\n`
        );
        let offset = 0;
        const sendNext = () => {
          if (sock.destroyed) {
            return;
          }
          if (offset >= totalPayload.length) {
            sock.end();
            return;
          }
          const slice = totalPayload.subarray(offset, offset + chunkSize);
          offset += chunkSize;
          sock.write(slice);
          setTimeout(sendNext, 25);
        };
        sendNext();
        return;
      }
      if (reqText.includes('/idle-stall')) {
        sock.write(
          `HTTP/1.1 200 OK\r\nContent-Length: ${totalPayload.length}\r\nConnection: close\r\n\r\n`
        );
        sock.write(totalPayload.subarray(0, 16384));
      }
    },
  });

  const port = await listenServer(mockSocks.server);
  const proxyUrl = `socks5://127.0.0.1:${port}`;

  try {
    const startMs = Date.now();
    const res = await fetchChunkViaProxy('http://mega.test/slow-stream', proxyUrl, {
      connectTimeoutMs: 180,
      idleTimeoutMs: 400,
      totalTimeoutMs: 5000,
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 512 * 1024);
    assert.ok(elapsedMs >= 300, `Expected SOCKS5 stream >= 300ms, got ${elapsedMs}ms`);

    await assert.rejects(
      () => fetchChunkViaProxy('http://mega.test/idle-stall', proxyUrl, {
        connectTimeoutMs: 300,
        idleTimeoutMs: 150,
        totalTimeoutMs: 5000,
      }),
      (err) => err && err.code === 'ETIMEDOUT' && err.phase === 'idle'
    );
  } finally {
    await mockSocks.destroyAll();
  }
});

test('IP deduplication caps 2 ports per IP and prioritizes HTTP proxies ahead of SOCKS5', async () => {
  const lines = [
    'socks5://102.244.78.61:1080',
    'http://102.244.78.61:8081',
    'http://102.244.78.61:8082',
    'http://102.244.78.61:8083',
    'http://102.244.78.61:8084',
    'http://102.244.78.61:8085',
    'socks5://10.0.0.9:1080',
    'http://10.0.0.10:8080',
  ].join('\n');

  const manager = new MegaSmartProxyManager({
    rawProxyConfig: lines,
    useDefaultProxyLists: false,
  });

  const keys = Array.from(manager.proxies.keys());
  const gatewayKeys = keys.filter((k) => k.includes('102.244.78.61'));
  assert.equal(gatewayKeys.length, 2);
  assert.ok(gatewayKeys.every((k) => k.startsWith('http://')));

  const first = manager.acquireProxy();
  const second = manager.acquireProxy();
  const third = manager.acquireProxy();
  const fourth = manager.acquireProxy();
  assert.equal(first.protocol, 'http');
  assert.equal(second.protocol, 'http');
  assert.equal(third.protocol, 'http');
  assert.equal(fourth.protocol, 'socks5');

  await manager.close();
});

test('waitForHealthyProxies resolves immediately when proxies promote and respects maxWaitMs', async () => {
  const raw = [
    'http://10.10.0.1:8080',
    'http://10.10.0.2:8080',
    'http://10.10.0.3:8080',
    'http://10.10.0.4:8080',
  ].join('\n');

  const manager = new MegaSmartProxyManager({
    rawProxyConfig: raw,
    useDefaultProxyLists: false,
  });

  const startedAt = Date.now();
  const waitPromise = manager.waitForHealthyProxies({ minReady: 4, maxWaitMs: 3000 });

  setTimeout(() => {
    manager.markSuccess('http://10.10.0.1:8080', { bytes: 65536, elapsedMs: 100 });
    manager.markSuccess('http://10.10.0.2:8080', { bytes: 65536, elapsedMs: 100 });
    manager.markSuccess('http://10.10.0.3:8080', { bytes: 65536, elapsedMs: 100 });
    manager.markSuccess('http://10.10.0.4:8080', { bytes: 65536, elapsedMs: 100 });
  }, 30);

  const readyCount = await waitPromise;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(readyCount, 4);
  assert.ok(elapsedMs < 300, `Expected immediate wakeup (<300ms), got ${elapsedMs}ms`);

  const immediateCount = await manager.waitForHealthyProxies({ minReady: 4, maxWaitMs: 3000 });
  assert.equal(immediateCount, 4);

  const timeoutStart = Date.now();
  const timedOutCount = await manager.waitForHealthyProxies({ minReady: 10, maxWaitMs: 80 });
  const timeoutElapsed = Date.now() - timeoutStart;
  assert.equal(timedOutCount, 4);
  assert.ok(timeoutElapsed >= 60 && timeoutElapsed < 400);

  await manager.close();
});

test('getStats().verifiedHealthy reports true verified count and acquireProxy reuses _proxyListCache', async () => {
  const lines = [];
  for (let i = 0; i < 12000; i += 1) {
    const a = 11 + Math.floor(i / 65025);
    const rem = i % 65025;
    const b = Math.floor(rem / 255);
    const c = (rem % 255) + 1;
    lines.push(`http://${a}.${b}.${c}:8080`);
  }

  const manager = new MegaSmartProxyManager({
    rawProxyConfig: lines.join('\n'),
    useDefaultProxyLists: false,
  });

  const initialStats = manager.getStats();
  assert.equal(initialStats.total, 12000);
  assert.equal(initialStats.verifiedHealthy, 0);

  const p1 = manager.acquireProxy();
  const cachedRef = manager._proxyListCache;
  assert.ok(Array.isArray(cachedRef));
  assert.equal(cachedRef.length, 12000);

  for (let i = 0; i < 50; i += 1) {
    const p = manager.acquireProxy();
    assert.strictEqual(manager._proxyListCache, cachedRef);
    manager.releaseProxy(p.key);
  }
  manager.releaseProxy(p1.key);

  manager.markSuccess(cachedRef[0].key, { bytes: 65536, elapsedMs: 100 });
  manager.markSuccess(cachedRef[1].key, { bytes: 65536, elapsedMs: 100 });
  manager.markSuccess(cachedRef[2].key, { bytes: 65536, elapsedMs: 100 });

  const afterStats = manager.getStats();
  assert.equal(afterStats.verifiedHealthy, 3);
  assert.equal(afterStats.total, 12000);

  await manager.close();
});

test('verified proxy survives 1 softExclude (degraded EMA, kept in healthyPool) and evicts on 2nd consecutive failure', async () => {
  const manager = new MegaSmartProxyManager({
    rawProxyConfig: 'http://10.20.0.1:8080\nhttp://10.20.0.2:8080',
    useDefaultProxyLists: false,
  });

  const fastKey = 'http://10.20.0.1:8080';
  const slowKey = 'http://10.20.0.2:8080';
  manager.markSuccess(fastKey, { bytes: 1000000, elapsedMs: 1000 });
  manager.markSuccess(slowKey, { bytes: 200000, elapsedMs: 1000 });

  assert.equal(manager.maxInFlightPerProxy, 1);
  assert.equal(manager.getMaxInFlightForProxy(fastKey), 2);
  assert.equal(manager.getMaxInFlightForProxy(slowKey), 1);

  const emaBefore = manager.proxyEmaBps.get(fastKey);
  manager.softExclude(fastKey, 60);
  assert.equal(manager.healthyPool.has(fastKey), true);
  assert.equal(manager.proxyEmaBps.get(fastKey), emaBefore * 0.5);
  assert.equal(manager.getActiveHealthyCount(), 1);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(manager.getActiveHealthyCount(), 2);

  manager.softExclude(fastKey, 60);
  assert.equal(manager.healthyPool.has(fastKey), false);
  assert.equal(manager.blockedUntil.has(fastKey), true);
  assert.equal(manager.getActiveHealthyCount(), 1);

  await manager.close();
});

test('prewarm probes 64KB (clamped to totalBytes-1), advances persistent prewarmCursor, and decouples from runSignal', async () => {
  const seenUrls = [];
  const mockProxy = createMockHttpProxyServer((req, res) => {
    seenUrls.push(req.url);
    const rangeMatch = /\/0-(\d+)$/.exec(req.url);
    const endByte = rangeMatch ? Number(rangeMatch[1]) : 65535;
    const len = endByte + 1;
    setTimeout(() => {
      if (res.destroyed) {
        return;
      }
      res.writeHead(206, { 'Content-Length': String(len) });
      res.end(Buffer.alloc(len, 0x5a));
    }, 40);
  });

  const port = await listenServer(mockProxy.server);
  const manager = new MegaSmartProxyManager({
    rawProxyConfig: `http://127.0.0.1:${port}`,
    useDefaultProxyLists: false,
    connectTimeoutMs: 1000,
    idleTimeoutMs: 2000,
  });

  try {
    const fileAbortCtl = new AbortController();
    const prewarmTask = manager.prewarm('http://mega.test/dl/file1', fileAbortCtl.signal, {
      targetHealthy: 16,
      totalBytes: 20000,
      probeConcurrency: 4,
    });
    fileAbortCtl.abort(new Error('individual file cancelled'));
    const res = await prewarmTask;

    assert.equal(res.promoted, 1);
    assert.equal(res.healthyCount, 1);
    assert.equal(manager.prewarmCursor, 0);
    assert.ok(seenUrls.some((u) => u.endsWith('/0-19999')));
  } finally {
    await manager.close();
    await mockProxy.destroyAll();
  }
});

test('universal parser accepts all real-world formats, list URLs, and allows rotating gateway ports', async () => {
  const b64User = Buffer.from('legacyUser', 'utf8').toString('base64');
  const b64Pass = Buffer.from('legacyPass!', 'utf8').toString('base64');

  const raw = [
    '\uFEFF# regular comment ignored',
    'user1:pass1@209.50.1.2:3129',
    'user2:p@ss:word@209.50.1.3:3129',
    '209.50.1.4:3129:fourUser:four:Pass',
    'gate.webshare.io:80:webUser:webPass',
    '198.51.100.5:8080',
    '*198.51.100.6:1080',
    `198.51.100.7:8080@${b64User}:${b64Pass}`,
    `*198.51.100.8:1080@${b64User}:${b64Pass}`,
    'http://uhttp:phttp@198.51.100.9:3128',
    'https://uhttps:phttps@198.51.100.10:8443',
    'socks5://us5:ps5@198.51.100.11:1080',
    'socks5h://us5h:ps5h@198.51.100.12:1080',
    'socks://us:ps@198.51.100.13:1080',
    '#https://provider.example/list1.txt',
    '# https://provider.example/list2.txt',
    'https://proxy.webshare.io/api/v2/proxy/list/download/token123/any/any/direct/-/',
    'http://127.0.0.1:44444/proxies.txt?format=plain',
    'not a valid proxy line',
    'justword',
  ].join('\n');

  const parsed = parseProxyConfig(raw);
  assert.equal(parsed.inlineProxies.length, 13);
  assert.equal(parsed.listUrls.length, 4);
  assert.equal(parsed.invalidCount, 2);

  assert.equal(parsed.inlineProxies[0].username, 'user1');
  assert.equal(parsed.inlineProxies[0].password, 'pass1');
  assert.equal(parsed.inlineProxies[0].port, 3129);
  assert.equal(parsed.inlineProxies[0].tier, 'private');

  assert.equal(parsed.inlineProxies[1].username, 'user2');
  assert.equal(parsed.inlineProxies[1].password, 'p@ss:word');

  assert.equal(parsed.inlineProxies[2].host, '209.50.1.4');
  assert.equal(parsed.inlineProxies[2].port, 3129);
  assert.equal(parsed.inlineProxies[2].username, 'fourUser');
  assert.equal(parsed.inlineProxies[2].password, 'four:Pass');

  assert.equal(parsed.inlineProxies[3].host, 'gate.webshare.io');
  assert.equal(parsed.inlineProxies[3].username, 'webUser');

  assert.equal(parsed.inlineProxies[5].protocol, 'socks5');
  assert.equal(parsed.inlineProxies[5].host, '198.51.100.6');

  assert.equal(parsed.inlineProxies[6].protocol, 'http');
  assert.equal(parsed.inlineProxies[6].username, 'legacyUser');
  assert.equal(parsed.inlineProxies[6].password, 'legacyPass!');

  assert.equal(parsed.inlineProxies[7].protocol, 'socks5');
  assert.equal(parsed.inlineProxies[7].username, 'legacyUser');

  assert.equal(parsed.inlineProxies[10].protocol, 'socks5');
  assert.equal(parsed.inlineProxies[11].protocol, 'socks5');
  assert.equal(parsed.inlineProxies[12].protocol, 'socks5');

  assert.equal(parseProxyLine('https://proxy.webshare.io/api/v2/proxy/list/download/abc/'), null);
  assert.ok(parseProxyLine('http://10.0.0.1:8080/'));

  const gatewayLines = [];
  for (let i = 0; i < 40; i += 1) {
    gatewayLines.push(`u:p@rotating.gateway.example:${10000 + i}`);
  }
  for (let i = 0; i < 5; i += 1) {
    gatewayLines.push(`u:p@198.51.100.99:${9000 + i}`);
  }
  const manager = new MegaSmartProxyManager({
    customProxies: gatewayLines.join('\n'),
    usePublicProxyFallback: false,
  });
  const stats = manager.getStats();
  assert.equal(stats.total, 42);
  assert.equal(stats.privateTotal, 42);
  assert.equal(stats.publicTotal, 0);
  await manager.close();
});

test('private priority, dormant public reserve, zero public fetch when disabled, and non-destructive URL refresh', async () => {
  const fetchedUrls = [];
  let refreshCall = 0;
  const mockFetch = async (url) => {
    fetchedUrls.push(url);
    if (url.includes('private-list.test')) {
      refreshCall += 1;
      const lines = refreshCall === 1
        ? Array.from({ length: 10 }, (_, i) => `u:p@10.50.0.${i + 1}:3129`).join('\n')
        : Array.from({ length: 12 }, (_, i) => `u:p@10.50.0.${i + 1}:3129`).join('\n');
      return { ok: true, text: async () => lines };
    }
    return {
      ok: true,
      text: async () => 'http://198.51.100.201:8080\nhttp://198.51.100.202:8080',
    };
  };

  const noPublicMgr = new MegaSmartProxyManager({
    customProxies: 'u:p@10.40.0.1:3129',
    usePublicProxyFallback: false,
    fetchImpl: mockFetch,
  });
  await noPublicMgr.ensureLoaded();
  assert.equal(fetchedUrls.length, 0);
  await noPublicMgr.close();

  const manager = new MegaSmartProxyManager({
    customProxyUrl: 'https://private-list.test/proxies.txt',
    usePublicProxyFallback: true,
    minPrivateReserve: 8,
    proxyUrlRefreshMs: 60000,
    autoRefresh: false,
    fetchImpl: mockFetch,
  });

  await manager.ensureLoaded();
  assert.equal(fetchedUrls.length, 1);
  assert.equal(manager.getStats().privateTotal, 10);
  assert.equal(manager.getStats().publicTotal, 0);

  const bannedKey = 'http://u@10.50.0.1:3129';
  const fastKey = 'http://u@10.50.0.2:3129';
  manager.blockProxy(bannedKey, '509');
  manager.markSuccess(fastKey, { bytes: 12000000, elapsedMs: 1000 });
  const banEntryBefore = manager.blockedUntil.get(bannedKey);
  const emaBefore = manager.proxyEmaBps.get(fastKey);
  assert.ok(banEntryBefore && banEntryBefore.banCause === '509');
  assert.ok(banEntryBefore.until - Date.now() > BAN_509_DURATION_MS - 10000);

  const refreshed = await manager.refreshCustomProxyUrl();
  assert.equal(refreshed.added, 2);
  assert.equal(manager.getStats().privateTotal, 12);
  assert.equal(manager.getStats().banned509, 1);
  assert.equal(manager.blockedUntil.get(bannedKey).until, banEntryBefore.until);
  assert.equal(manager.proxyEmaBps.get(fastKey), emaBefore);

  for (let i = 3; i <= 7; i += 1) {
    manager.blockProxy(`http://u@10.50.0.${i}:3129`, '509');
  }
  assert.equal(manager.getAvailablePrivateCount(), 6);
  await manager.ensureLoaded();
  assert.ok(manager.getStats().publicTotal >= 2);

  const acquired = manager.acquireProxy({ allowExplore: false });
  assert.equal(acquired.key, fastKey);
  assert.equal(acquired.tier, 'private');
  manager.releaseProxy(acquired.key);

  await manager.close();
});

test('EWMA speed tiers, chunk sizing, strict 1-conn cap at scale, and verifiedOnly hedging dispatch', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `u:p@10.60.0.${i + 1}:3129`).join('\n');
  const manager = new MegaSmartProxyManager({
    customProxies: lines,
    usePublicProxyFallback: false,
  });

  const k1 = 'http://u@10.60.0.1:3129';
  const k2 = 'http://u@10.60.0.2:3129';
  const k3 = 'http://u@10.60.0.3:3129';

  manager.markSuccess(k1, { bytes: 10000000, elapsedMs: 1000 });
  manager.markSuccess(k1, { bytes: 20000000, elapsedMs: 1000 });
  assert.equal(manager.proxyEmaBps.get(k1), 0.35 * 20000000 + 0.65 * 10000000);
  assert.equal(manager.getProxySpeedTier(k1), 0);
  assert.equal(getProxySpeedTier(10000000), 0);

  manager.markSuccess(k2, { bytes: 4000000, elapsedMs: 1000 });
  assert.equal(manager.getProxySpeedTier(k2), 1);

  manager.markSuccess(k3, { bytes: 500000, elapsedMs: 1000 });
  assert.equal(manager.getProxySpeedTier(k3), 2);

  assert.equal(manager.getRecommendedChunkSize(k1), 4 * 1024 * 1024);
  assert.equal(manager.getRecommendedChunkSize(k2), 2 * 1024 * 1024);
  assert.equal(manager.getRecommendedChunkSize(k3), 1024 * 1024);
  assert.equal(manager.getRecommendedChunkSize(k1, { isTail: true }), 1024 * 1024);
  assert.equal(manager.getRecommendedChunkSize(k1, { unassignedBytes: 8 * 1024 * 1024 }), 512 * 1024);
  assert.equal(manager.getRecommendedChunkSize(k1, { fileSize: 320 * 1024 * 1024 }), 16 * 1024 * 1024);
  assert.equal(getRecommendedChunkSize({ ewmaBps: 500000, tier: 'public' }), 512 * 1024);

  const pickedSet = new Set();
  for (let i = 0; i < 12; i += 1) {
    const p = manager.acquireProxy({ totalActiveSlots: 12, allowExplore: true });
    assert.ok(p);
    assert.equal(pickedSet.has(p.key), false);
    assert.equal(manager.getInFlightCount(p.key), 1);
    pickedSet.add(p.key);
  }
  assert.equal(manager.acquireProxy({ totalActiveSlots: 12 }), null);
  assert.equal(manager.getStats().activeInFlight, 12);

  const secondConn = manager.acquireProxy({ totalActiveSlots: 20, allowExplore: false });
  assert.ok(secondConn);
  assert.equal(secondConn.key, k1);
  assert.equal(manager.getInFlightCount(k1), 2);
  manager.releaseProxy(k1);

  for (const key of pickedSet) {
    manager.releaseProxy(key);
  }
  assert.equal(manager.getStats().activeInFlight, 0);

  const hedgePick = manager.acquireProxy(new Set([k1]), { verifiedOnly: true, minEwmaBps: 5000000 });
  assert.equal(hedgePick, null);
  const fastHedge = manager.acquireProxy(null, { verifiedOnly: true, minEwmaBps: 5000000 });
  assert.equal(fastHedge.key, k1);
  manager.releaseProxy(fastHedge.key);

  manager.record429(k1, 50);
  assert.equal(manager.getStats().banned509, 0);
  assert.equal(manager.getStats().softExcluded, 1);
  assert.equal(manager.getMaxInFlightForProxy(k1, { totalActiveSlots: 20, availableHealthy: 5 }), 1);

  await manager.close();
});

test('HTTP forward keep-alive reuse, Proxy-Authorization header, short-read #749 pool eviction, and 407 fast-fail', async () => {
  let tcpConnections = 0;
  let seenAuth = null;
  const mockProxy = createMockHttpProxyServer((req, res) => {
    seenAuth = req.headers['proxy-authorization'] || null;
    if (req.url.includes('/good')) {
      const payload = Buffer.alloc(4096, 0x41);
      res.writeHead(200, {
        'Content-Length': String(payload.length),
        Connection: 'keep-alive',
      });
      res.end(payload);
      return;
    }
    if (req.url.includes('/short')) {
      res.writeHead(200, {
        'Content-Length': '1024',
        Connection: 'keep-alive',
      });
      res.end(Buffer.alloc(1024, 0x42));
      return;
    }
    res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="proxy"' });
    res.end('Proxy auth required');
  });
  mockProxy.server.on('connection', () => {
    tcpConnections += 1;
  });

  const port = await listenServer(mockProxy.server);
  const manager = new MegaSmartProxyManager({
    customProxies: `alice:secret@127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  try {
    const expectedAuth = `Basic ${Buffer.from('alice:secret', 'utf8').toString('base64')}`;
    const chunkBytesEvents = [];
    for (let i = 0; i < 6; i += 1) {
      const p = manager.acquireProxy();
      const res = await manager.fetchChunkViaProxy(`http://mega.test/good/${i}`, p, {
        expectedLength: 4096,
        onChunkBytes: (delta, total) => chunkBytesEvents.push([delta, total]),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.length, 4096);
    }
    assert.equal(seenAuth, expectedAuth);
    assert.ok(tcpConnections >= 1 && tcpConnections <= 2, `Expected pooled reuse (<=2), got ${tcpConnections}`);
    assert.ok(chunkBytesEvents.length >= 6);
    assert.equal(manager.agentCache.size, 1);

    const pShort = manager.acquireProxy();
    const shortRes = await manager.fetchChunkViaProxy('http://mega.test/short', pShort, {
      expectedLength: 4096,
    });
    assert.equal(shortRes.status, 200);
    assert.equal(shortRes.body.length, 1024);
    assert.equal(manager.agentCache.size, 0);

    const pStream = manager.acquireProxy();
    const stream = await manager.openProxyChunkStream('http://mega.test/good/stream', pStream);
    assert.equal(stream.status, 200);
    let streamBytes = 0;
    for await (const c of stream.body) {
      stream.touchActivity();
      streamBytes += c.length;
    }
    stream.release(true);
    assert.equal(streamBytes, 4096);
    assert.equal(manager.getStats().activeInFlight, 0);

    const p407 = manager.acquireProxy();
    const res407 = await manager.fetchChunkViaProxy('http://mega.test/needs-auth', p407);
    assert.equal(res407.status, 407);
    assert.equal(res407.isProxyAuthError, true);
  } finally {
    await manager.close();
    await mockProxy.destroyAll();
  }

  const authFailLines = Array.from({ length: 20 }, (_, i) => `10.70.0.${i + 1}:3129`).join('\n');
  const authMgr = new MegaSmartProxyManager({
    customProxies: authFailLines,
    usePublicProxyFallback: false,
  });
  for (let i = 1; i <= 7; i += 1) {
    authMgr.recordAuthFailure(`http://10.70.0.${i}:3129`, 407);
  }
  assert.equal(authMgr.authWarning, true);
  assert.equal(authMgr.authErrorDetected, false);
  authMgr.recordAuthFailure('http://10.70.0.8:3129', 407);
  assert.equal(authMgr.authErrorDetected, true);
  assert.equal(authMgr.getStats().authFailed, 8);
  assert.equal(authMgr.getStats().authErrorDetected, true);
  await authMgr.close();
});

test('postMegaApiViaProxy rotates through healthy proxies on MEGA -17 EOVERQUOTA', async () => {
  const quotaProxy = createMockHttpProxyServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[-17]');
    });
  });
  const okProxy = createMockHttpProxyServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ g: `http://gfs.mega.test/dl/${parsed[0].p}` }]));
    });
  });

  const p1 = await listenServer(quotaProxy.server);
  const p2 = await listenServer(okProxy.server);
  const manager = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${p1}\nhttp://127.0.0.1:${p2}`,
    usePublicProxyFallback: false,
  });

  try {
    const res = await manager.postMegaApiViaProxy('http://g.api.mega.co.nz/cs', [{ a: 'g', g: 1, p: 'file123' }]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, [{ g: 'http://gfs.mega.test/dl/file123' }]);
    assert.equal(res.proxyKey, `http://127.0.0.1:${p2}`);
    assert.equal(manager.getStats().banned509, 1);
  } finally {
    await manager.close();
    await quotaProxy.destroyAll();
    await okProxy.destroyAll();
  }
});

test('SOCKS5 RFC 1929 authenticated proxy pools keep-alive sockets and surfaces 407 on bad password', async () => {
  let socksConnections = 0;
  const sockets = new Set();
  const socksServer = net.createServer((sock) => {
    socksConnections += 1;
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    let stage = 'greeting';
    let buf = Buffer.alloc(0);

    const processBuf = () => {
      let progressed = true;
      while (progressed) {
        progressed = false;
        if (stage === 'greeting') {
          if (buf.length < 2) {
            return;
          }
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) {
            return;
          }
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (!methods.includes(0x02)) {
            sock.write(Buffer.from([0x05, 0xff]));
            sock.end();
            return;
          }
          stage = 'auth';
          sock.write(Buffer.from([0x05, 0x02]));
          progressed = true;
        } else if (stage === 'auth') {
          if (buf.length < 2) {
            return;
          }
          const uLen = buf[1];
          if (buf.length < 3 + uLen) {
            return;
          }
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) {
            return;
          }
          const user = buf.subarray(2, 2 + uLen).toString('utf8');
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
          buf = buf.subarray(3 + uLen + pLen);
          if (user === 'suser' && pass === 'spass') {
            stage = 'request';
            sock.write(Buffer.from([0x01, 0x00]));
            progressed = true;
          } else {
            sock.write(Buffer.from([0x01, 0x01]));
            sock.end();
            return;
          }
        } else if (stage === 'request') {
          if (buf.length < 4) {
            return;
          }
          const atyp = buf[3];
          let reqLen = 0;
          if (atyp === 0x01) {
            reqLen = 10;
          } else if (atyp === 0x03) {
            if (buf.length < 5) {
              return;
            }
            reqLen = 7 + buf[4];
          } else if (atyp === 0x04) {
            reqLen = 22;
          }
          if (buf.length < reqLen) {
            return;
          }
          buf = buf.subarray(reqLen);
          stage = 'http';
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
          progressed = true;
        } else if (stage === 'http') {
          const marker = buf.indexOf('\r\n\r\n');
          if (marker === -1) {
            return;
          }
          buf = buf.subarray(marker + 4);
          const payload = Buffer.alloc(2048, 0x53);
          sock.write(
            `HTTP/1.1 200 OK\r\nContent-Length: ${payload.length}\r\nConnection: keep-alive\r\n\r\n`
          );
          sock.write(payload);
          progressed = true;
        }
      }
    };

    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      processBuf();
    });
  });

  const port = await listenServer(socksServer);
  const manager = new MegaSmartProxyManager({
    customProxies: `socks5://suser:spass@127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  try {
    for (let i = 0; i < 5; i += 1) {
      const p = manager.acquireProxy();
      const res = await manager.fetchChunkViaProxy(`http://mega.test/s/${i}`, p, {
        expectedLength: 2048,
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.length, 2048);
    }
    assert.ok(socksConnections >= 1 && socksConnections <= 2, `Expected pooled SOCKS5 reuse (<=2), got ${socksConnections}`);

    const badRes = await fetchChunkViaProxy('http://mega.test/s/bad', `socks5://suser:wrong@127.0.0.1:${port}`);
    assert.equal(badRes.status, 407);
    assert.equal(badRes.isProxyAuthError, true);
  } finally {
    await manager.close();
    for (const sock of sockets) {
      sock.destroy();
    }
    await closeServer(socksServer);
  }
});

test('testProxies measures live metrics, detects 509 & 407 whitelist failure, and resolvePublicIp caches valid IP', async () => {
  const goodProxy1 = createMockHttpProxyServer((_req, res) => {
    const body = Buffer.alloc(65536, 0x31);
    res.writeHead(200, { 'Content-Length': String(body.length) });
    res.end(body);
  });
  const goodProxy2 = createMockHttpProxyServer((_req, res) => {
    const body = Buffer.alloc(65536, 0x32);
    res.writeHead(200, { 'Content-Length': String(body.length) });
    res.end(body);
  });
  const ban509Proxy = createMockHttpProxyServer((_req, res) => {
    res.writeHead(509, { 'Content-Length': '0' });
    res.end();
  });
  const auth407Proxy = createMockHttpProxyServer((_req, res) => {
    res.writeHead(407, { 'Content-Length': '0' });
    res.end();
  });

  const p1 = await listenServer(goodProxy1.server);
  const p2 = await listenServer(goodProxy2.server);
  const p3 = await listenServer(ban509Proxy.server);
  const p4 = await listenServer(auth407Proxy.server);

  const mixedMgr = new MegaSmartProxyManager({
    customProxies: [
      `http://127.0.0.1:${p1}`,
      `http://127.0.0.1:${p2}`,
      `http://127.0.0.1:${p3}`,
      `http://127.0.0.1:${p4}`,
    ].join('\n'),
    usePublicProxyFallback: false,
  });

  const all407Mgr = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${p4}`,
    usePublicProxyFallback: false,
  });

  try {
    const progressUpdates = [];
    const mixed = await mixedMgr.testProxies({
      sampleSize: 10,
      probeUrl: 'http://mega.test/probe',
      maxParallelSlots: 32,
      onProgress: (ev) => progressUpdates.push(ev),
    });

    assert.equal(mixed.ok, true);
    assert.equal(mixed.totalConfigured, 4);
    assert.equal(mixed.privateCount, 4);
    assert.equal(mixed.publicCount, 0);
    assert.equal(mixed.tested, 4);
    assert.equal(mixed.active, 2);
    assert.equal(mixed.banned509, 1);
    assert.equal(mixed.authFailed, 1);
    assert.equal(mixed.authErrorDetected, false);
    assert.ok(mixed.avgMbps > 0);
    assert.ok(mixed.estimatedBundledMbps > 0);
    assert.equal(progressUpdates.length, 4);

    const stats = mixedMgr.getStats();
    assert.equal(stats.total, 4);
    assert.equal(stats.privateTotal, 4);
    assert.equal(stats.verifiedHealthy, 2);
    assert.equal(stats.activeHealthy, 2);
    assert.equal(stats.banned509, 1);
    assert.equal(stats.authFailed, 1);
    assert.ok(stats.aggregateBps > 0);

    const fail407 = await all407Mgr.testProxies({
      sampleSize: 10,
      probeUrl: 'http://mega.test/probe',
    });
    assert.equal(fail407.active, 0);
    assert.equal(fail407.authFailed, 1);
    assert.equal(fail407.authErrorDetected, true);
    assert.equal(fail407.needsWhitelist, true);

    let fetchCalls = 0;
    const ip1 = await resolvePublicIp({
      force: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, json: async () => ({ ip: '62.83.100.202' }) };
      },
    });
    assert.equal(ip1, '62.83.100.202');
    const ip2 = await resolvePublicIp({
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, json: async () => ({ ip: '1.1.1.1' }) };
      },
    });
    assert.equal(ip2, '62.83.100.202');
    assert.equal(fetchCalls, 1);
  } finally {
    await mixedMgr.close();
    await all407Mgr.close();
    await goodProxy1.destroyAll();
    await goodProxy2.destroyAll();
    await ban509Proxy.destroyAll();
    await auth407Proxy.destroyAll();
  }
});

test('HTTP proxy auto-falls back to CONNECT on 405 and preserves CONNECT 407/403 status codes', async () => {
  const targetServer = http.createServer((req, res) => {
    const payload = Buffer.from(`ok:${req.url}`, 'utf8');
    res.writeHead(200, { 'Content-Length': String(payload.length), Connection: 'keep-alive' });
    res.end(payload);
  });
  const targetPort = await listenServer(targetServer);

  let connectRequests = 0;
  const connectSockets = new Set();
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405, { 'Content-Length': '0' });
    res.end();
  });
  connectProxy.on('connection', (s) => {
    connectSockets.add(s);
    s.once('close', () => connectSockets.delete(s));
  });
  connectProxy.on('connect', (req, clientSocket, head) => {
    connectRequests += 1;
    const expectedAuth = `Basic ${Buffer.from('ctu:ctp', 'utf8').toString('base64')}`;
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      clientSocket.end();
      return;
    }
    const [host, portStr] = req.url.split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listenServer(connectProxy);

  const manager = new MegaSmartProxyManager({
    customProxies: `ctu:ctp@127.0.0.1:${proxyPort}`,
    usePublicProxyFallback: false,
  });

  try {
    const p1 = manager.acquireProxy();
    const res1 = await manager.fetchChunkViaProxy(`http://127.0.0.1:${targetPort}/a`, p1);
    assert.equal(res1.status, 200);
    assert.equal(res1.body.toString('utf8'), 'ok:/a');
    assert.ok(connectRequests >= 1);

    const p2 = manager.acquireProxy();
    const res2 = await manager.fetchChunkViaProxy(`http://127.0.0.1:${targetPort}/b`, p2);
    assert.equal(res2.status, 200);
    assert.equal(res2.body.toString('utf8'), 'ok:/b');

    const bad407 = await fetchChunkViaProxy(
      `http://127.0.0.1:${targetPort}/c`,
      `ctu:wrong@127.0.0.1:${proxyPort}`,
      { forceConnect: true }
    );
    assert.equal(bad407.status, 407);
    assert.equal(bad407.isProxyAuthError, true);
  } finally {
    await manager.close();
    for (const s of connectSockets) {
      s.destroy();
    }
    await closeServer(connectProxy);
    await closeServer(targetServer);
  }
});

test('mid-chunk TCP crash, silent freeze, and mid-stream hedge abort tear down cleanly with 0 leaked slots or uncaught errors', async () => {
  const mockProxy = createMockHttpProxyServer((req, res) => {
    if (req.url.includes('/crash-mid')) {
      res.writeHead(200, { 'Content-Length': String(512 * 1024) });
      res.write(Buffer.alloc(64 * 1024, 0x77));
      setTimeout(() => {
        if (res.socket && !res.socket.destroyed) {
          res.socket.destroy();
        }
      }, 20);
      return;
    }
    if (req.url.includes('/freeze-mid')) {
      res.writeHead(200, { 'Content-Length': String(512 * 1024) });
      res.write(Buffer.alloc(64 * 1024, 0x78));
      return;
    }
    if (req.url.includes('/hedge-abort')) {
      res.writeHead(200, { 'Content-Length': String(1024 * 1024) });
      res.write(Buffer.alloc(32 * 1024, 0x79));
      return;
    }
    res.writeHead(200, { 'Content-Length': '4' });
    res.end('done');
  });

  const port = await listenServer(mockProxy.server);
  const manager = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  try {
    const pCrash = manager.acquireProxy();
    await assert.rejects(
      () => manager.fetchChunkViaProxy('http://mega.test/crash-mid', pCrash, {
        connectTimeoutMs: 500,
        idleTimeoutMs: 500,
        totalTimeoutMs: 2000,
        expectedLength: 512 * 1024,
      })
    );
    assert.equal(manager.getStats().activeInFlight, 0);
    assert.equal(manager.agentCache.size, 0);

    const pFreeze = manager.acquireProxy();
    const freezeStream = await manager.openProxyChunkStream('http://mega.test/freeze-mid', pFreeze, {
      connectTimeoutMs: 500,
      idleTimeoutMs: 140,
      totalTimeoutMs: 2000,
    });
    await assert.rejects(
      async () => {
        try {
          for await (const _chunk of freezeStream.body) {
            freezeStream.touchActivity();
          }
        } catch (err) {
          throw freezeStream.normalizeError(err);
        } finally {
          freezeStream.release(false);
        }
      },
      (err) => err && err.code === 'ETIMEDOUT' && err.phase === 'idle'
    );
    assert.equal(manager.getStats().activeInFlight, 0);
    assert.equal(manager.agentCache.size, 0);

    const pAbort = manager.acquireProxy();
    const hedgeCtl = new AbortController();
    const abortStream = await manager.openProxyChunkStream('http://mega.test/hedge-abort', pAbort, {
      signal: hedgeCtl.signal,
      connectTimeoutMs: 500,
      idleTimeoutMs: 1500,
      totalTimeoutMs: 4000,
    });
    setTimeout(() => hedgeCtl.abort(new Error('hedge lost')), 30);
    await assert.rejects(async () => {
      try {
        for await (const _chunk of abortStream.body) {
          abortStream.touchActivity();
        }
      } finally {
        abortStream.release(false);
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(manager.getStats().activeInFlight, 0);
    assert.equal(manager.agentCache.size, 0);
  } finally {
    await manager.close();
    await mockProxy.destroyAll();
  }
});

function createSelfSignedTlsCredentials() {
  const asnLen = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    let rem = n;
    while (rem > 0) {
      bytes.unshift(rem & 0xff);
      rem >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag, val) => Buffer.concat([Buffer.from([tag]), asnLen(val.length), val]);
  const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256Rsa = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const cn = seq(tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x13, Buffer.from('127.0.0.1')))));
  const validity = seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z')));
  const tbs = seq(tlv(0x02, Buffer.from([0x01])), sha256Rsa, cn, validity, cn, spki);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sha256Rsa, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key, cert };
}

test('lenient HTTPS CONNECT routes strictly through proxy tunnel with 0 direct bypasses and 0 leaked sockets', async () => {
  clearLenientHttpHosts();
  const { key, cert } = createSelfSignedTlsCredentials();
  const originSockets = new Set();
  let originConnections = 0;
  let proxyConnectCount = 0;
  let proxyForwardedBytes = 0;
  const proxySockets = new Set();

  const tlsOrigin = tls.createServer({ key, cert }, (sock) => {
    originConnections += 1;
    originSockets.add(sock);
    sock.once('close', () => originSockets.delete(sock));
    let raw = '';
    sock.on('data', (chunk) => {
      raw += chunk.toString('latin1');
      if (!raw.includes('\r\n\r\n')) return;
      const body = Buffer.from('lenient-https-via-connect-ok');
      const header =
        'HTTP/1.1 200 OK\r\n' +
        `Content-Length: ${body.length}\r\n` +
        'X-Bare-LF: yes\n' +
        'Connection: close\r\n' +
        '\r\n';
      sock.write(header);
      sock.end(body);
    });
    sock.on('error', () => {});
  });

  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  connectProxy.on('connection', (sock) => {
    proxySockets.add(sock);
    sock.once('close', () => proxySockets.delete(sock));
  });
  connectProxy.on('connect', (req, clientSock, head) => {
    proxyConnectCount += 1;
    const [host, rawPort] = String(req.url || '').split(':');
    const upstream = net.connect(Number(rawPort || 443), host, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        proxyForwardedBytes += head.length;
        upstream.write(head);
      }
      clientSock.on('data', (chunk) => {
        proxyForwardedBytes += chunk.length;
      });
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    proxySockets.add(upstream);
    upstream.once('close', () => {
      proxySockets.delete(upstream);
      if (!clientSock.destroyed) clientSock.resume();
    });
    upstream.on('error', () => {
      if (!clientSock.destroyed) clientSock.destroy();
    });
    clientSock.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  const originPort = await listenServer(tlsOrigin);
  const proxyPort = await listenServer(connectProxy);
  const proxyEntry = parseProxyLine(`http://127.0.0.1:${proxyPort}`);

  try {
    const res = await fetchChunkViaProxy(`https://127.0.0.1:${originPort}/dl/tls-lenient`, proxyEntry, {
      insecureHTTPParser: true,
      connectTimeoutMs: 2000,
      idleTimeoutMs: 2000,
      totalTimeoutMs: 5000,
      requestTls: { rejectUnauthorized: false },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8'), 'lenient-https-via-connect-ok');
    assert.equal(proxyConnectCount, 1);
    assert.equal(originConnections, 1);
    assert.ok(proxyForwardedBytes > 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(proxySockets.size, 0);
    assert.equal(originSockets.size, 0);
  } finally {
    clearLenientHttpHosts();
    for (const s of proxySockets) s.destroy();
    for (const s of originSockets) s.destroy();
    await closeServer(connectProxy);
    await closeServer(tlsOrigin);
  }
});

test('retire() keeps active retained downloads alive and closes once final user releases', async () => {
  let releaseResponse = null;
  const mockProxy = createMockHttpProxyServer((_req, res) => {
    releaseResponse = () => {
      res.writeHead(200, { 'Content-Length': '5' });
      res.end('alive');
    };
  });
  const port = await listenServer(mockProxy.server);
  const manager = new MegaSmartProxyManager({
    customProxies: `http://127.0.0.1:${port}`,
    usePublicProxyFallback: false,
  });

  try {
    assert.equal(manager.retain(), 1);
    const proxy = manager.acquireProxy();
    assert.ok(proxy);

    const inflightPromise = manager.fetchChunkViaProxy('http://mega.test/retire-inflight', proxy, {
      connectTimeoutMs: 2000,
      idleTimeoutMs: 2000,
      totalTimeoutMs: 5000,
    });

    await new Promise((r) => setTimeout(r, 40));
    await manager.retire();
    assert.equal(manager._retired, true);
    assert.equal(manager._closed, false);

    assert.equal(typeof releaseResponse, 'function');
    releaseResponse();

    const res = await inflightPromise;
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8'), 'alive');
    assert.equal(manager._closed, false);

    await manager.releaseUse();
    assert.equal(manager._closed, true);

    const idleMgr = new MegaSmartProxyManager({
      customProxies: `http://127.0.0.1:${port}`,
      usePublicProxyFallback: false,
    });
    await idleMgr.retire();
    assert.equal(idleMgr._closed, true);
  } finally {
    await manager.close();
    await mockProxy.destroyAll();
  }
});

test('parseProxyLine accepts @ in ip:port:user:pass and rejects malformed @ lines', () => {
  const emailUser = parseProxyLine('1.2.3.4:8080:user@example.com:secret123');
  assert.ok(emailUser);
  assert.equal(emailUser.host, '1.2.3.4');
  assert.equal(emailUser.port, 8080);
  assert.equal(emailUser.username, 'user@example.com');
  assert.equal(emailUser.password, 'secret123');

  const atPass = parseProxyLine('1.2.3.4:8080:myuser:p@ssword');
  assert.ok(atPass);
  assert.equal(atPass.host, '1.2.3.4');
  assert.equal(atPass.port, 8080);
  assert.equal(atPass.username, 'myuser');
  assert.equal(atPass.password, 'p@ssword');

  assert.equal(parseProxyLine('1.2.3.4:8080@bad'), null);
});

test('broken proxy HTTP 502 with bare-LF headers does not poison markLenientHttpHost', async () => {
  clearLenientHttpHosts();
  const sockets = new Set();
  const brokenProxy = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    sock.on('data', () => {
      sock.end(
        'HTTP/1.1 502 Bad Gateway\r\n' +
        'X-Proxy-Error: broken\n' +
        'Content-Length: 0\r\n' +
        '\r\n'
      );
    });
  });
  const port = await listenServer(brokenProxy);
  const proxyEntry = parseProxyLine(`http://127.0.0.1:${port}`);
  const targetUrl = 'http://cdn-502-guard.test/dl/chunk/0-1023';

  try {
    const res = await fetchChunkViaProxy(targetUrl, proxyEntry, {
      connectTimeoutMs: 1500,
      idleTimeoutMs: 1500,
      totalTimeoutMs: 3000,
    });
    assert.equal(res.status, 502);
    assert.equal(isLenientHttpHost(targetUrl), false);
  } finally {
    clearLenientHttpHosts();
    for (const s of sockets) s.destroy();
    await closeServer(brokenProxy);
  }
});

test('trickle softExclude never escalates consecutiveFailures, rotating refreshes reconcile Maps, purgeExpired sweeps _singleConnLockedUntil, and prewarm respects abort/cancelPrewarm', async () => {
  let wave = 0;
  const mockFetch = async () => {
    wave += 1;
    const startIdx = (wave - 1) * 5;
    const lines = Array.from({ length: 10 }, (_, i) => `u:p@10.90.${wave}.${startIdx + i + 1}:3129`).join('\n');
    return { ok: true, text: async () => lines };
  };

  const manager = new MegaSmartProxyManager({
    customProxies: 'u:p@10.99.0.1:3129',
    customProxyUrl: 'https://rotating.test/list.txt',
    usePublicProxyFallback: false,
    autoRefresh: false,
    fetchImpl: mockFetch,
  });

  try {
    const inlineKey = 'http://u@10.99.0.1:3129';
    manager.markSuccess(inlineKey, { bytes: 500000, elapsedMs: 1000 });
    manager.softExclude(inlineKey, 20, { reason: 'trickle' });
    manager.softExclude(inlineKey, 20, { reason: 'trickle' });
    manager.softExclude(inlineKey, 20, { reason: 'trickle' });
    assert.equal(manager.blockedUntil.has(inlineKey), false);
    assert.equal(manager.healthyPool.has(inlineKey), true);

    for (let i = 0; i < 8; i += 1) {
      await manager.refreshCustomProxyUrl();
    }
    assert.equal(manager.proxies.size, 11);
    assert.equal(manager.proxyMeta.size, 11);
    assert.equal(manager._ipCounts.size, 11);
    assert.equal(manager.proxies.has(inlineKey), true);

    const now = Date.now();
    manager._singleConnLockedUntil.set('http://stale-1:8080', now - 1000);
    manager._singleConnLockedUntil.set('http://stale-2:8080', now - 500);
    manager._nextSingleConnExpiryAt = now - 1000;
    manager.purgeExpired(now, true);
    assert.equal(manager._singleConnLockedUntil.size, 0);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    const prewarmRes = await manager.prewarm('http://mega.test/dl/file', preAborted.signal, {
      targetHealthy: 8,
      probeConcurrency: 4,
    });
    assert.equal(prewarmRes.aborted, true);
    assert.equal(prewarmRes.probed, 0);

    manager._lastPrewarmUrl = 'http://mega.test/dl/stale';
    manager._lastPrewarmProbeUrls = ['http://mega.test/dl/stale'];
    manager.cancelPrewarm();
    assert.equal(manager._lastPrewarmUrl, null);
    assert.equal(manager._lastPrewarmProbeUrls, null);
  } finally {
    await manager.close();
  }
});
