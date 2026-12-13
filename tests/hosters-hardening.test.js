'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { MockAgent, request: realUndiciRequest } = require('undici');

const hosters = require('../lib/hosters');
const VoeUploader = require('../lib/voe-upload');
const { extractVoeApiKeyFromHtml } = require('../lib/voe-remote-upload');
const VidmolyUploader = require('../lib/vidmoly-upload');
const DoodstreamUploader = require('../lib/doodstream-upload');
const UploadManager = require('../lib/upload-manager');
const ClouddropUploader = require('../lib/clouddrop-upload');
const { uploadViaLease, shutdownLeasePool } = require('../lib/clouddrop-lease');
const { e64 } = require('../lib/clouddrop-lease-crypto');
const { createDoodstreamOtpCoordinator } = require('../lib/account-auth');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('../lib/http-error-utils');

function makeFetchResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) || null,
      getSetCookie: () => {
        const raw = map.get('set-cookie');
        if (!raw) return [];
        return Array.isArray(raw) ? raw : [raw];
      }
    },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    }
  };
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

function loadHostersWithUrlRewrite(rewriteUrl) {
  const hostersPath = require.resolve('../lib/hosters');
  const originalLoad = Module._load;
  const cached = require.cache[hostersPath];
  delete require.cache[hostersPath];
  Module._load = function mockedLoad(requestName, parent, isMain) {
    if (requestName === 'undici') {
      const actual = originalLoad.call(this, requestName, parent, isMain);
      return {
        ...actual,
        request: (url, opts) => realUndiciRequest(rewriteUrl(String(url)), opts)
      };
    }
    return originalLoad.call(this, requestName, parent, isMain);
  };
  try {
    return require(hostersPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[hostersPath] = cached;
    else delete require.cache[hostersPath];
  }
}

function loadClouddropLeaseWithFakeWorker(createFakeWorker) {
  const leasePath = require.resolve('../lib/clouddrop-lease');
  const originalLoad = Module._load;
  const cached = require.cache[leasePath];
  delete require.cache[leasePath];
  Module._load = function mockedLoad(requestName, parent, isMain) {
    if (requestName === 'node:worker_threads' || requestName === 'worker_threads') {
      const actual = originalLoad.call(this, requestName, parent, isMain);
      return {
        ...actual,
        Worker: class FakeWorker extends EventEmitter {
          constructor(scriptPath) {
            super();
            this._impl = createFakeWorker(this, scriptPath);
          }
          postMessage(msg, transfer) {
            this._impl.postMessage(msg, transfer);
          }
          unref() {}
          terminate() {
            if (typeof this._impl.terminate === 'function') return this._impl.terminate();
            return Promise.resolve(0);
          }
        }
      };
    }
    return originalLoad.call(this, requestName, parent, isMain);
  };
  try {
    return require(leasePath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[leasePath] = cached;
    else delete require.cache[leasePath];
  }
}

test('hosters.extractUploadServerUrl rejects bare OK/wildcards and getUploadServer never leaks API key to https://ok/', async (t) => {
  const {
    extractUploadServerUrl,
    getUploadServer,
    LAST_UPLOAD_SERVERS,
    SERVER_LOOKUP_RETRY
  } = hosters.__test;

  const rejectedPayloads = [
    { result: 'OK' },
    { result: 'ok' },
    { status: 200, msg: 'OK', result: 'OK' },
    { result: '*' },
    { result: 'https://ok/' },
    { result: 'http://ok/upload' },
    { result: 'localhost/upload' },
    { result: 'javascript:alert(1)' },
    { result: 'ftp://upload.example.com/put' },
    { result: '[object Object]' },
    { result: 'upload.example.com/with space' },
    { result: 'https://upload.example.com/bad\r\nheader' },
    { result: '.leading.dot/upload' },
    { result: 'bad..host.com/upload' },
    { result: '' },
    null
  ];

  for (const payload of rejectedPayloads) {
    assert.equal(extractUploadServerUrl(payload, 'https://api.byse.sx'), null);
  }

  assert.equal(
    extractUploadServerUrl({ result: 'https://s01.byse.sx/upload/01' }, 'https://api.byse.sx'),
    'https://s01.byse.sx/upload/01'
  );
  assert.equal(
    extractUploadServerUrl({ result: '//cdn.doodapi.co/upload/02' }, 'https://doodapi.co'),
    'https://cdn.doodapi.co/upload/02'
  );
  assert.equal(
    extractUploadServerUrl({ result: '/upload/03' }, 'https://api.byse.sx'),
    'https://api.byse.sx/upload/03'
  );
  assert.equal(
    extractUploadServerUrl({ result: 'node1.voe.sx/upload' }, 'https://voe.sx'),
    'https://node1.voe.sx/upload'
  );
  assert.equal(
    extractUploadServerUrl({ result: { upload_url: 'OK', server: 'https://s02.byse.sx/up' } }, 'https://api.byse.sx'),
    'https://s02.byse.sx/up'
  );

  const originalFetch = global.fetch;
  const prevAttempts = SERVER_LOOKUP_RETRY.attempts;
  const prevDelay = SERVER_LOOKUP_RETRY.delayMs;
  const secretKey = 'SECRET_BYSE_API_KEY_987654';
  const requestedUrls = [];

  SERVER_LOOKUP_RETRY.attempts = 1;
  SERVER_LOOKUP_RETRY.delayMs = 1;
  LAST_UPLOAD_SERVERS.delete('byse.sx');

  t.after(() => {
    global.fetch = originalFetch;
    SERVER_LOOKUP_RETRY.attempts = prevAttempts;
    SERVER_LOOKUP_RETRY.delayMs = prevDelay;
    LAST_UPLOAD_SERVERS.delete('byse.sx');
  });

  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    return makeFetchResponse({ status: 200, msg: 'OK', result: 'OK' }, 200);
  };

  await assert.rejects(
    () => getUploadServer('byse.sx', hosters.HOSTER_CONFIGS['byse.sx'], secretKey),
    (err) => {
      assert.equal(err.hosterTransient, true);
      assert.equal(String(err.message).includes(secretKey), false);
      return true;
    }
  );
  assert.equal(requestedUrls.some((u) => u.toLowerCase().includes('https://ok')), false);
});

test('hosters title normalization matches German umlauts, eszett, and HTML entities across hosters', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-title-norm-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const localName = "Straße & Größe - Max's Über-Äpfel.mkv";
  const filePath = path.join(tmpDir, localName);
  await fsp.writeFile(filePath, Buffer.from('0123456789abcdef'));

  let listVariant = 0;
  const mockServer = createTrackedHttpServer((req, res) => {
    if (req.url.startsWith('/upload')) {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 200, msg: 'OK' }));
      });
      return;
    }
    if (req.url.startsWith('/file/list')) {
      listVariant += 1;
      const serverTitle = listVariant === 1
        ? 'Strasse &amp; Groesse - Max&#39;s Ueber-Aepfel'
        : 'Strasse &amp; Gr&#246;sse - Max&#39;s Uber-Apfel.mkv';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        files: [
          { file_code: 'baseline01', title: serverTitle },
          { file_code: `matched00${listVariant}`, title: serverTitle }
        ]
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => makeFetchResponse({ status: 200, result: `http://127.0.0.1:${port}/upload` }, 200);

  const isolatedHosters = loadHostersWithUrlRewrite((rawUrl) => {
    if (rawUrl.startsWith('https://api.byse.sx/')) {
      return rawUrl.replace('https://api.byse.sx', `http://127.0.0.1:${port}`);
    }
    return rawUrl;
  });

  const res1 = await isolatedHosters.uploadFile(
    'byse.sx',
    filePath,
    'byse-key-norm-1',
    null,
    null,
    null,
    { byseBaseline: new Set(['baseline01']) }
  );
  assert.equal(res1.file_code, 'matched001');
  assert.equal(res1.download_url, 'https://byse.sx/d/matched001');

  const res2 = await isolatedHosters.uploadFile(
    'byse.sx',
    filePath,
    'byse-key-norm-2',
    null,
    null,
    null,
    { byseBaseline: new Set(['baseline01']) }
  );
  assert.equal(res2.file_code, 'matched002');

  const voe = new VoeUploader();
  assert.equal(
    voe._normalizeTitle("Straße & Größe - Max's Über-Äpfel.mkv"),
    voe._normalizeTitle('Strasse &amp; Gr&#246;sse - Max&#39;s Uber-Apfel.mp4')
  );

  const vidmoly = new VidmolyUploader();
  assert.equal(
    vidmoly._normalizeTitle("Straße & Größe - Max's Über-Äpfel.mkv"),
    vidmoly._normalizeTitle('Strasse &amp; Grosse - Max&#39;s Uber-Apfel')
  );
});

