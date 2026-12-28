'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  UploadWorkerPool,
  shutdownUploadWorkerPool,
  getUploadWorkerPoolStats,
  resolveMaxWorkers,
  resolvePerWorkerReadLimit,
  isInlineMode,
  UPLOAD_AGENT_OPTIONS
} = require('../lib/upload-worker-host');
const { isHttpParserError } = require('../lib/http-error-utils');
const Throttle = require('../lib/throttle');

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

function createTrackedHttpsServer(credentials, handler) {
  const sockets = new Set();
  const server = https.createServer(credentials, handler);
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return {
    server,
    sockets,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    }),
    close: () => new Promise((resolve) => {
      for (const sock of sockets) {
        try { sock.destroy(); } catch {}
      }
      sockets.clear();
      server.close(() => resolve());
    })
  };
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

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Condition timed out');
}

function runSubprocess(execPath, args, env) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(execPath, args, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - started });
    });
  });
}

const TLS_CREDENTIALS = createSelfSignedTlsCredentials();

test('resolveMaxWorkers, resolvePerWorkerReadLimit, and UPLOAD_AGENT_OPTIONS enforce <= 24 total reads and tuned TLS sockets', () => {
  assert.equal(resolveMaxWorkers(undefined, '', 2), 2);
  assert.equal(resolveMaxWorkers(undefined, '', 4), 2);
  assert.equal(resolveMaxWorkers(undefined, '', 6), 3);
  assert.equal(resolveMaxWorkers(undefined, '', 8), 4);
  assert.equal(resolveMaxWorkers(undefined, '', 32), 4);
  assert.equal(resolveMaxWorkers(3, '', 16), 3);
  assert.equal(resolveMaxWorkers(undefined, '4', 2), 4);
  assert.equal(resolveMaxWorkers(99, '', 16), 8);

  for (const workerCount of [1, 2, 3, 4, 5, 6, 8]) {
    const perWorker = resolvePerWorkerReadLimit(workerCount, 24);
    assert.ok(perWorker >= 1);
    assert.ok(workerCount * perWorker <= 24, `Expected ${workerCount} * ${perWorker} <= 24`);
  }
  assert.equal(resolvePerWorkerReadLimit(2, 24), 12);
  assert.equal(resolvePerWorkerReadLimit(3, 24), 8);
  assert.equal(resolvePerWorkerReadLimit(4, 24), 6);
  assert.equal(resolvePerWorkerReadLimit(4, 8), 2);

  assert.equal(isInlineMode('inline'), true);
  assert.equal(isInlineMode('INLINE'), true);
  assert.equal(isInlineMode(''), false);

  assert.deepEqual(UPLOAD_AGENT_OPTIONS.connect, {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: 256 * 1024
  });
});

