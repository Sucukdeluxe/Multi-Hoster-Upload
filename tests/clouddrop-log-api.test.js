'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { request: undiciRequest } = require('undici');

const { ClouddropLogApi, CloudLogError } = require('../lib/clouddrop-log-api');
const { CloudLogSync } = require('../lib/cloud-log-sync');

const VALID_API_KEY = `cd_${'0123456789abcdef'.repeat(2)}`;

async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      method: req.method,
      path: parsed.pathname,
      search: parsed.search,
      headers: { ...req.headers }
    });
    try {
      await handler(req, res, parsed);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const routedRequest = (targetUrl, options) => {
    const parsed = new URL(targetUrl);
    const routePath = parsed.hostname === 'clouddrop.cc'
      ? `${parsed.pathname}${parsed.search}`
      : `/__ipify${parsed.search}`;
    return undiciRequest(`${baseUrl}${routePath}`, options);
  };
  return {
    requests,
    routedRequest,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    })
  };
}

test('identify calls GET /api/cloud/me with Bearer API key and returns account metadata and IP folder', async t => {
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === '/api/cloud/me') {
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, `Bearer ${VALID_API_KEY}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'usr_abc123',
        userId: 'usr_abc123',
        username: 'demo-user',
        targetFolderId: null
      }));
      return;
    }
    if (url.pathname === '/__ipify') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '203.0.113.42' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  t.after(() => mock.close());

  const api = new ClouddropLogApi(VALID_API_KEY, { request: mock.routedRequest });
  const identity = await api.identify();

  assert.deepEqual(identity, {
    accountId: 'usr_abc123',
    ip: '203.0.113.42',
    folderName: '203.0.113.42',
    username: 'demo-user',
    targetFolderId: null
  });
  assert.equal(mock.requests.some(entry => entry.path === '/api/cloud/upload-token'), false);
  assert.equal(mock.requests[0].path, '/api/cloud/me');
});

test('identify falls back to userId when id is absent', async t => {
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === '/api/cloud/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: '',
        userId: 'user-fallback_99',
        targetFolderId: null
      }));
      return;
    }
    if (url.pathname === '/__ipify') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '198.51.100.7' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mock.close());

  const api = new ClouddropLogApi(VALID_API_KEY, { request: mock.routedRequest });
  const identity = await api.identify();

  assert.equal(identity.accountId, 'user-fallback_99');
  assert.equal(identity.username, '');
  assert.equal(identity.targetFolderId, null);
  assert.equal(identity.ip, '198.51.100.7');
  assert.equal(identity.folderName, '198.51.100.7');
});

test('identify rejects folder-bound API keys with UNRESTRICTED_KEY_REQUIRED', async t => {
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === '/api/cloud/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'usr_bound',
        userId: 'usr_bound',
        username: 'bound-user',
        targetFolderId: 'folder-123'
      }));
      return;
    }
    res.writeHead(500);
    res.end();
  });
  t.after(() => mock.close());

  const api = new ClouddropLogApi(VALID_API_KEY, { request: mock.routedRequest });

  await assert.rejects(
    () => api.identify(),
    error => error instanceof CloudLogError && error.code === 'UNRESTRICTED_KEY_REQUIRED' && error.status === 403
  );
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].path, '/api/cloud/me');
});

test('identify rejects HTTP 401 with INVALID_KEY and HTTP 403 with ACCESS_DENIED', async t => {
  let statusCode = 401;
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === '/api/cloud/me') {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'denied' }));
      return;
    }
    res.writeHead(500);
    res.end();
  });
  t.after(() => mock.close());

  const api = new ClouddropLogApi(VALID_API_KEY, { request: mock.routedRequest });

  await assert.rejects(
    () => api.identify(),
    error => error instanceof CloudLogError && error.code === 'INVALID_KEY' && error.status === 401
  );

  statusCode = 403;
  await assert.rejects(
    () => api.identify(),
    error => error instanceof CloudLogError && error.code === 'ACCESS_DENIED' && error.status === 403
  );
});

test('identify rejects malformed API key format and malformed account IDs', async t => {
  const payloads = [
    { id: '', userId: '', targetFolderId: null },
    { id: '../escape', targetFolderId: null },
    { id: 'a'.repeat(101), targetFolderId: null },
    { id: { nested: true }, targetFolderId: null },
    {}
  ];
  let index = 0;
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === '/api/cloud/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payloads[index++]));
      return;
    }
    res.writeHead(500);
    res.end();
  });
  t.after(() => mock.close());

  const malformedKeyApi = new ClouddropLogApi('not-a-valid-key', { request: mock.routedRequest });
  await assert.rejects(
    () => malformedKeyApi.identify(),
    error => error instanceof CloudLogError && error.code === 'INVALID_KEY'
  );
  assert.equal(mock.requests.length, 0);

  const api = new ClouddropLogApi(VALID_API_KEY, { request: mock.routedRequest });
  for (let i = 0; i < payloads.length; i++) {
    await assert.rejects(
      () => api.identify(),
      error => error instanceof CloudLogError && error.code === 'INVALID_RESPONSE'
    );
  }
  assert.equal(mock.requests.length, payloads.length);
});

test('CloudLogSync configure succeeds via /api/cloud/me and blocks retries on folder-bound key', async t => {
  const emptyRevision = createHash('sha256').update('').digest('hex');
  let targetFolderId = null;
  let createdName = '';
  const mock = await startMockServer(async (req, res, url) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;

    if (url.pathname === '/api/cloud/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'usr_sync1', userId: 'usr_sync1', username: 'syncer', targetFolderId }));
      return;
    }
    if (url.pathname === '/__ipify') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '203.0.113.88' }));
      return;
    }
    if (url.pathname === '/api/cloud/folders') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'fld_ip88', name: '203.0.113.88', parentId: null }]));
      return;
    }
    if (url.pathname === '/api/cloud/create-file') {
      createdName = body.name;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'file_probe1', filename: createdName }));
      return;
    }
    if (url.pathname === '/api/cloud/check-duplicate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ exists: true, existingId: 'file_probe1' }));
      return;
    }
    if (url.pathname === '/api/cloud/files/file_probe1/content' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: '', revision: emptyRevision, writable: true }));
      return;
    }
    if (url.pathname === '/api/cloud/files/file_probe1/content' && req.method === 'PUT') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, size: 0 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-cloudlog-test-'));
  let storedSettings = { enabled: false, apiKey: '', accountId: '', ip: '', folderId: '' };
  const sync = new CloudLogSync({
    directory: tmpDir,
    loadSettings: () => storedSettings,
    saveSettings: async next => { storedSettings = { ...next }; },
    apiFactory: key => new ClouddropLogApi(key, { request: mock.routedRequest })
  });
  t.after(async () => {
    await sync.close();
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const status = await sync.configure({ apiKey: VALID_API_KEY, enabled: true });
  assert.equal(status.phase, 'ready');
  assert.equal(status.errorCode, '');
  assert.equal(status.ip, '203.0.113.88');
  assert.equal(storedSettings.accountId, 'usr_sync1');
  assert.equal(storedSettings.folderId, 'fld_ip88');
  assert.equal(mock.requests.some(entry => entry.path === '/api/cloud/upload-token'), false);

  targetFolderId = 'folder-bound-1';
  await assert.rejects(
    () => sync.configure({ apiKey: VALID_API_KEY, enabled: true }),
    error => error instanceof CloudLogError && error.code === 'UNRESTRICTED_KEY_REQUIRED'
  );
  assert.equal(sync.phase, 'error');
  assert.equal(sync.errorCode, 'UNRESTRICTED_KEY_REQUIRED');
  assert.equal(sync.retryBlocked, true);
});