test('hosters err.diagnostic.uploadUrl strips ?key=<apiKey> secret query parameter', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-diag-redact-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const filePath = path.join(tmpDir, 'clip.mkv');
  await fsp.writeFile(filePath, Buffer.from('test-video-payload'));

  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [{ status: 'Corrupt stream rejected' }] }));
    });
  });

  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
    hosters.__test.LAST_UPLOAD_SERVERS.delete('byse.sx');
  });

  const secretKey = 'SUPER_SECRET_BYSE_KEY_424242';
  global.fetch = async () => makeFetchResponse({ status: 200, result: `http://127.0.0.1:${port}/upload/node7` }, 200);

  await assert.rejects(
    () => hosters.uploadFile('byse.sx', filePath, secretKey, null, null, null, { byseBaseline: new Set() }),
    (err) => {
      assert.ok(err.diagnostic);
      assert.equal(err.diagnostic.uploadUrl, `http://127.0.0.1:${port}/upload/node7`);
      assert.equal(err.diagnostic.uploadUrl.includes('?key='), false);
      assert.equal(err.diagnostic.uploadUrl.includes(secretKey), false);
      assert.equal(err.message.includes(secretKey), false);
      return true;
    }
  );
});

test('hosters aborting an active multipart upload closes FileHandle immediately for zero-EBUSY Windows unlink', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-abort-fd-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const filePath = path.join(tmpDir, 'large-abort.bin');
  await fsp.writeFile(filePath, Buffer.alloc(4 * 1024 * 1024, 0x41));

  let resolveChunkOneSent;
  const chunkOneSent = new Promise((resolve) => { resolveChunkOneSent = resolve; });
  let consumeCalls = 0;

  const mockServer = createTrackedHttpServer((req) => {
    req.resume();
  });

  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
    hosters.__test.LAST_UPLOAD_SERVERS.delete('byse.sx');
  });
  global.fetch = async () => makeFetchResponse({ status: 200, result: `http://127.0.0.1:${port}/slow-upload` }, 200);

  const controller = new AbortController();
  const slowThrottle = {
    async consume(_bytes, signal) {
      consumeCalls += 1;
      if (consumeCalls === 1) return;
      resolveChunkOneSent();
      await new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        const timer = setTimeout(resolve, 10_000);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  };

  let progressBytes = 0;
  const uploadPromise = hosters.uploadFile(
    'byse.sx',
    filePath,
    'abort-test-key-12345',
    (bytes) => { progressBytes = bytes; },
    controller.signal,
    slowThrottle,
    { byseBaseline: new Set() }
  );

  await chunkOneSent;
  assert.ok(progressBytes >= 1024 * 1024);
  controller.abort();

  await assert.rejects(
    () => uploadPromise,
    (err) => err && err.name === 'AbortError'
  );

  await fsp.unlink(filePath);
  assert.equal(fs.existsSync(filePath), false);
});