test('HTTPS/TLS multipart upload verifies byte-for-byte SHA-256, exact boundaries/fields, Matroska void patches, and 200ms batched progress', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-mp-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payloadSize = 5 * 1024 * 1024 + 98_765;
  const payload = crypto.randomBytes(payloadSize);
  const patchBytes = Buffer.from([0xec, 0x82, 0x00, 0x00]);
  const patchOffset = 1024;
  const expectedFileBytes = Buffer.from(payload);
  patchBytes.copy(expectedFileBytes, patchOffset);
  const expectedFileSha = crypto.createHash('sha256').update(expectedFileBytes).digest('hex');

  const filePath = path.join(tmpDir, 'tls-multipart.mkv');
  await fsp.writeFile(filePath, payload);

  const boundary = '----MhuTestBoundary1234567890abcdef';
  const preamble =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="api_key"\r\n\r\n` +
    `secret-field-value\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="order_check"\r\n\r\n` +
    `second-field\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="tls-multipart.mkv"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`;
  const epilogue = `\r\n--${boundary}--\r\n`;
  const preambleBuf = Buffer.from(preamble, 'utf8');
  const epilogueBuf = Buffer.from(epilogue, 'utf8');
  const totalSize = preambleBuf.length + payloadSize + epilogueBuf.length;

  let receivedContentType = '';
  let receivedContentLength = '';
  let receivedCustomHeader = '';
  const receivedChunks = [];

  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    receivedContentType = String(req.headers['content-type'] || '');
    receivedContentLength = String(req.headers['content-length'] || '');
    receivedCustomHeader = String(req.headers['x-mhu-test'] || '');
    req.on('data', chunk => receivedChunks.push(chunk));
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo': 'tls-ok' });
      res.end(JSON.stringify({ status: 200, ok: true }));
    });
  });
  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 2, progressIntervalMs: 200 });
  t.after(async () => {
    await pool.shutdown();
    await httpsServer.close();
  });

  const progressTicks = [];
  const res = await pool.upload({
    url: `https://127.0.0.1:${port}/upload`,
    method: 'POST',
    mode: 'multipart',
    filePath,
    fileSize: payloadSize,
    preamble: preambleBuf,
    epilogue: epilogueBuf,
    patches: [{ offset: patchOffset, bytes: patchBytes }],
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(totalSize),
      'X-MHU-Test': 'exact-header-42'
    },
    maxBytesPerSec: 8 * 1024 * 1024,
    rejectUnauthorized: false,
    onProgress: (uploadedBytes, totalBytes) => {
      progressTicks.push({ uploadedBytes, totalBytes, ts: Date.now() });
    }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-echo'], 'tls-ok');
  assert.equal(JSON.parse(res.bodyText).ok, true);
  assert.equal(res.bytesSent, payloadSize);
  assert.equal(res.bodyTransmitted, true);
  assert.equal(receivedContentType, `multipart/form-data; boundary=${boundary}`);
  assert.equal(receivedContentLength, String(totalSize));
  assert.equal(receivedCustomHeader, 'exact-header-42');

  const fullBody = Buffer.concat(receivedChunks);
  assert.equal(fullBody.length, totalSize);
  assert.ok(fullBody.subarray(0, preambleBuf.length).equals(preambleBuf));
  assert.ok(fullBody.subarray(totalSize - epilogueBuf.length).equals(epilogueBuf));
  const receivedFilePart = fullBody.subarray(preambleBuf.length, totalSize - epilogueBuf.length);
  const receivedSha = crypto.createHash('sha256').update(receivedFilePart).digest('hex');
  assert.equal(receivedSha, expectedFileSha);

  assert.ok(progressTicks.length >= 2, `Expected >= 2 batched progress ticks, got ${progressTicks.length}`);
  assert.ok(progressTicks.length <= 15, `Expected 200ms batched progress (<= 15 ticks), got ${progressTicks.length}`);
  const finalTick = progressTicks[progressTicks.length - 1];
  assert.equal(finalTick.uploadedBytes, payloadSize);
  assert.equal(finalTick.totalBytes, payloadSize);
  for (let i = 1; i < progressTicks.length - 1; i += 1) {
    assert.ok(progressTicks[i].ts - progressTicks[i - 1].ts >= 150);
  }
});

