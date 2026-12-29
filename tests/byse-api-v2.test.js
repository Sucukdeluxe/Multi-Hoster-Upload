'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { request: realUndiciRequest } = require('undici');

const hosters = require('../lib/hosters');
const {
  BYSE_ACCOUNT_INFO_URL,
  parseByseAccountInfo,
  isByseStorageFull,
  fetchByseAccountStorage,
  clearByseStorageCache
} = require('../lib/byse-account-storage');
const {
  BYSE_API_BASE,
  submitByseRemoteUpload,
  removeByseRemoteQueueItem,
  fetchByseFileInfo,
  pollByseRemoteUpload
} = require('../lib/byse-remote-upload');
const { assertUploadConfirmation } = require('../lib/upload-confirmation');
const { shutdownUploadWorkerPool } = require('../lib/upload-worker-host');
const { findAttachmentVoidPatches, applyPatches } = require('../lib/matroska-attachments');

function makeJsonResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const map = new Map(Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) || null
    },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    }
  };
}

function createServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return {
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

function loadHostersWithRewrite(rewriteUrl) {
  const hostersPath = require.resolve('../lib/hosters');
  const cached = require.cache[hostersPath];
  const origLoad = Module._load;
  delete require.cache[hostersPath];
  Module._load = function mockedLoad(name, parent, isMain) {
    const actual = origLoad.call(this, name, parent, isMain);
    if (name !== 'undici') return actual;
    return { ...actual, request: (url, opts) => realUndiciRequest(rewriteUrl(String(url)), opts) };
  };
  try {
    return require(hostersPath);
  } finally {
    Module._load = origLoad;
    if (cached) require.cache[hostersPath] = cached;
    else delete require.cache[hostersPath];
  }
}

function encodeVintLength(value) {
  if (value < 0x7f) return Buffer.from([0x80 | value]);
  if (value < 0x3fff) return Buffer.from([0x40 | (value >> 8), value & 0xff]);
  return Buffer.from([0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff]);
}

function buildSyntheticMkvWithAttachments(minSize) {
  const ebmlBody = Buffer.from([0x42, 0x86, 0x81, 0x01]);
  const ebml = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), encodeVintLength(ebmlBody.length), ebmlBody]);
  const attachPayload = Buffer.alloc(64, 0xab);
  const attachElem = Buffer.concat([Buffer.from([0x19, 0x41, 0xa4, 0x69]), encodeVintLength(attachPayload.length), attachPayload]);
  const clusterPayloadLen = Math.max(256, minSize);
  const clusterPayload = Buffer.alloc(clusterPayloadLen, 0x5c);
  const clusterElem = Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75]), encodeVintLength(clusterPayload.length), clusterPayload]);
  const segBody = Buffer.concat([attachElem, clusterElem]);
  const seg = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67]), encodeVintLength(segBody.length), segBody]);
  return Buffer.concat([ebml, seg]);
}