test('extractVoeApiKeyFromHtml ignores Laravel CSRF _token and extracts genuine API key', () => {
  const csrfOnlyHtml = `
    <form method="POST" action="/settings">
      <label>API Key Settings</label>
      <input type="hidden" name="_token" value="LaravelCsrfToken1234567890ABCDEF1234567890">
      <input type="hidden" name="csrf_token" value="SecondCsrfToken1234567890ABCDEF1234567890">
      <input type="hidden" name="session_nonce" value="HiddenNonApiValue1234567890ABCDEF12345678">
      <button type="submit">Generate</button>
    </form>
  `;
  assert.equal(extractVoeApiKeyFromHtml(csrfOnlyHtml), null);

  const csrfPlusRealKeyHtml = `
    <form method="POST" action="/settings">
      <label for="api_key">API Key</label>
      <input type="hidden" name="_token" value="LaravelCsrfToken1234567890ABCDEF1234567890">
      <input type="text" id="api_key" name="api_key" value="RealVoeApiKey_9876543210ABCDEF" readonly>
    </form>
  `;
  assert.equal(extractVoeApiKeyFromHtml(csrfPlusRealKeyHtml), 'RealVoeApiKey_9876543210ABCDEF');

  const codeTagHtml = `
    <section>
      <h3>Your API Key</h3>
      <input type="hidden" name="_token" value="LaravelCsrfToken1234567890ABCDEF1234567890">
      <code>VoeCodeBlockKey_1122334455667788</code>
    </section>
  `;
  assert.equal(extractVoeApiKeyFromHtml(codeTagHtml), 'VoeCodeBlockKey_1122334455667788');
});

test('VoeUploader classifies non-2xx HTTP 503, 507, 401, and 413 responses cleanly', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-http-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const filePath = path.join(tmpDir, 'sample.mp4');
  await fsp.writeFile(filePath, Buffer.from('mp4-sample-content'));

  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      if (req.url === '/status-503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Service temporarily unavailable' }));
      } else if (req.url === '/status-507') {
        res.writeHead(507, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Insufficient Storage' }));
      } else if (req.url === '/status-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized session' }));
      } else if (req.url === '/status-413') {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload Too Large' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const runForPath = async (route) => {
    const uploader = new VoeUploader({ cookies: [['voe_session', 'sess-1']] });
    uploader._captureFileCodes = async () => new Set();
    uploader._getUploadParams = async () => ({ csrfToken: 'csrf-tok', storage: null });
    uploader._getDeliveryNode = async () => ({
      uploadServer: `http://127.0.0.1:${port}${route}`,
      sessionId: 'sess-1'
    });
    return uploader.upload(filePath);
  };

  await assert.rejects(() => runForPath('/status-503'), (err) => {
    assert.equal(err.transientNetwork, true);
    assert.notEqual(err.accountError, true);
    assert.notEqual(err.storageFull, true);
    assert.notEqual(err.fileRejected, true);
    return true;
  });

  await assert.rejects(() => runForPath('/status-507'), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    return true;
  });

  await assert.rejects(() => runForPath('/status-401'), (err) => {
    assert.equal(err.accountError, true);
    assert.notEqual(err.storageFull, true);
    assert.notEqual(err.transientNetwork, true);
    return true;
  });

  await assert.rejects(() => runForPath('/status-413'), (err) => {
    assert.equal(err.fileRejected, true);
    assert.notEqual(err.accountError, true);
    assert.notEqual(err.transientNetwork, true);
    return true;
  });
});

test('VidmolyUploader._resolveUploadedFileFromVmApi excludes baselineCodes and cloneSession isolates cookies', async () => {
  const uploader = new VidmolyUploader({
    cookies: new Map([['vidmoly_session', 'sess-orig-1'], ['csrf_token', 'tok-orig']]),
    csrfToken: 'tok-orig',
    userId: '777',
    _credentials: { username: 'alice', password: 'secret' }
  });
  uploader._sleep = async () => {};

  const cloned = uploader.cloneSession();
  assert.notEqual(cloned.cookies, uploader.cookies);
  assert.equal(cloned.cookies.get('vidmoly_session'), 'sess-orig-1');
  assert.equal(cloned.csrfToken, 'tok-orig');
  assert.equal(cloned.userId, '777');

  cloned.cookies.set('vidmoly_session', 'sess-mutated');
  cloned.cookies.set('isolated_only', 'yes');
  cloned._credentials.username = 'bob';
  assert.equal(uploader.cookies.get('vidmoly_session'), 'sess-orig-1');
  assert.equal(uploader.cookies.has('isolated_only'), false);
  assert.equal(uploader._credentials.username, 'alice');

  uploader._fetchVmList = async () => [
    { file_code: 'existing1234', full_title: 'Season 01 Episode 05' }
  ];
  const baselineOnly = await uploader._resolveUploadedFileFromVmApi(
    'Season 01 Episode 05.mkv',
    new Set(['existing1234'])
  );
  assert.equal(baselineOnly, null);

  const withoutBaseline = await uploader._resolveUploadedFileFromVmApi('Season 01 Episode 05.mkv', null);
  assert.equal(withoutBaseline, null);

  uploader._fetchVmList = async () => [
    { file_code: 'existing1234', full_title: 'Season 01 Episode 05' },
    { file_code: 'freshcode999', full_title: 'Season 01 Episode 05' }
  ];
  const resolved = await uploader._resolveUploadedFileFromVmApi(
    'Season 01 Episode 05.mkv',
    new Set(['existing1234'])
  );
  assert.deepEqual(resolved, {
    download_url: 'https://vidmoly.me/w/freshcode999',
    embed_url: 'https://vidmoly.me/embed-freshcode999.html',
    file_code: 'freshcode999'
  });
});