test('HTTPS/TLS raw binary PUT enforces speed limit and preserves byte-for-byte SHA-256 in both worker and inline modes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-raw-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payloadSize = 512 * 1024;
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'raw-put.bin');
  await fsp.writeFile(filePath, payload);

  const received = [];
  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    req.once('end', () => {
      const digest = hash.digest('hex');
      received.push({ method: req.method, url: req.url, bytes, digest });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha256: digest, bytes }));
    });
  });
  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 2 });
  t.after(async () => {
    await pool.shutdown();
    await httpsServer.close();
  });

  const rateBps = 512 * 1024;
  const workerStarted = Date.now();
  const workerRes = await pool.upload({
    url: `https://127.0.0.1:${port}/put-worker`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payloadSize,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payloadSize)
    },
    maxBytesPerSec: rateBps,
    rejectUnauthorized: false
  });
  const workerElapsedMs = Date.now() - workerStarted;
  assert.equal(workerRes.statusCode, 200);
  assert.equal(JSON.parse(workerRes.bodyText).sha256, expectedSha);
  assert.ok(workerElapsedMs >= 550, `Expected throttled PUT >= 550ms, got ${workerElapsedMs}ms`);

  const remoteThrottle = new Throttle(rateBps);
  const remoteStarted = Date.now();
  const remoteRes = await pool.upload({
    url: `https://127.0.0.1:${port}/put-remote-throttle`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payloadSize,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payloadSize)
    },
    throttle: remoteThrottle,
    rejectUnauthorized: false
  });
  const remoteElapsedMs = Date.now() - remoteStarted;
  assert.equal(remoteRes.statusCode, 200);
  assert.equal(JSON.parse(remoteRes.bodyText).sha256, expectedSha);
  assert.ok(remoteElapsedMs >= 550, `Expected remote-throttled PUT >= 550ms, got ${remoteElapsedMs}ms`);

  const prevMode = process.env.MHU_UPLOAD_WORKER;
  process.env.MHU_UPLOAD_WORKER = 'inline';
  try {
    const inlineRes = await pool.upload({
      url: `https://127.0.0.1:${port}/put-inline`,
      method: 'PUT',
      mode: 'raw',
      filePath,
      fileSize: payloadSize,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payloadSize)
      },
      rejectUnauthorized: false
    });
    assert.equal(inlineRes.statusCode, 200);
    assert.equal(JSON.parse(inlineRes.bodyText).sha256, expectedSha);
  } finally {
    if (prevMode === undefined) delete process.env.MHU_UPLOAD_WORKER;
    else process.env.MHU_UPLOAD_WORKER = prevMode;
  }

  assert.equal(received.length, 3);
  assert.deepEqual(received.map(r => r.method), ['PUT', 'PUT', 'PUT']);
});

test('HTTPS/TLS mid-upload AbortSignal cleanly closes server request and releases FileHandle for immediate Windows unlink', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-abort-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payloadSize = 8 * 1024 * 1024;
  const filePath = path.join(tmpDir, 'abort-tls.bin');
  await fsp.writeFile(filePath, Buffer.alloc(payloadSize, 0x5a));

  const firstChunkReceived = createDeferred();
  let serverRequestClosed = false;
  let serverRequestEnded = false;

  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req) => {
    req.on('data', () => firstChunkReceived.resolve());
    req.on('end', () => { serverRequestEnded = true; });
    req.on('close', () => { serverRequestClosed = true; });
  });
  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 2 });
  t.after(async () => {
    await pool.shutdown();
    await httpsServer.close();
  });

  const controller = new AbortController();
  const uploadPromise = pool.upload({
    url: `https://127.0.0.1:${port}/slow-put`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payloadSize,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payloadSize)
    },
    maxBytesPerSec: 256 * 1024,
    rejectUnauthorized: false,
    signal: controller.signal
  });

  await firstChunkReceived.promise;
  controller.abort();

  await assert.rejects(
    () => uploadPromise,
    (err) => err && err.name === 'AbortError'
  );

  await fsp.unlink(filePath);
  assert.equal(fs.existsSync(filePath), false);

  await waitForCondition(() => serverRequestClosed, 3000);
  assert.equal(serverRequestClosed, true);
  assert.equal(serverRequestEnded, false);
  assert.equal(pool.getStats().pending, 0);
});