test('Byse API v2 account storage uses GET /v2/account with Bearer header and exact byte limits', async () => {
  assert.equal(BYSE_ACCOUNT_INFO_URL, 'https://api.byse.sx/v2/account');

  const normal = parseByseAccountInfo({
    data: {
      id: 114642,
      login: 'acct-a',
      storage: { used_bytes: 9188069009408, limit_bytes: 21990232555520 },
      limits: { file_bytes: 53687091200 }
    }
  });
  assert.equal(normal.usedBytes, 9188069009408);
  assert.equal(normal.totalBytes, 21990232555520);
  assert.equal(normal.freeBytes, 21990232555520 - 9188069009408);
  assert.equal(normal.isFull, false);
  assert.equal(normal.unlimited, false);
  assert.equal(isByseStorageFull(normal, 2 * 1024 ** 3), false);

  const almostFull = parseByseAccountInfo({
    data: {
      storage: { used_bytes: 21989701355520, limit_bytes: 21990232555520 }
    }
  });
  assert.equal(almostFull.freeBytes, 531200000);
  assert.equal(almostFull.isFull, true);
  assert.equal(isByseStorageFull(almostFull), true);

  const overLimit = parseByseAccountInfo({
    data: {
      storage: { used_bytes: 43980355540992, limit_bytes: 21990232555520 }
    }
  });
  assert.equal(overLimit.freeBytes, 0);
  assert.equal(overLimit.isFull, true);

  const unlimited = parseByseAccountInfo({
    data: {
      storage: { used_bytes: 5000000000, limit_bytes: null }
    }
  });
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.isFull, false);

  clearByseStorageCache();
  const calls = [];
  const res = await fetchByseAccountStorage({ id: 'acc-v2', apiKey: 'byse-v2-secret-key' }, {
    forceRefresh: true,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, headers: init?.headers || {} });
      return makeJsonResponse({
        data: {
          storage: { used_bytes: 1000, limit_bytes: 20 * 1024 ** 4 }
        }
      });
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.byse.sx/v2/account');
  assert.equal(calls[0].url.includes('byse-v2-secret-key'), false);
  assert.equal(calls[0].headers.Authorization, 'Bearer byse-v2-secret-key');
  assert.equal(res.usedBytes, 1000);

  clearByseStorageCache();
  await assert.rejects(
    () => fetchByseAccountStorage('byse-v2-secret-key', {
      forceRefresh: true,
      fetchImpl: async () => makeJsonResponse({ error: { code: 'key_invalid', message: 'Invalid API key' } }, 401)
    }),
    (err) => err.accountError === true && !err.message.includes('byse-v2-secret-key')
  );

  clearByseStorageCache();
  await assert.rejects(
    () => fetchByseAccountStorage('byse-v2-secret-key', {
      forceRefresh: true,
      fetchImpl: async () => makeJsonResponse({ error: { code: 'no_space', message: 'Out of storage' } }, 409)
    }),
    (err) => err.storageFull === true && err.accountError === true
  );
});