test('ClouddropUploader.waitForJob fails immediately on HTTP 401 and 404 without 24h polling', async (t) => {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  t.after(() => mockAgent.close());

  const pool = mockAgent.get('https://clouddrop.cc');
  let requests401 = 0;
  let requests404 = 0;

  pool.intercept({ path: '/api/cloud/upload/jobs/job-unauth', method: 'GET' }).reply(() => {
    requests401 += 1;
    return {
      statusCode: 401,
      data: JSON.stringify({ error: 'Invalid API key' }),
      responseOptions: { headers: { 'content-type': 'application/json' } }
    };
  });

  pool.intercept({ path: '/api/cloud/upload/jobs/job-missing', method: 'GET' }).reply(() => {
    requests404 += 1;
    return {
      statusCode: 404,
      data: JSON.stringify({ error: 'Job not found' }),
      responseOptions: { headers: { 'content-type': 'application/json' } }
    };
  });

  let sleepCalls = 0;
  const uploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: mockAgent,
    sleep: async () => { sleepCalls += 1; }
  });

  await assert.rejects(() => uploader.waitForJob('job-unauth'), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.accountError, true);
    return true;
  });
  assert.equal(requests401, 1);
  assert.equal(sleepCalls, 0);

  await assert.rejects(() => uploader.waitForJob('job-missing'), (err) => {
    assert.equal(err.status, 404);
    assert.equal(err.code, 'CLOUDDROP_JOB_GONE');
    assert.equal(err.expressReupload, true);
    return true;
  });
  assert.equal(requests404, 1);
  assert.equal(sleepCalls, 0);
});