test('HTTPS/TLS propagates non-2xx responses, network resets, HTTPParserError symbols, redirects, and recovers cleanly from worker crash', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-err-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(128 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'error-cases.bin');
  await fsp.writeFile(filePath, payload);

  const holdGate = createDeferred();
  const holdStarted = createDeferred();

  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    if (req.url === '/status-503') {
      req.resume();
      req.once('end', () => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporary outage' }));
      });
      return;
    }
    if (req.url === '/reset') {
      req.once('data', () => {
        req.socket.destroy();
      });
      req.resume();
      return;
    }
    if (req.url === '/bad-http') {
      req.resume();
      req.once('end', () => {
        req.socket.end('NOT_VALID_HTTP_RESPONSE\r\n\r\n');
      });
      return;
    }
    if (req.url === '/redirect-307') {
      req.resume();
      req.once('end', () => {
        res.writeHead(307, { Location: '/redirect-target' });
        res.end();
      });
      return;
    }
    if (req.url === '/redirect-target') {
      const hash = crypto.createHash('sha256');
      req.on('data', chunk => hash.update(chunk));
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ redirected: true, sha256: hash.digest('hex') }));
      });
      return;
    }
    if (req.url === '/hold-crash') {
      req.resume();
      req.once('end', () => {
        holdStarted.resolve();
        holdGate.promise.then(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          }
        });
      });
      return;
    }
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 2 });
  t.after(async () => {
    holdGate.resolve();
    await pool.shutdown();
    await httpsServer.close();
  });

  const res503 = await pool.upload({
    url: `https://127.0.0.1:${port}/status-503`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payload.length,
    headers: { 'Content-Length': String(payload.length) },
    rejectUnauthorized: false
  });
  assert.equal(res503.statusCode, 503);
  assert.equal(JSON.parse(res503.bodyText).error, 'temporary outage');

  await assert.rejects(
    () => pool.upload({
      url: `https://127.0.0.1:${port}/reset`,
      method: 'PUT',
      mode: 'raw',
      filePath,
      fileSize: payload.length,
      headers: { 'Content-Length': String(payload.length) },
      rejectUnauthorized: false
    }),
    (err) => Boolean(err && (err.code || err.message))
  );

  await assert.rejects(
    () => pool.upload({
      url: `https://127.0.0.1:${port}/bad-http`,
      method: 'PUT',
      mode: 'raw',
      filePath,
      fileSize: payload.length,
      headers: { 'Content-Length': String(payload.length) },
      rejectUnauthorized: false
    }),
    (err) => {
      assert.equal(isHttpParserError(err), true);
      assert.equal(err.bodyTransmitted, true);
      return true;
    }
  );

  const redirRes = await pool.upload({
    url: `https://127.0.0.1:${port}/redirect-307`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payload.length,
    headers: { 'Content-Length': String(payload.length) },
    maxRedirections: 3,
    rejectUnauthorized: false
  });
  assert.equal(redirRes.statusCode, 200);
  assert.equal(redirRes.finalUrl, `https://127.0.0.1:${port}/redirect-target`);
  assert.equal(JSON.parse(redirRes.bodyText).sha256, expectedSha);

  const crashingPromise = pool.upload({
    url: `https://127.0.0.1:${port}/hold-crash`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payload.length,
    headers: { 'Content-Length': String(payload.length) },
    rejectUnauthorized: false
  });
  await holdStarted.promise;
  const activeSlot = Array.from(pool.slots).find(s => s.pending.size > 0);
  assert.ok(activeSlot);
  await activeSlot.worker.terminate();

  await assert.rejects(
    () => crashingPromise,
    (err) => {
      assert.equal(err.code, 'UPLOAD_WORKER_CRASHED');
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  const recoveredRes = await pool.upload({
    url: `https://127.0.0.1:${port}/ok`,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize: payload.length,
    headers: { 'Content-Length': String(payload.length) },
    rejectUnauthorized: false
  });
  assert.equal(recoveredRes.statusCode, 200);
  assert.equal(JSON.parse(recoveredRes.bodyText).ok, true);

  await assert.rejects(
    () => pool.upload({
      url: `https://127.0.0.1:${port}/ok`,
      method: 'PUT',
      mode: 'raw',
      filePath,
      fileSize: payload.length,
      headers: { 'Content-Length': String(payload.length) }
    }),
    (err) => Boolean(err && /cert|self[- ]signed|unable to verify/i.test(`${err.message} ${err.cause?.message || ''} ${err.code || ''} ${err.cause?.code || ''}`))
  );
});