test('Byse API v2 remote upload uses POST /v2/remote-uploads, GET /v2/remote-uploads/{code}, DELETE /v2/remote-uploads/{code}, and GET /v2/files/{code}', async () => {
  assert.equal(BYSE_API_BASE, 'https://api.byse.sx/v2');

  const requests = [];
  const submitted = await submitByseRemoteUpload({ id: 'b1', apiKey: 'rem-secret-key' }, 'https://files.example.test/ep01.mkv', {
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      return makeJsonResponse({
        data: [{ url: 'https://files.example.test/ep01.mkv', state: 'waiting', code: 'u2k7x0qp4m9d', error: null }]
      }, 201);
    }
  });
  assert.equal(submitted.fileCode, 'u2k7x0qp4m9d');
  assert.equal(requests[0].url, 'https://api.byse.sx/v2/remote-uploads');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers.Authorization, 'Bearer rem-secret-key');
  assert.deepEqual(JSON.parse(requests[0].body), { links: [{ url: 'https://files.example.test/ep01.mkv' }] });

  await assert.rejects(
    () => submitByseRemoteUpload('rem-secret-key', 'https://files.example.test/full.mkv', {
      fetchImpl: async () => makeJsonResponse({
        data: [{ url: 'https://files.example.test/full.mkv', state: 'refused', error: { code: 'no_space', message: 'Not enough space' } }]
      }, 201)
    }),
    (err) => err.storageFull === true && err.accountError === true && err.remoteErrorCode === 'storageFull'
  );

  let statusPollCount = 0;
  const details = [];
  const polled = await pollByseRemoteUpload({ id: 'b1', apiKey: 'rem-secret-key' }, 'u2k7x0qp4m9d', {
    pollIntervalMs: 10,
    maxWaitMs: 5000,
    onDetail: (d) => details.push(d),
    fetchImpl: async (url, init) => {
      const target = String(url);
      assert.equal(init.headers.Authorization, 'Bearer rem-secret-key');
      assert.equal(target.includes('rem-secret-key'), false);
      if (target === 'https://api.byse.sx/v2/remote-uploads/u2k7x0qp4m9d') {
        statusPollCount += 1;
        if (statusPollCount === 1) {
          return makeJsonResponse({ data: { code: 'u2k7x0qp4m9d', state: 'running', progress: 42 } });
        }
        return makeJsonResponse({ data: { code: 'u2k7x0qp4m9d', state: 'done', progress: 100 } });
      }
      if (target === 'https://api.byse.sx/v2/files/u2k7x0qp4m9d') {
        return makeJsonResponse({
          data: {
            code: 'u2k7x0qp4m9d',
            title: 'ep01',
            file_name: 'ep01.mkv',
            status: 'processing',
            length_seconds: 1200,
            watch_url: 'https://bysezejataos.com/d/u2k7x0qp4m9d',
            embed_url: 'https://bysezejataos.com/e/u2k7x0qp4m9d'
          }
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    }
  });
  assert.deepEqual(polled, {
    file_code: 'u2k7x0qp4m9d',
    download_url: 'https://byse.sx/d/u2k7x0qp4m9d',
    embed_url: 'https://byse.sx/e/u2k7x0qp4m9d'
  });
  assert.doesNotThrow(() => assertUploadConfirmation(polled, 'byse.sx'));
  assert.equal(details.some((d) => d.progress === 42), true);

  let deletedUrl = null;
  let deletedMethod = null;
  await assert.rejects(
    () => pollByseRemoteUpload('rem-secret-key', 'failcode1234', {
      pollIntervalMs: 10,
      maxWaitMs: 2000,
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (init.method === 'DELETE') {
          deletedUrl = target;
          deletedMethod = init.method;
          return makeJsonResponse({ data: { deleted: ['failcode1234'] } });
        }
        return makeJsonResponse({
          data: { code: 'failcode1234', state: 'failed', reason: 'no_space', message: 'No disk space' }
        });
      }
    }),
    (err) => err.storageFull === true && err.accountError === true
  );
  assert.equal(deletedMethod, 'DELETE');
  assert.equal(deletedUrl, 'https://api.byse.sx/v2/remote-uploads/failcode1234');

  const removed = await removeByseRemoteQueueItem('rem-secret-key', 'delcode12345', {
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.byse.sx/v2/remote-uploads/delcode12345');
      assert.equal(init.method, 'DELETE');
      assert.equal(init.headers.Authorization, 'Bearer rem-secret-key');
      return makeJsonResponse({ data: { deleted: ['delcode12345'] } });
    }
  });
  assert.equal(removed, true);

  const missingInfo = await fetchByseFileInfo('rem-secret-key', 'missing12345', {
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.byse.sx/v2/files/missing12345');
      assert.equal(init.headers.Authorization, 'Bearer rem-secret-key');
      return makeJsonResponse({ error: { code: 'file_not_found', message: 'Not found' } }, 404);
    }
  });
  assert.equal(missingInfo.exists, false);
  assert.equal(missingInfo.status, 404);
});