test('ClouddropUploader and clouddrop-lease readFully throw on short-read EOF instead of uploading garbage', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cd-eof-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  t.after(() => shutdownLeasePool());

  const shortFile = path.join(tmpDir, 'truncated.bin');
  await fsp.writeFile(shortFile, Buffer.alloc(1024, 0x55));

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  t.after(() => mockAgent.close());

  let chunkUploads = 0;
  const chunkPool = mockAgent.get('https://upload.clouddrop.cc');
  chunkPool.intercept({ path: /\/api\/cloud\/upload\/.*/, method: 'PUT' }).reply(() => {
    chunkUploads += 1;
    return { statusCode: 200, data: '{}' };
  });

  const uploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: mockAgent,
    sleep: async () => {}
  });

  await assert.rejects(
    () => uploader._uploadChunksToOvh({ sessionId: 'sess-eof', chunkSize: 65536 }, shortFile, 131072),
    /Datei endet unerwartet/
  );
  assert.equal(chunkUploads, 0);

  let megaPosts = 0;
  const megaServer = createTrackedHttpServer((req, res) => {
    megaPosts += 1;
    req.resume();
    req.once('end', () => {
      res.writeHead(200);
      res.end('HANDLE123456');
    });
  });
  const megaPort = await megaServer.listen();
  t.after(() => megaServer.close());

  const leaseApiServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/upload/init')) {
        res.end(JSON.stringify({
          leaseId: 'lease-eof',
          partBytes: 131072,
          parts: [{ index: 0, offset: 0, size: 131072 }]
        }));
      } else if (req.url.includes('/target')) {
        res.end(JSON.stringify({
          attempt: 1,
          fileKey: e64(Buffer.alloc(32, 7)),
          uploadUrl: `http://127.0.0.1:${megaPort}/ul/eof`
        }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  const apiPort = await leaseApiServer.listen();
  t.after(() => leaseApiServer.close());

  await assert.rejects(
    () => uploadViaLease({
      apiKey: 'cd_0123456789abcdef0123456789abcdef',
      baseUrl: `http://127.0.0.1:${apiPort}`,
      userAgent: 'test-agent',
      filePath: shortFile,
      fileName: 'truncated.bin',
      fileSize: 131072,
      sleep: async () => {},
      options: { connections: 1, chunkSize: 131072, maxPartAttempts: 1 }
    }),
    /Datei endet unerwartet/
  );
  assert.equal(megaPosts, 0);
});

test('clouddrop-lease Semaphore.acquire(abortedSignal) rejects without leaking permits across subsequent uploads', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cd-sem-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  t.after(() => shutdownLeasePool());

  const fileSize = 384 * 1024;
  const filePath = path.join(tmpDir, 'two-chunks.bin');
  await fsp.writeFile(filePath, Buffer.alloc(fileSize, 0x33));

  let holdFirstChunk = true;
  let resolveFirstChunkArrived;
  const firstChunkArrived = new Promise((resolve) => { resolveFirstChunkArrived = resolve; });
  const heldResponses = [];

  const megaServer = createTrackedHttpServer((req, res) => {
    if (holdFirstChunk && req.url.endsWith('/0')) {
      heldResponses.push(res);
      resolveFirstChunkArrived();
      return;
    }
    req.resume();
    req.once('end', () => {
      res.writeHead(200);
      res.end(req.url.endsWith('/0') ? '' : 'FINAL_HANDLE_OK_123456');
    });
  });
  const megaPort = await megaServer.listen();
  t.after(() => megaServer.close());

  let leaseSeq = 0;
  const leaseApiServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/upload/init')) {
        leaseSeq += 1;
        res.end(JSON.stringify({
          leaseId: `lease-${leaseSeq}`,
          partBytes: fileSize,
          parts: [{ index: 0, offset: 0, size: fileSize }]
        }));
      } else if (req.url.includes('/target')) {
        res.end(JSON.stringify({
          attempt: 1,
          fileKey: e64(Buffer.alloc(32, 9)),
          uploadUrl: `http://127.0.0.1:${megaPort}/ul/sem`
        }));
      } else if (req.url.endsWith('/finalize')) {
        res.end(JSON.stringify({ fileId: `file-ok-${leaseSeq}` }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  const apiPort = await leaseApiServer.listen();
  t.after(() => leaseApiServer.close());

  const abortController = new AbortController();
  const abortedRun = uploadViaLease({
    apiKey: 'cd_0123456789abcdef0123456789abcdef',
    baseUrl: `http://127.0.0.1:${apiPort}`,
    userAgent: 'test-agent',
    filePath,
    fileName: 'two-chunks.bin',
    fileSize,
    signal: abortController.signal,
    sleep: async () => {},
    options: { connections: 1, chunkSize: 128 * 1024, heartbeatMs: 60_000 }
  });

  await firstChunkArrived;
  await new Promise((r) => setTimeout(r, 25));
  abortController.abort();

  await assert.rejects(() => abortedRun, (err) => err && (err.name === 'AbortError' || /abort/i.test(String(err.message))));
  for (const res of heldResponses) res.destroy();

  holdFirstChunk = false;
  const fileId = await uploadViaLease({
    apiKey: 'cd_0123456789abcdef0123456789abcdef',
    baseUrl: `http://127.0.0.1:${apiPort}`,
    userAgent: 'test-agent',
    filePath,
    fileName: 'two-chunks.bin',
    fileSize,
    sleep: async () => {},
    options: { connections: 1, chunkSize: 128 * 1024, heartbeatMs: 60_000 }
  });
  assert.equal(fileId, 'file-ok-2');
});

test('clouddrop-lease CryptoPool worker crash/exit rejects pending job instead of hanging forever', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cd-crash-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const fileSize = 128 * 1024;
  const filePath = path.join(tmpDir, 'crash-test.bin');
  await fsp.writeFile(filePath, Buffer.alloc(fileSize, 0x22));

  let spawnedWorkers = 0;
  const isolatedLease = loadClouddropLeaseWithFakeWorker((worker) => {
    spawnedWorkers += 1;
    return {
      postMessage() {
        setImmediate(() => {
          worker.emit('exit', 137);
        });
      }
    };
  });
  t.after(() => isolatedLease.shutdownLeasePool());

  const leaseApiServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/upload/init')) {
        res.end(JSON.stringify({
          leaseId: 'lease-crash',
          partBytes: fileSize,
          parts: [{ index: 0, offset: 0, size: fileSize }]
        }));
      } else if (req.url.includes('/target')) {
        res.end(JSON.stringify({
          attempt: 1,
          fileKey: e64(Buffer.alloc(32, 11)),
          uploadUrl: 'http://127.0.0.1:9/ul/never-reached'
        }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  const apiPort = await leaseApiServer.listen();
  t.after(() => leaseApiServer.close());

  const startedAt = Date.now();
  await assert.rejects(
    () => isolatedLease.uploadViaLease({
      apiKey: 'cd_0123456789abcdef0123456789abcdef',
      baseUrl: `http://127.0.0.1:${apiPort}`,
      userAgent: 'test-agent',
      filePath,
      fileName: 'crash-test.bin',
      fileSize,
      sleep: async () => {},
      options: { connections: 1, chunkSize: 128 * 1024, maxPartAttempts: 1, heartbeatMs: 60_000 }
    }),
    (err) => {
      assert.match(err.message, /Crypto-Worker unerwartet beendet \(Code 137\)/);
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );
  assert.ok(spawnedWorkers >= 1);
  assert.ok(Date.now() - startedAt < 2000);
});

test('DoodstreamOtpCoordinator sync-throw in login() does not deadlock inFlight and incoming OTP chains cleanly', async () => {
  let syncAttempts = 0;
  const syncCoordinator = createDoodstreamOtpCoordinator({
    createUploader: () => ({
      login() {
        syncAttempts += 1;
        if (syncAttempts === 1) {
          throw new Error('synchronous login failure');
        }
        return Promise.resolve();
      },
      cloneSession() {
        return { cloned: true };
      }
    })
  });

  await assert.rejects(
    () => syncCoordinator.check({ username: 'sync-user', password: 'pw' }),
    /synchronous login failure/
  );
  const recovered = await syncCoordinator.check({ username: 'sync-user', password: 'pw' });
  assert.deepEqual(recovered, { status: 'ok', message: 'Login erfolgreich' });
  assert.equal(syncAttempts, 2);

  let releaseInitialLogin;
  const initialLoginGate = new Promise((resolve) => { releaseInitialLogin = resolve; });
  let createCalls = 0;
  const loginCalls = [];

  const chainCoordinator = createDoodstreamOtpCoordinator({
    createUploader: () => {
      createCalls += 1;
      const instanceId = createCalls;
      return {
        async login(username, password, otp) {
          loginCalls.push({ instanceId, username, otp: otp || null });
          if (!otp) {
            await initialLoginGate;
            const err = new Error('OTP code sent');
            err.otpRequired = true;
            throw err;
          }
          assert.equal(otp, '654321');
        },
        cloneSession() {
          return { instanceId };
        }
      };
    }
  });

  const firstPromise = chainCoordinator.check({ username: 'otp-user', password: 'pw' });
  await new Promise((r) => setImmediate(r));
  const otpPromise = chainCoordinator.check({ username: 'otp-user', password: 'pw', otp: '654321' });
  releaseInitialLogin();

  const [firstRes, otpRes] = await Promise.all([firstPromise, otpPromise]);
  assert.equal(firstRes.status, 'otp_required');
  assert.equal(otpRes.status, 'ok');
  assert.equal(createCalls, 1);
  assert.deepEqual(loginCalls, [
    { instanceId: 1, username: 'otp-user', otp: null },
    { instanceId: 1, username: 'otp-user', otp: '654321' }
  ]);

  let releaseFirstOtp;
  const firstOtpGate = new Promise((resolve) => { releaseFirstOtp = resolve; });
  const distinctOtpCalls = [];
  const distinctCoordinator = createDoodstreamOtpCoordinator({
    createUploader: () => ({
      async login(_username, _password, otp) {
        distinctOtpCalls.push(otp || null);
        if (!otp) {
          const err = new Error('OTP code sent');
          err.otpRequired = true;
          throw err;
        }
        if (otp === '111111') {
          await firstOtpGate;
          const err = new Error('OTP code invalid');
          err.otpRequired = true;
          throw err;
        }
        assert.equal(otp, '222222');
      },
      cloneSession() {
        return { ok: true };
      }
    })
  });

  const challengeRes = await distinctCoordinator.check({ username: 'chain-user', password: 'pw' });
  assert.equal(challengeRes.status, 'otp_required');

  const otp1Promise = distinctCoordinator.check({ username: 'chain-user', password: 'pw', otp: '111111' });
  await new Promise((r) => setImmediate(r));
  const otp2Promise = distinctCoordinator.check({ username: 'chain-user', password: 'pw', otp: '222222' });
  releaseFirstOtp();

  const [otp1Res, otp2Res] = await Promise.all([otp1Promise, otp2Promise]);
  assert.equal(otp1Res.status, 'otp_required');
  assert.equal(otp2Res.status, 'ok');
  assert.deepEqual(distinctOtpCalls, [null, '111111', '222222']);
});

test('HTTP 507 sets storageFull, UploadManager._isTransientNetworkError returns false, and CF 403 HTML classifies as transientNetwork', async (t) => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  const uploadManager = new UploadManager({}, {}, {});
  const err507Prop = new Error('HTTP 507 Insufficient Storage');
  err507Prop.storageFull = true;
  assert.equal(uploadManager._isTransientNetworkError(err507Prop), false);

  const err507Status = new Error('Server error');
  err507Status.httpStatus = 507;
  assert.equal(uploadManager._isTransientNetworkError(err507Status), false);

  assert.equal(uploadManager._isTransientNetworkError(new Error('Upload failed: HTTP 507 Insufficient Storage')), false);
  assert.equal(uploadManager._isTransientNetworkError(new Error('Upload failed: HTTP 503 Service Unavailable')), true);

  global.fetch = async () => makeFetchResponse('Insufficient Storage', 507, { 'content-type': 'text/plain' });

  const dood507 = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  await assert.rejects(() => dood507._getUploadServer(), (err) => {
    assert.equal(err.httpStatus, 507);
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    assert.equal(uploadManager._isTransientNetworkError(err), false);
    return true;
  });

  const vidmoly507 = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  await assert.rejects(() => vidmoly507.getUploadParams(), (err) => {
    assert.equal(err.httpStatus, 507);
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    assert.equal(uploadManager._isTransientNetworkError(err), false);
    return true;
  });

  const cfHtml = '<!doctype html><html><head><title>Just a moment...</title></head><body>Cloudflare challenge-platform</body></html>';
  global.fetch = async () => makeFetchResponse(cfHtml, 403, {
    'content-type': 'text/html; charset=utf-8',
    'server': 'cloudflare',
    'cf-ray': '998877665544-FRA'
  });

  const doodCf = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  await assert.rejects(() => doodCf._getUploadServer(), (err) => {
    assert.equal(err.httpStatus, 403);
    assert.equal(err.transientNetwork, true);
    assert.notEqual(err.accountError, true);
    return true;
  });

  const vidmolyCf = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  await assert.rejects(() => vidmolyCf.getUploadParams(), (err) => {
    assert.equal(err.httpStatus, 403);
    assert.equal(err.transientNetwork, true);
    assert.notEqual(err.accountError, true);
    return true;
  });
});

test('clouddrop-lease rejects HTTP 200 corrupt or null JSON, clouddrop-upload preserves ENOENT, and CRLF URLs are rejected across hosters', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-v108-hosters-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  t.after(() => shutdownLeasePool());

  const sampleFile = path.join(tmpDir, 'sample.bin');
  await fsp.writeFile(sampleFile, Buffer.alloc(1024, 0x42));

  let mode = 'corrupt';
  const badJsonServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(mode === 'corrupt' ? '{not-valid-json' : 'null');
    });
  });
  const badPort = await badJsonServer.listen();
  t.after(() => badJsonServer.close());

  for (const nextMode of ['corrupt', 'null']) {
    mode = nextMode;
    await assert.rejects(
      () => uploadViaLease({
        apiKey: 'cd_0123456789abcdef0123456789abcdef',
        baseUrl: `http://127.0.0.1:${badPort}`,
        userAgent: 'test-agent',
        filePath: sampleFile,
        fileName: 'sample.bin',
        fileSize: 1024,
        sleep: async () => {},
        options: { connections: 1, chunkSize: 1024 }
      }),
      (err) => {
        assert.equal(err.status, 200);
        assert.equal(err.transientNetwork, true);
        assert.match(err.message, /Ungültige API-Antwort/);
        return true;
      }
    );
  }

  let sleepCalls = 0;
  const cdUploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    sleep: async () => { sleepCalls += 1; }
  });
  const missingFile = path.join(tmpDir, 'gone.mkv');
  await assert.rejects(
    () => cdUploader.upload(missingFile),
    (err) => {
      assert.equal(err.code, 'ENOENT');
      return true;
    }
  );
  await assert.rejects(
    () => cdUploader._uploadSimple(missingFile, 'gone.mkv', 1024),
    (err) => {
      assert.equal(err.code, 'ENOENT');
      return true;
    }
  );
  assert.equal(sleepCalls, 0);

  await assert.rejects(
    () => cdUploader._uploadExpress(
      {
        sessionId: 'sess-crlf',
        uploadBaseUrl: 'https://express.clouddrop.cc\r\nX-Injected: 1',
        uploadTicket: 'tok-1',
        chunkSize: 65536
      },
      sampleFile,
      1024
    ),
    /Ungültige Express-Upload-Adresse/
  );

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  global.fetch = async () => makeFetchResponse({
    status: 'ok',
    result: 'https://s1.dood.to/upload\r\nX-Injected: 1'
  }, 200, { 'content-type': 'application/json' });
  const doodCrlf = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  await assert.rejects(() => doodCrlf._getUploadServer(), /Ungültige Upload-Server-Adresse/);

  global.fetch = async () => makeFetchResponse({
    sess_id: 'sess-1',
    upload_url: 'https://s1.vidmoly.me/upload\r\nX-Injected: 1'
  }, 200, { 'content-type': 'application/json' });
  const vidmolyCrlf = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  await assert.rejects(() => vidmolyCrlf.getUploadParams(), /Ungültige Upload-Server-Adresse/);
});