test('HTTPS/TLS pool scales lazily across 3 workers for concurrent uploads while capping total disk reads <= 8', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-scale-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(256 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'parallel.bin');
  await fsp.writeFile(filePath, payload);

  const gates = [];
  let inFlightOnServer = 0;
  const allArrived = createDeferred();

  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    const hash = crypto.createHash('sha256');
    req.on('data', chunk => hash.update(chunk));
    req.once('end', () => {
      const digest = hash.digest('hex');
      inFlightOnServer += 1;
      const gate = createDeferred();
      gates.push(gate);
      if (inFlightOnServer === 4) allArrived.resolve();
      gate.promise.then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ sha256: digest }));
        }
      });
    });
  });

  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 3 });
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    await pool.shutdown();
    await httpsServer.close();
  });

  assert.equal(pool.size, 0);
  const uploads = Array.from({ length: 4 }, (_, idx) =>
    pool.upload({
      url: `https://127.0.0.1:${port}/p/${idx}`,
      method: 'PUT',
      mode: 'raw',
      filePath,
      fileSize: payload.length,
      headers: { 'Content-Length': String(payload.length) },
      rejectUnauthorized: false
    })
  );

  await allArrived.promise;
  const midStats = pool.getStats();
  assert.equal(midStats.workers, 3);
  assert.equal(midStats.perWorkerReadLimit, 8);
  assert.ok(midStats.totalReadCap <= 24);
  assert.equal(midStats.pending, 4);

  for (const gate of gates) gate.resolve();
  const results = await Promise.all(uploads);
  for (const r of results) {
    assert.equal(r.statusCode, 200);
    assert.equal(JSON.parse(r.bodyText).sha256, expectedSha);
  }
  assert.equal(pool.getStats().pending, 0);
});

test('HTTPS/TLS pinned worker session computes sequential SHA-256 across chunks and retries without double-hashing', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-sess-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const chunkSize = 64 * 1024;
  const payload = crypto.randomBytes(chunkSize * 3 + 19_432);
  const expectedFileSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'express-worker.bin');
  await fsp.writeFile(filePath, payload);

  let chunk1Failures = 0;
  const receivedChunks = new Map();
  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    const idx = Number(req.url.split('/').pop());
    const headerSha = String(req.headers['x-chunk-sha256'] || '');
    const parts = [];
    req.on('data', chunk => parts.push(chunk));
    req.once('end', () => {
      if (idx === 1 && chunk1Failures === 0) {
        chunk1Failures += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'retry chunk 1' }));
        return;
      }
      const buf = Buffer.concat(parts);
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(headerSha, actualSha);
      receivedChunks.set(idx, buf);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const port = await httpsServer.listen();
  const pool = new UploadWorkerPool({ maxWorkers: 2 });
  t.after(async () => {
    await pool.shutdown();
    await httpsServer.close();
  });

  const session = pool.createSession({ filePath, fileSize: payload.length, enableFileHash: true });
  try {
    const totalChunks = Math.ceil(payload.length / chunkSize);
    for (let index = 0; index < totalChunks; index += 1) {
      const offset = index * chunkSize;
      const length = Math.min(chunkSize, payload.length - offset);
      let cachedSha = null;
      for (;;) {
        const headers = {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(length)
        };
        if (cachedSha) headers['X-Chunk-SHA256'] = cachedSha;
        const reply = await session.uploadChunk({
          url: `https://127.0.0.1:${port}/chunk/${index}`,
          method: 'PUT',
          rangeOffset: offset,
          rangeLength: length,
          computeChunkSha256: !cachedSha,
          updateFileHash: !cachedSha,
          headers,
          rejectUnauthorized: false
        });
        if (reply.chunkSha256) cachedSha = reply.chunkSha256;
        if (reply.statusCode === 200) break;
      }
    }
    const finalSha = await session.finalizeHash(payload.length);
    assert.equal(finalSha, expectedFileSha);
  } finally {
    await session.close();
  }

  const reassembled = Buffer.concat([0, 1, 2, 3].map(i => receivedChunks.get(i)));
  assert.equal(crypto.createHash('sha256').update(reassembled).digest('hex'), expectedFileSha);

  await fsp.unlink(filePath);
  assert.equal(fs.existsSync(filePath), false);
});