test('Byse API v2 direct upload sends chunked parts in parallel with MKV void patches, retries failed part, polls state_url, and cancels on abort', async (t) => {
  t.after(() => shutdownUploadWorkerPool());
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-byse-v2-up-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const rawMkv = buildSyntheticMkvWithAttachments(70 * 1024);
  const filePath = path.join(tmpDir, 'Show.S01E01.mkv');
  await fsp.writeFile(filePath, rawMkv);
  const expectedPatches = await findAttachmentVoidPatches(filePath);
  assert.ok(expectedPatches.length >= 1);
  const expectedPatchedBuffer = applyPatches(rawMkv, 0, expectedPatches);

  const partSize = 32 * 1024;
  const totalParts = Math.ceil(rawMkv.length / partSize);
  const receivedParts = new Map();
  let startAuthHeader = '';
  let partSawAuthHeader = false;
  let part1Failures = 0;
  let statePolls = 0;
  let listAuthHeader = '';
  let listQuery = '';
  let serverPort = 0;

  const mockServer = createServer((req, res) => {
    const parsed = new URL(req.url, `http://127.0.0.1:${serverPort}`);
    if (req.method === 'POST' && parsed.pathname === '/v2/uploads') {
      startAuthHeader = String(req.headers.authorization || '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(body.file_name, 'Show.S01E01.mkv');
        assert.equal(body.size_bytes, rawMkv.length);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            id: 'up-v2-1',
            part_size: partSize,
            parts: totalParts,
            parts_at_once: 4,
            part_url: `http://127.0.0.1:${serverPort}/up/part?u=up-v2-1&n={n}`,
            state_url: `http://127.0.0.1:${serverPort}/up/state?u=up-v2-1`,
            cancel_url: `http://127.0.0.1:${serverPort}/up/cancel?u=up-v2-1`,
            expires_at: '2026-12-30T12:00:00Z'
          }
        }));
      });
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/up/part') {
      if (req.headers.authorization) partSawAuthHeader = true;
      const n = Number(parsed.searchParams.get('n'));
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (n === 1 && part1Failures === 0) {
          part1Failures += 1;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'server_error', message: 'Temporary' } }));
          return;
        }
        receivedParts.set(n, Buffer.concat(chunks));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/up/state') {
      statePolls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (statePolls === 1) {
        res.end(JSON.stringify({ state: 'receiving', parts: totalParts, received: [[0, totalParts - 1]] }));
      } else {
        res.end(JSON.stringify({ state: 'done', file_code: 'v2code123456' }));
      }
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v2/files') {
      listAuthHeader = String(req.headers.authorization || '');
      listQuery = parsed.search;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [{ code: 'listed123456', title: 'Existing', file_name: 'Existing.mkv' }],
        next_cursor: null
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  serverPort = await mockServer.listen();
  t.after(() => mockServer.close());

  const origFetch = global.fetch;
  t.after(() => { global.fetch = origFetch; });
  global.fetch = (url, init) => {
    const rewritten = String(url).replace('https://api.byse.sx', `http://127.0.0.1:${serverPort}`);
    return origFetch(rewritten, init);
  };

  const isolated = loadHostersWithRewrite((u) => u.replace('https://api.byse.sx', `http://127.0.0.1:${serverPort}`));
  isolated.__test.BYSE_V2_CONFIG.partRetryBaseDelayMs = 5;
  isolated.__test.BYSE_V2_CONFIG.statePollIntervalMs = 5;

  const baseline = await isolated.prefetchBaseline('byse.sx', 'byse-upload-secret');
  assert.equal(listAuthHeader, 'Bearer byse-upload-secret');
  assert.equal(listQuery, '?limit=100');
  assert.equal(baseline.has('listed123456'), true);

  let maxProgress = 0;
  const result = await isolated.uploadFile(
    'byse.sx',
    filePath,
    'byse-upload-secret',
    (sent, total) => {
      assert.equal(total, rawMkv.length);
      assert.ok(sent >= maxProgress);
      maxProgress = sent;
    },
    null,
    null,
    { byseBaseline: baseline }
  );

  assert.equal(startAuthHeader, 'Bearer byse-upload-secret');
  assert.equal(partSawAuthHeader, false);
  assert.equal(part1Failures, 1);
  assert.equal(receivedParts.size, totalParts);
  const assembled = Buffer.concat(Array.from({ length: totalParts }, (_, i) => receivedParts.get(i)));
  assert.deepEqual(assembled, expectedPatchedBuffer);
  assert.equal(maxProgress, rawMkv.length);
  assert.deepEqual(result, {
    download_url: 'https://byse.sx/d/v2code123456',
    embed_url: 'https://byse.sx/e/v2code123456',
    file_code: 'v2code123456'
  });
  assert.doesNotThrow(() => assertUploadConfirmation(result, 'byse.sx'));
  assert.equal(baseline.has('v2code123456'), true);
});