test('HTTPParserError (code=undefined) and UND_ERR_RES_CONTENT_LENGTH_MISMATCH are transient across UploadManager and DoodstreamUploader without account rotation', async () => {
  const parserErrNoCode = new Error('Response does not match the HTTP/1.1 protocol (Missing expected CR after header value)');
  parserErrNoCode.name = 'HTTPParserError';
  parserErrNoCode[Symbol.for('undici.error.UND_ERR_HTTP_PARSER')] = true;

  const parserErrHpe = Object.assign(new Error('parse error'), { code: 'HPE_CR_EXPECTED' });
  const wrappedParserErr = new TypeError('fetch failed', { cause: parserErrNoCode });
  const clMismatchErr = Object.assign(
    new Error('Response body length does not match content-length header'),
    { name: 'ResponseContentLengthMismatchError', code: 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH' }
  );
  const prematureErr = Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });

  assert.equal(isHttpParserError(parserErrNoCode), true);
  assert.equal(isHttpParserError(parserErrHpe), true);
  assert.equal(isHttpParserError(wrappedParserErr), true);
  assert.equal(isHttpParserError(abortErr), false);
  assert.equal(isContentLengthMismatchError(clMismatchErr), true);
  assert.equal(isPrematureCloseError(prematureErr), true);

  const mgr = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 1 } },
    {},
    {
      'byse.sx': [
        { id: 'acc-1', apiKey: 'k1' },
        { id: 'acc-2', apiKey: 'k2' }
      ]
    }
  );
  assert.equal(mgr._isTransientNetworkError(parserErrNoCode), true);
  assert.equal(mgr._isTransientNetworkError(parserErrHpe), true);
  assert.equal(mgr._isTransientNetworkError(wrappedParserErr), true);
  assert.equal(mgr._isTransientNetworkError(clMismatchErr), true);
  assert.equal(mgr._isTransientNetworkError(prematureErr), true);
  assert.equal(mgr._isTransientNetworkError(abortErr), false);

  const dood = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  assert.equal(dood._isTransientLoginError(parserErrNoCode), true);
  assert.equal(dood._isTransientLoginError(clMismatchErr), true);
  assert.equal(dood._isTransientLoginError(prematureErr), true);
  assert.equal(dood._isTransientLoginError(abortErr), false);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-parser-norot-'));
  try {
    const sampleFile = path.join(tmpDir, 'clip.mkv');
    await fsp.writeFile(sampleFile, Buffer.alloc(1024, 0x33));
    mgr._sleep = async () => {};
    let rotated = false;
    mgr.on('account-failed', () => { rotated = true; });
    const attemptedAccounts = [];
    mgr._executeUpload = async (task) => {
      attemptedAccounts.push(task.accountId);
      if (attemptedAccounts.length === 1) {
        throw parserErrNoCode;
      }
      return {
        download_url: 'https://byse.sx/d/ok1',
        embed_url: 'https://byse.sx/e/ok1',
        file_code: 'ok1'
      };
    };

    let summary = null;
    mgr.once('batch-done', (s) => { summary = s; });
    await mgr.startBatch([{
      jobId: 'j-parser-1',
      file: sampleFile,
      hoster: 'byse.sx',
      accountId: 'acc-1',
      apiKey: 'k1'
    }]);

    assert.equal(rotated, false);
    assert.deepEqual(attemptedAccounts, ['acc-1', 'acc-1']);
    assert.equal(summary.succeeded, 1);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('hosters, VoeUploader, and VidmolyUploader run baseline recovery or mark transientNetwork on post-body HTTPParserError', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-hoster-bare-lf-'));
  const sampleFile = path.join(tmpDir, 'RecoveredEpisode.mkv');
  await fsp.writeFile(sampleFile, Buffer.alloc(2048, 0x77));

  const sockets = new Set();
  const rawServer = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    let headerBuf = Buffer.alloc(0);
    let headerParsed = false;
    let contentLength = 0;
    let bodyBytes = 0;
    let responded = false;

    const respondMalformed = () => {
      if (responded) return;
      responded = true;
      sock.end(
        'HTTP/1.1 200 OK\r\n' +
        'Content-Length: 16\r\n' +
        'X-Broken: bad\n' +
        '\r\n' +
        '{"status":200}\r\n'
      );
    };

    sock.on('data', (chunk) => {
      if (!headerParsed) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        headerParsed = true;
        const headerStr = headerBuf.subarray(0, idx).toString('latin1');
        const clMatch = /content-length:\s*(\d+)/i.exec(headerStr);
        contentLength = clMatch ? Number(clMatch[1]) : 0;
        bodyBytes = headerBuf.length - (idx + 4);
      } else {
        bodyBytes += chunk.length;
      }
      if (bodyBytes >= contentLength) {
        respondMalformed();
      }
    });
  });

  const port = await new Promise((resolve, reject) => {
    rawServer.once('error', reject);
    rawServer.listen(0, '127.0.0.1', () => {
      rawServer.off('error', reject);
      resolve(rawServer.address().port);
    });
  });

  const apiServer = createTrackedHttpServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (String(req.url || '').includes('/file/list')) {
      byseListCount += 1;
      if (returnMatchInList) {
        res.end(JSON.stringify({
          status: 200,
          result: { files: [{ file_code: 'byseRec1', title: 'RecoveredEpisode' }] }
        }));
        return;
      }
      res.end(JSON.stringify({ status: 200, result: { files: [] } }));
      return;
    }
    res.end(JSON.stringify({ status: 200, result: {} }));
  });
  const apiPort = await apiServer.listen();

  const originalFetch = global.fetch;
  t.after(async () => {
    global.fetch = originalFetch;
    await apiServer.close();
    for (const s of sockets) s.destroy();
    sockets.clear();
    await new Promise((r) => rawServer.close(() => r()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const rawUploadUrl = `http://127.0.0.1:${port}/upload`;

  let byseListCount = 0;
  let returnMatchInList = true;
  global.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/upload/server')) {
      return makeFetchResponse({ status: 200, result: rawUploadUrl }, 200, { 'content-type': 'application/json' });
    }
    return makeFetchResponse({ status: 200, result: {} }, 200, { 'content-type': 'application/json' });
  };

  const rewrittenHosters = loadHostersWithUrlRewrite((url) => {
    if (url.includes('/file/list')) {
      return `http://127.0.0.1:${apiPort}/file/list`;
    }
    return url;
  });
  const origByseDelay = rewrittenHosters.__test.BYSE_POLL.delayMs;
  const origByseAttempts = rewrittenHosters.__test.BYSE_POLL.attempts;
  rewrittenHosters.__test.BYSE_POLL.delayMs = 5;
  rewrittenHosters.__test.BYSE_POLL.attempts = 2;
  t.after(() => {
    rewrittenHosters.__test.BYSE_POLL.delayMs = origByseDelay;
    rewrittenHosters.__test.BYSE_POLL.attempts = origByseAttempts;
  });

  const recoveredByse = await rewrittenHosters.uploadFile('byse.sx', sampleFile, 'byse-key-1', null, null, null, {
    byseBaseline: new Set()
  });
  assert.equal(recoveredByse.file_code, 'byseRec1');
  assert.ok(byseListCount >= 1);

  returnMatchInList = false;
  await assert.rejects(
    () => rewrittenHosters.uploadFile('byse.sx', sampleFile, 'byse-key-2', null, null, null, {
      byseBaseline: new Set()
    }),
    (err) => {
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  const voe = new VoeUploader({ cookies: [['voe_sess', 's1']] });
  voe._captureFileCodes = async () => new Set(['oldVoe']);
  voe._getUploadParams = async () => ({ csrfToken: 'csrf-1', storage: null });
  voe._getDeliveryNode = async () => ({ uploadServer: rawUploadUrl, sessionId: 'sess-1' });
  let voeShouldRecover = true;
  voe._resolveUploadedFile = async () => (voeShouldRecover
    ? { file_code: 'voeRec1', download_url: 'https://voe.sx/voeRec1', embed_url: 'https://voe.sx/e/voeRec1' }
    : null);

  const recoveredVoe = await voe.upload(sampleFile);
  assert.equal(recoveredVoe.file_code, 'voeRec1');

  voeShouldRecover = false;
  await assert.rejects(
    () => voe.upload(sampleFile),
    (err) => {
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  const vm = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  vm.getUploadParams = async () => ({ uploadUrl: rawUploadUrl, params: { sess_id: 's1' }, fileFieldName: 'file' });
  vm._captureVmFileCodes = async () => new Set(['oldVm']);
  let vmShouldRecover = true;
  vm._resolveUploadedFileFromVmApi = async () => (vmShouldRecover
    ? { file_code: 'vmRec1', download_url: 'https://vidmoly.me/w/vmRec1', embed_url: 'https://vidmoly.me/embed-vmRec1.html' }
    : null);

  const recoveredVm = await vm.upload(sampleFile);
  assert.equal(recoveredVm.file_code, 'vmRec1');

  vmShouldRecover = false;
  await assert.rejects(
    () => vm.upload(sampleFile),
    (err) => {
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );
});