test('Clean pool shutdown exits Node and ELECTRON_RUN_AS_NODE processes in < 3s with zero ref leaks', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-exit-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const payload = crypto.randomBytes(256 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const filePath = path.join(tmpDir, 'exit-check.bin');
  await fsp.writeFile(filePath, payload);

  const httpsServer = createTrackedHttpsServer(TLS_CREDENTIALS, (req, res) => {
    const hash = crypto.createHash('sha256');
    req.on('data', chunk => hash.update(chunk));
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha256: hash.digest('hex') }));
    });
  });
  const port = await httpsServer.listen();
  t.after(() => httpsServer.close());

  const hostModulePath = path.join(__dirname, '..', 'lib', 'upload-worker-host.js');
  const script = `
    const { uploadStreamInWorker, shutdownUploadWorkerPool, getUploadWorkerPoolStats } = require(${JSON.stringify(hostModulePath)});
    (async () => {
      const res = await uploadStreamInWorker({
        url: ${JSON.stringify(`https://127.0.0.1:${port}/exit`)},
        method: 'PUT',
        mode: 'raw',
        filePath: ${JSON.stringify(filePath)},
        fileSize: ${payload.length},
        headers: { 'Content-Length': ${JSON.stringify(String(payload.length))} },
        rejectUnauthorized: false
      });
      const before = getUploadWorkerPoolStats().workers;
      await shutdownUploadWorkerPool();
      const after = getUploadWorkerPoolStats().workers;
      console.log(JSON.stringify({ statusCode: res.statusCode, body: JSON.parse(res.bodyText), before, after }));
    })().catch(err => {
      console.error(err);
      process.exit(1);
    });
  `;

  const nodeRun = await runSubprocess(process.execPath, ['-e', script], { ...process.env });
  assert.equal(nodeRun.code, 0, nodeRun.stderr);
  assert.ok(nodeRun.elapsedMs < 3000, `Expected clean Node exit < 3000ms, got ${nodeRun.elapsedMs}ms`);
  const nodeOut = JSON.parse(nodeRun.stdout.trim());
  assert.equal(nodeOut.statusCode, 200);
  assert.equal(nodeOut.body.sha256, expectedSha);
  assert.ok(nodeOut.before >= 1);
  assert.equal(nodeOut.after, 0);

  const electronBin = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  if (fs.existsSync(electronBin)) {
    const electronRun = await runSubprocess(electronBin, ['-e', script], {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1'
    });
    assert.equal(electronRun.code, 0, electronRun.stderr);
    assert.ok(electronRun.elapsedMs < 3000, `Expected clean ELECTRON_RUN_AS_NODE exit < 3000ms, got ${electronRun.elapsedMs}ms`);
    const electronOut = JSON.parse(electronRun.stdout.trim());
    assert.equal(electronOut.statusCode, 200);
    assert.equal(electronOut.body.sha256, expectedSha);
    assert.ok(electronOut.before >= 1);
    assert.equal(electronOut.after, 0);
  }

  await shutdownUploadWorkerPool();
  assert.equal(getUploadWorkerPoolStats().workers, 0);
});