test('Byse API v2 upload classifies no_space, file_too_big, state failed reasons, and calls cancel_url on abort', async (t) => {
  t.after(() => shutdownUploadWorkerPool());
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-byse-v2-err-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, 'Clip.mkv');
  await fsp.writeFile(filePath, Buffer.alloc(64 * 1024, 0x33));

  let mode = 'no_space';
  let cancelMethods = [];
  let serverPort = 0;

  const mockServer = createServer((req, res) => {
    const parsed = new URL(req.url, `http://127.0.0.1:${serverPort}`);
    if (req.method === 'POST' && parsed.pathname === '/v2/uploads') {
      req.resume();
      req.on('end', () => {
        if (mode === 'no_space') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'no_space', message: 'The file does not fit into the storage of your account.' } }));
          return;
        }
        if (mode === 'file_too_big') {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'file_too_big', message: 'Too large' } }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            id: `up-${mode}`,
            part_size: 32 * 1024,
            parts: 2,
            parts_at_once: 2,
            part_url: `http://127.0.0.1:${serverPort}/up/part?u=${mode}&n={n}`,
            state_url: `http://127.0.0.1:${serverPort}/up/state?u=${mode}`,
            cancel_url: `http://127.0.0.1:${serverPort}/up/cancel?u=${mode}`
          }
        }));
      });
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/up/part') {
      if (mode === 'abort') {
        req.resume();
        return;
      }
      req.resume();
      req.on('end', () => {
        if (mode === 'state_not_video') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'closed' }));
          return;
        }
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/up/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'state_space') {
        res.end(JSON.stringify({ state: 'failed', error: 'space' }));
      } else {
        res.end(JSON.stringify({ state: 'failed', error: 'not_video' }));
      }
      return;
    }
    if (parsed.pathname === '/up/cancel') {
      cancelMethods.push(req.method);
      if (req.method === 'POST') {
        res.writeHead(405, { Allow: 'DELETE', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: 'Use DELETE' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  serverPort = await mockServer.listen();
  t.after(() => mockServer.close());

  const origFetch = global.fetch;
  t.after(() => { global.fetch = origFetch; });
  global.fetch = (url, init) => {
    const rewritten = String(url).replace('https://api.byse.sx', `http://127.0.0.1:${serverPort}`);
    return origFetch(rewritten, init);
  };

  const isolated = loadHostersWithRewrite((u) => u.replace('https://api.byse.sx', `http://127.0.0.1:${serverPort}`));
  isolated.__test.BYSE_V2_CONFIG.partRetryBaseDelayMs = 5;
  isolated.__test.BYSE_V2_CONFIG.statePollIntervalMs = 5;

  mode = 'no_space';
  await assert.rejects(
    () => isolated.uploadFile('byse.sx', filePath, 'secret-key', null, null, null, { byseBaseline: new Set() }),
    (err) => err.storageFull === true && err.accountError === true
  );

  mode = 'file_too_big';
  await assert.rejects(
    () => isolated.uploadFile('byse.sx', filePath, 'secret-key', null, null, null, { byseBaseline: new Set() }),
    (err) => err.fileRejected === true && err.accountError !== true
  );

  mode = 'state_not_video';
  await assert.rejects(
    () => isolated.uploadFile('byse.sx', filePath, 'secret-key', null, null, null, { byseBaseline: new Set() }),
    (err) => err.fileRejected === true && err.suspectReject === true
  );

  mode = 'state_space';
  await assert.rejects(
    () => isolated.uploadFile('byse.sx', filePath, 'secret-key', null, null, null, { byseBaseline: new Set() }),
    (err) => err.storageFull === true && err.accountError === true
  );

  mode = 'abort';
  cancelMethods = [];
  const ctrl = new AbortController();
  const abortPromise = isolated.uploadFile('byse.sx', filePath, 'secret-key', null, ctrl.signal, null, { byseBaseline: new Set() });
  setTimeout(() => ctrl.abort(), 50);
  await assert.rejects(() => abortPromise, (err) => err && err.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(cancelMethods, ['POST', 'DELETE']);
  await fsp.unlink(filePath);
  assert.equal(fs.existsSync(filePath), false);
});
