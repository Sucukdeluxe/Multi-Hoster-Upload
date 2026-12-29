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
const {
  extractVoeApiKeyFromHtml,
  deriveVoeApiKey,
  clearVoeApiKeyCache,
  submitVoeRemoteUpload,
  fetchVoeFileInfo
} = require('../lib/voe-remote-upload');
const {
  fetchByseAccountStorage,
  clearByseStorageCache
} = require('../lib/byse-account-storage');
const {
  submitByseRemoteUpload,
  fetchByseFileInfo
} = require('../lib/byse-remote-upload');
const VidmolyUploader = require('../lib/vidmoly-upload');
const { assertUploadConfirmation } = require('../lib/upload-confirmation');
const DoodstreamUploader = require('../lib/doodstream-upload');
const UploadManager = require('../lib/upload-manager');
const ClouddropUploader = require('../lib/clouddrop-upload');
const { createUploadWorkerSession } = require('../lib/upload-worker-host');
const { uploadViaLease, shutdownLeasePool } = require('../lib/clouddrop-lease');
const { e64 } = require('../lib/clouddrop-lease-crypto');
const { createDoodstreamOtpCoordinator } = require('../lib/account-auth');
const {
  classifyAccountFailure,
  createAccountCooldownController,
  createAccountPicker
} = require('../lib/account-rotation');
const Stats = require('../lib/stats');
const Throttle = require('../lib/throttle');
const { createUploadFileReader } = require('../lib/upload-file-io');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError
} = require('../lib/http-error-utils');
const { startTlsServer, createLoopbackAgent } = require('./helpers/upload-loopback.cjs');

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
    if (req.url.startsWith('/v2/files')) {
      assert.equal(req.headers.authorization, listVariant === 0 ? 'Bearer byse-key-norm-1' : 'Bearer byse-key-norm-2');
      listVariant += 1;
      const serverTitle = listVariant === 1
        ? 'Strasse &amp; Groesse - Max&#39;s Ueber-Aepfel'
        : 'Strasse &amp; Gr&#246;sse - Max&#39;s Uber-Apfel.mkv';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { code: 'baseline01', title: serverTitle, file_name: serverTitle },
          { code: `matched00${listVariant}`, title: serverTitle, file_name: serverTitle }
        ],
        next_cursor: null
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const isolatedHosters = loadHostersWithUrlRewrite((rawUrl) => {
    if (rawUrl.startsWith('https://api.byse.sx/')) {
      return rawUrl.replace('https://api.byse.sx', `http://127.0.0.1:${port}`);
    }
    return rawUrl;
  });

  const res1 = await isolatedHosters.__test._resolveByseUploadByName(
    'byse-key-norm-1',
    localName,
    new Set(['baseline01']),
    null
  );
  assert.equal(res1.file_code, 'matched001');
  assert.equal(res1.download_url, 'https://byse.sx/d/matched001');

  const res2 = await isolatedHosters.__test._resolveByseUploadByName(
    'byse-key-norm-2',
    localName,
    new Set(['baseline01']),
    null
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
    hosters.__test.LAST_UPLOAD_SERVERS.delete('voe.sx');
  });

  const secretKey = 'SUPER_SECRET_VOE_KEY_424242';
  global.fetch = async () => makeFetchResponse({ status: 200, result: `http://127.0.0.1:${port}/upload/node7` }, 200);

  const prevParse = hosters.HOSTER_CONFIGS['voe.sx'].parseResult;
  hosters.HOSTER_CONFIGS['voe.sx'].parseResult = () => {
    const err = new Error('Corrupt stream rejected');
    err.fileRejected = true;
    throw err;
  };
  t.after(() => { hosters.HOSTER_CONFIGS['voe.sx'].parseResult = prevParse; });

  await assert.rejects(
    () => hosters.uploadFile('voe.sx', filePath, secretKey, null, null, null),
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
    hosters.__test.LAST_UPLOAD_SERVERS.delete('voe.sx');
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
    'voe.sx',
    filePath,
    'abort-test-key-12345',
    (bytes) => { progressBytes = bytes; },
    controller.signal,
    slowThrottle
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

  let chunkUploads = 0;
  const chunkServer = await startTlsServer(t, (req, res) => {
    req.on('error', () => {});
    req.resume();
    req.once('end', () => {
      chunkUploads += 1;
      res.end('{}');
    });
  });

  let sleepCalls = 0;
  const uploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: createLoopbackAgent(t, chunkServer),
    sleep: async () => { sleepCalls += 1; }
  });

  await assert.rejects(
    () => uploader._uploadChunksToOvh({ sessionId: 'sess-eof', chunkSize: 65536 }, shortFile, 131072),
    (err) => err.code === 'ERR_UNEXPECTED_EOF' && /^Clouddrop: Datei endet unerwartet bei Byte 1024$/.test(err.message)
  );
  await assert.rejects(
    () => uploader._uploadExpress(
      { sessionId: 'sess-eof', uploadBaseUrl: 'https://express.clouddrop.cc', uploadTicket: 'tok-1', chunkSize: 65536 },
      shortFile,
      131072
    ),
    (err) => err.code === 'ERR_UNEXPECTED_EOF' && /^Clouddrop: Datei endet unerwartet bei Byte 1024$/.test(err.message)
  );
  assert.equal(chunkUploads, 0);
  assert.equal(sleepCalls, 0);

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
  const cloudServer = await startTlsServer(t, (req, res) => {
    req.on('error', () => {});
    req.resume();
    req.once('end', () => res.end('{}'));
  });
  const cdUploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: createLoopbackAgent(t, cloudServer),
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
      doodListCount += 1;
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

  let doodListCount = 0;
  let returnMatchInList = true;
  global.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/api/upload/server')) {
      return makeFetchResponse({ status: 200, result: rawUploadUrl }, 200, { 'content-type': 'application/json' });
    }
    return makeFetchResponse({ status: 200, result: {} }, 200, { 'content-type': 'application/json' });
  };

  const rewrittenHosters = loadHostersWithUrlRewrite((url) => {
    if (url.includes('/api/file/list')) {
      return `http://127.0.0.1:${apiPort}/file/list`;
    }
    return url;
  });
  const origDoodDelay = rewrittenHosters.__test.DOODSTREAM_POLL.delayMs;
  const origDoodAttempts = rewrittenHosters.__test.DOODSTREAM_POLL.attempts;
  rewrittenHosters.__test.DOODSTREAM_POLL.delayMs = 5;
  rewrittenHosters.__test.DOODSTREAM_POLL.attempts = 2;
  t.after(() => {
    rewrittenHosters.__test.DOODSTREAM_POLL.delayMs = origDoodDelay;
    rewrittenHosters.__test.DOODSTREAM_POLL.attempts = origDoodAttempts;
  });

  const recoveredDood = await rewrittenHosters.uploadFile('doodstream.com', sampleFile, 'dood-key-1', null, null, null, {
    doodBaseline: new Set()
  });
  assert.equal(recoveredDood.file_code, 'byseRec1');
  assert.ok(doodListCount >= 1);

  returnMatchInList = false;
  await assert.rejects(
    () => rewrittenHosters.uploadFile('doodstream.com', sampleFile, 'dood-key-2', null, null, null, {
      doodBaseline: new Set()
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

test('ClouddropUploader /complete rejects 401/500/network errors, 507 fails immediately as storageFull, waitForJob retries CF 403, and HTTP 200 HTML is rejected', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-cd-complete-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'part.bin');
  await fsp.writeFile(sampleFile, Buffer.alloc(1024, 0x11));

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  t.after(() => mockAgent.close());

  const apiPool = mockAgent.get('https://clouddrop.cc');
  const chunkPool = mockAgent.get('https://upload.clouddrop.cc');
  const expressPool = mockAgent.get('https://express.clouddrop.cc');

  let clock = 1000;
  let sleepCalls = 0;
  const uploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: mockAgent,
    now: () => clock,
    sleep: async (ms) => {
      sleepCalls += 1;
      clock += ms;
    }
  });

  chunkPool.intercept({ path: '/api/cloud/upload/sess-401/chunk/0', method: 'PUT' }).reply(200, JSON.stringify({ ok: true }));
  apiPool.intercept({ path: '/api/cloud/upload/sess-401/complete', method: 'POST' }).reply(401, JSON.stringify({ error: 'Invalid API key' }), {
    headers: { 'content-type': 'application/json' }
  });
  await assert.rejects(
    () => uploader._uploadChunksToOvh({ sessionId: 'sess-401', chunkSize: 65536 }, sampleFile, 1024),
    (err) => {
      assert.equal(err.status, 401);
      assert.equal(err.accountError, true);
      return true;
    }
  );

  chunkPool.intercept({ path: '/api/cloud/upload/sess-500/chunk/0', method: 'PUT' }).reply(200, JSON.stringify({ ok: true }));
  apiPool.intercept({ path: '/api/cloud/upload/sess-500/complete', method: 'POST' }).reply(500, JSON.stringify({ error: 'Server failed' }), {
    headers: { 'content-type': 'application/json' }
  });
  await assert.rejects(
    () => uploader._uploadChunksToOvh({ sessionId: 'sess-500', chunkSize: 65536 }, sampleFile, 1024),
    (err) => {
      assert.equal(err.status, 500);
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  chunkPool.intercept({ path: '/api/cloud/upload/sess-net/chunk/0', method: 'PUT' }).reply(200, JSON.stringify({ ok: true }));
  apiPool.intercept({ path: '/api/cloud/upload/sess-net/complete', method: 'POST' }).replyWithError(new Error('socket reset')).times(3);
  await assert.rejects(
    () => uploader._uploadChunksToOvh({ sessionId: 'sess-net', chunkSize: 65536 }, sampleFile, 1024),
    (err) => {
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  chunkPool.intercept({ path: '/api/cloud/upload/sess-ok/chunk/0', method: 'PUT' }).reply(200, JSON.stringify({ ok: true }));
  apiPool.intercept({ path: '/api/cloud/upload/sess-ok/complete', method: 'POST' }).reply(200, JSON.stringify({}), {
    headers: { 'content-type': 'application/json' }
  });
  const okId = await uploader._uploadChunksToOvh({ sessionId: 'sess-ok', chunkSize: 65536 }, sampleFile, 1024);
  assert.equal(okId, 'sess-ok');

  sleepCalls = 0;
  apiPool.intercept({ path: '/api/cloud/upload?mode=rename', method: 'POST' }).reply(507, JSON.stringify({ error: 'Storage quota exceeded' }), {
    headers: { 'content-type': 'application/json' }
  });
  await assert.rejects(
    () => uploader._uploadSimple(sampleFile, 'part.bin', 1024),
    (err) => {
      assert.equal(err.status, 507);
      assert.equal(err.storageFull, true);
      assert.equal(err.accountError, true);
      assert.notEqual(err.transientNetwork, true);
      return true;
    }
  );
  assert.equal(sleepCalls, 0);

  sleepCalls = 0;
  apiPool.intercept({ path: '/api/cloud/upload/init', method: 'POST' }).reply(507, JSON.stringify({ error: 'Insufficient storage' }), {
    headers: { 'content-type': 'application/json' }
  });
  await assert.rejects(
    () => uploader._initSession('part.bin', 1024, false),
    (err) => {
      assert.equal(err.status, 507);
      assert.equal(err.storageFull, true);
      assert.equal(err.accountError, true);
      return true;
    }
  );
  assert.equal(sleepCalls, 0);

  let jobPollCalls = 0;
  apiPool.intercept({ path: '/api/cloud/upload/jobs/job-cf-403', method: 'GET' }).reply(() => {
    jobPollCalls += 1;
    if (jobPollCalls === 1) {
      return {
        statusCode: 403,
        data: '<!doctype html><html><head><title>Just a moment...</title></head><body>Cloudflare challenge-platform</body></html>',
        responseOptions: { headers: { 'content-type': 'text/html', server: 'cloudflare', 'cf-ray': 'abc-FRA' } }
      };
    }
    return {
      statusCode: 200,
      data: JSON.stringify({ status: 'done', terminal: true, result: { fileId: 'file-cf-ok' } }),
      responseOptions: { headers: { 'content-type': 'application/json' } }
    };
  }).times(2);
  const jobResult = await uploader.waitForJob('job-cf-403');
  assert.equal(jobResult.file_code, 'file-cf-ok');
  assert.equal(jobPollCalls, 2);

  const htmlUploader = new ClouddropUploader('cd_0123456789abcdef0123456789abcdef', {
    dispatcher: mockAgent,
    now: () => clock,
    sleep: async () => { clock += 600_000; }
  });
  const expressSession = createUploadWorkerSession({ filePath: sampleFile, fileSize: 1024, dispatcher: mockAgent });
  t.after(() => expressSession.close());
  const expressRoute = { sessionId: 'sess-exp', baseUrl: 'https://express.clouddrop.cc', ticket: 't1' };
  const expressChunk = { index: 0, offset: 0, length: 16 };
  expressPool.intercept({ path: '/upload/sess-exp/chunk/0', method: 'PUT' }).reply(200, '<html>proxy error</html>', {
    headers: { 'content-type': 'text/html' }
  }).times(2);
  await assert.rejects(
    () => htmlUploader._putExpressChunk(expressSession, expressRoute, expressChunk, { filePath: sampleFile }),
    (err) => {
      assert.equal(err.status, 200);
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  expressPool.intercept({ path: '/upload/sess-exp/chunk/0', method: 'PUT' }).reply(204, '');
  const stored204 = await htmlUploader._putExpressChunk(expressSession, expressRoute, expressChunk, { filePath: sampleFile });
  assert.equal(stored204, 'stored');

  expressPool.intercept({ path: '/upload/sess-exp2/chunk/0', method: 'PUT' }).reply(200, JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json' }
  });
  apiPool.intercept({ path: '/api/cloud/upload/sess-exp2/complete', method: 'POST' }).reply(200, '{truncated-json', {
    headers: { 'content-type': 'application/json' }
  }).times(2);
  await assert.rejects(
    () => htmlUploader._uploadExpress(
      { sessionId: 'sess-exp2', uploadBaseUrl: 'https://express.clouddrop.cc', uploadTicket: 't1', chunkSize: 65536 },
      sampleFile,
      1024
    ),
    (err) => {
      assert.equal(err.status, 200);
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );
});

test('account-rotation clamps backward clock jumps and 32-bit timer overflow, expires getState, clamps picker cursors, and classifies session-missing as cooldown', () => {
  let clock = 1_700_000_000_000;
  const scheduled = [];
  const controller = createAccountCooldownController({
    now: () => clock,
    setTimer: (fn, delayMs) => {
      const entry = { fn, delayMs, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      if (entry) entry.cleared = true;
    }
  });

  controller.markFailure({ hoster: 'byse.sx', accountId: 'acc1', mode: 'cooldown' });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delayMs, 15 * 60_000);

  clock -= 30 * 24 * 60 * 60 * 1000;
  scheduled[0].fn();
  assert.equal(scheduled.length, 2);
  assert.ok(scheduled[1].delayMs <= 15 * 60_000);
  assert.ok(scheduled[1].delayMs <= 2_147_483_647);
  const clampedState = controller.getState('byse.sx', 'acc1');
  assert.ok(clampedState);
  assert.ok(clampedState.pausedUntil - clock <= 15 * 60_000);

  clock += 16 * 60_000;
  assert.equal(controller.isExcluded('byse.sx', 'acc1'), false);
  assert.deepEqual(controller.list(), []);
  assert.equal(controller.getState('byse.sx', 'acc1'), null);
  controller.dispose();

  const largeDelays = [];
  const longController = createAccountCooldownController({
    now: () => 1000,
    maxCooldownMs: 3_000_000_000,
    setTimer: (_fn, delayMs) => {
      largeDelays.push(delayMs);
      return {};
    },
    clearTimer: () => {}
  });
  longController.markFailure({ hoster: 'voe.sx', accountId: 'a1', mode: 'cooldown' });
  assert.ok(largeDelays.every((d) => d <= 2_147_483_647));
  longController.dispose();

  assert.equal(classifyAccountFailure(new Error('VOE Login fehlgeschlagen: Keine Session erhalten')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('Vidmoly Login fehlgeschlagen: Keine Session erhalten (vidmoly_session fehlt)')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('VOE Login fehlgeschlagen: Falscher Username oder Passwort')), 'manual');
  assert.equal(classifyAccountFailure(new Error('VOE Login fehlgeschlagen (HTTP 401)')), 'manual');
  assert.equal(classifyAccountFailure(new Error('Vidmoly Login fehlgeschlagen: OTP erforderlich')), 'manual');

  const picker = createAccountPicker({
    hosters: {
      'byse.sx': [
        { id: 'acc-1', enabled: true, apiKey: 'k1' },
        { id: 'acc-2', enabled: true, apiKey: 'k2' }
      ]
    },
    hosterSettings: { 'byse.sx': { rotateAccounts: true } },
    hasCreds: () => true,
    indices: { 'byse.sx': -1 }
  });
  const firstPick = picker('byse.sx');
  assert.equal(firstPick.id, 'acc-1');

  const floatPicker = createAccountPicker({
    hosters: {
      'byse.sx': [
        { id: 'acc-1', enabled: true, apiKey: 'k1' },
        { id: 'acc-2', enabled: true, apiKey: 'k2' }
      ]
    },
    hosterSettings: { 'byse.sx': { rotateAccounts: true } },
    hasCreds: () => true,
    indices: { 'byse.sx': 1.8 }
  });
  const secondPick = floatPicker('byse.sx');
  assert.equal(secondPick.id, 'acc-2');
});

test('stats classifies stall/timeout as network, German account errors as account-error, escapes Markdown/BBCode, and excludes aborted from fail', () => {
  assert.equal(Stats.classifyErrorCategory('Upload zu byse.sx abgebrochen (keine Datenübertragung seit 120s)'), 'network');
  assert.equal(Stats.classifyErrorCategory('VOE Upload abgebrochen (keine Datenübertragung seit 120s)'), 'network');
  assert.equal(Stats.classifyErrorCategory('The operation was aborted due to timeout'), 'network');
  assert.equal(Stats.classifyErrorCategory('VOE Upload-Fehler: Cloudflare-Schutzseite (HTTP 403)'), 'network');
  assert.equal(Stats.classifyErrorCategory('Vom Benutzer abgebrochen'), 'aborted');

  const accountErrors = [
    'Alle Accounts für byse.sx sind pausiert (Cooldown)',
    'BYSE Account-Speicher voll',
    'VOE Account-Speicher voll',
    'Falscher Username oder Passwort',
    'Upload für diesen Account deaktiviert',
    'HTTP 401',
    'BYSE Konto nicht verfügbar',
    'Vidmoly Login fehlgeschlagen: OTP erforderlich'
  ];
  for (const msg of accountErrors) {
    assert.equal(Stats.classifyErrorCategory(msg), 'account-error', msg);
    assert.equal(Stats.isRetryableCategory(Stats.classifyErrorCategory(msg)), false, msg);
  }

  const md = Stats.formatLinks([
    { fileName: '[SubGroup] Movie (2026) [1080p]\\clip.mkv', hoster: 'voe.sx', url: 'https://voe.sx/v/(1) a' }
  ], 'markdown');
  assert.equal(md, '- [\\[SubGroup\\] Movie (2026) \\[1080p\\]\\\\clip.mkv](https://voe.sx/v/%281%29%20a)');

  const bb = Stats.formatLinks([
    { fileName: 'Movie [/url][url=https://evil]x[/url]', hoster: 'voe.sx', url: 'https://voe.sx/v/a]b[c' }
  ], 'bbcode');
  assert.equal(bb, '[url=https://voe.sx/v/a%5Db%5Bc]Movie (/url)(url=https://evil)x(/url)[/url]');

  const perHoster = Stats.summarizePerHoster([
    {
      timestamp: new Date().toISOString(),
      files: [
        {
          name: 'a.mkv',
          results: [
            { hoster: 'voe.sx', status: 'done' },
            { hoster: 'voe.sx', status: 'aborted' },
            { hoster: 'voe.sx', status: 'skipped' },
            { hoster: 'byse.sx', status: 'aborted' },
            { hoster: 'byse.sx', status: 'skipped' }
          ]
        }
      ]
    }
  ]);
  assert.equal(perHoster['voe.sx'].ok, 1);
  assert.equal(perHoster['voe.sx'].fail, 0);
  assert.equal(perHoster['voe.sx'].skipped, 1);
  assert.equal(perHoster['voe.sx'].aborted, 1);
  assert.equal(perHoster['voe.sx'].rate, 1);
  assert.equal(perHoster['byse.sx'].fail, 0);
  assert.equal(perHoster['byse.sx'].rate, null);
});

test('Throttle ignores non-finite bytes and upload-file-io retries transient EPERM locks', async (t) => {
  const throttle = new Throttle(1000, { now: () => 5000 });
  await throttle.consume(Infinity);
  await throttle.consume(NaN);
  await throttle.consume(-10);
  assert.equal(Number.isFinite(throttle.nextFreeAt), true);
  await throttle.consume(500);
  assert.equal(Number.isFinite(throttle.nextFreeAt), true);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-eperm-retry-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'locked.bin');
  await fsp.writeFile(sampleFile, Buffer.from('eperm-ok-payload'));

  let openCalls = 0;
  const reader = createUploadFileReader({
    open: async (file) => {
      openCalls += 1;
      if (openCalls <= 2) {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
      return fsp.open(file, 'r');
    }
  });
  const chunks = [];
  for await (const chunk of reader.read(sampleFile)) {
    chunks.push(Buffer.from(chunk));
  }
  assert.equal(openCalls, 3);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'eperm-ok-payload');
});

test('upload-file-io defaults to 24 concurrent read slots and 2 MiB read chunks', async (t) => {
  const reader = createUploadFileReader();
  assert.equal(reader.snapshot().limit, 24);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-chunk2m-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'payload.bin');
  const payload = Buffer.alloc(3 * 1024 * 1024, 0x5a);
  await fsp.writeFile(sampleFile, payload);

  const sizes = [];
  for await (const chunk of reader.read(sampleFile, undefined, { expectedSize: payload.length })) {
    sizes.push(chunk.length);
  }
  assert.deepEqual(sizes, [2 * 1024 * 1024, 1024 * 1024]);
});

test('hosters fixes parseDoodstreamResult URL synthesis, apiGet non-200 status, payloadStatus 400 throw, UND_ERR_SOCKET recovery, and recovery abort', async (t) => {
  const doodParsed = hosters.__test.parseDoodstreamResult({ status: 200, result: [{ filecode: 'abc123def456' }] });
  assert.deepEqual(doodParsed, {
    download_url: 'https://doodstream.com/d/abc123def456',
    embed_url: 'https://doodstream.com/e/abc123def456',
    file_code: 'abc123def456'
  });

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  global.fetch = async () => makeFetchResponse({ status: 1, msg: 'Denied' }, 403, { 'content-type': 'application/json' });
  await assert.rejects(() => hosters.__test.apiGet('https://api.byse.sx/upload/server?key=k1'), (err) => {
    assert.equal(err.httpStatus, 403);
    assert.equal(err.accountError, true);
    return true;
  });

  global.fetch = async () => makeFetchResponse({ status: true, msg: 'Crash' }, 500, { 'content-type': 'application/json' });
  await assert.rejects(() => hosters.__test.apiGet('https://api.byse.sx/upload/server?key=k1'), (err) => {
    assert.equal(err.httpStatus, 500);
    assert.equal(err.transientNetwork, true);
    return true;
  });

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-hosters-fix-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'SocketRecovery.mkv');
  await fsp.writeFile(sampleFile, Buffer.alloc(1024, 0x55));

  let uploadMode = 'status400';
  const rawSockets = new Set();
  const rawServer = net.createServer((sock) => {
    rawSockets.add(sock);
    sock.once('close', () => rawSockets.delete(sock));
    let headerBuf = Buffer.alloc(0);
    let headerParsed = false;
    let contentLength = 0;
    let bodyBytes = 0;
    let responded = false;

    const respond = () => {
      if (responded) return;
      responded = true;
      if (uploadMode === 'status400') {
        const body = JSON.stringify({ status: 400, msg: 'Bad request' });
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      } else {
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: keep-alive\r\n\r\n{"partial":');
        sock.destroy();
      }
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
      if (bodyBytes >= contentLength) respond();
    });
  });
  const rawPort = await new Promise((resolve, reject) => {
    rawServer.once('error', reject);
    rawServer.listen(0, '127.0.0.1', () => {
      rawServer.off('error', reject);
      resolve(rawServer.address().port);
    });
  });

  let listCalls = 0;
  let abortControllerToTrigger = null;
  const apiServer = createTrackedHttpServer((req, res) => {
    listCalls += 1;
    if (abortControllerToTrigger) {
      abortControllerToTrigger.abort();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 200, result: { files: [] } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 200,
      result: { files: [{ file_code: 'sockRec99', title: 'SocketRecovery' }] }
    }));
  });
  const apiPort = await apiServer.listen();
  t.after(async () => {
    await apiServer.close();
    for (const s of rawSockets) s.destroy();
    rawSockets.clear();
    await new Promise((r) => rawServer.close(() => r()));
  });

  global.fetch = async () => makeFetchResponse({ status: 200, result: `http://127.0.0.1:${rawPort}/upload` }, 200, { 'content-type': 'application/json' });

  const rewrittenHosters = loadHostersWithUrlRewrite((url) => {
    if (url.includes('/api/file/list')) return `http://127.0.0.1:${apiPort}/file/list`;
    return url;
  });
  rewrittenHosters.__test.DOODSTREAM_POLL.delayMs = 5;
  rewrittenHosters.__test.DOODSTREAM_POLL.attempts = 2;

  listCalls = 0;
  await assert.rejects(
    () => rewrittenHosters.uploadFile('doodstream.com', sampleFile, 'dood-key-400', null, null, null, { doodBaseline: new Set() }),
    (err) => {
      assert.equal(err.httpStatus, 400);
      return true;
    }
  );
  assert.equal(listCalls, 0);

  uploadMode = 'socketClose';
  const sharedBaseline = new Set();
  const recovered = await rewrittenHosters.uploadFile('doodstream.com', sampleFile, 'dood-key-sock', null, null, null, { doodBaseline: sharedBaseline });
  assert.equal(recovered.file_code, 'sockRec99');
  assert.equal(sharedBaseline.has('sockRec99'), true);

  abortControllerToTrigger = new AbortController();
  await assert.rejects(
    () => rewrittenHosters.uploadFile('doodstream.com', sampleFile, 'dood-key-abort', null, abortControllerToTrigger.signal, null, { doodBaseline: new Set() }),
    (err) => err && err.name === 'AbortError'
  );
  abortControllerToTrigger = null;
});

test('VOE, Vidmoly, Doodstream, and remote/storage helpers classify JSON/HTTP status, TimeoutError, HTTP 524, and concurrent deriveVoeApiKey cleanly', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-multi-hoster-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'ClipItem.mkv');
  await fsp.writeFile(sampleFile, Buffer.alloc(512, 0x33));

  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/voe-ok-msg') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'Upload successful' }));
      } else if (pathname === '/voe-403-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 403, msg: 'Forbidden' }));
      } else if (pathname === '/vm-200-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 200, msg: 'OK' }));
      } else if (pathname === '/vm-401-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 401, msg: 'Invalid session' }));
      } else if (pathname === '/vm-524') {
        res.writeHead(524, { 'Content-Type': 'text/html' });
        res.end('<html>524 A timeout occurred</html>');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  global.fetch = async () => makeFetchResponse('Not Found', 404, { 'content-type': 'text/html' });
  const voe404 = new VoeUploader({ cookies: [['voe_session', 's1']] });
  await assert.rejects(() => voe404._getUploadParams(), (err) => {
    assert.equal(err.hosterTransient, true);
    assert.notEqual(err.accountError, true);
    return true;
  });

  let voePollCalls = 0;
  const makeVoe = (route) => {
    const v = new VoeUploader({ cookies: [['voe_session', 's1']] });
    v._captureFileCodes = async () => new Set();
    v._getUploadParams = async () => ({ csrfToken: 'tok', storage: null });
    v._getDeliveryNode = async () => ({ uploadServer: `http://127.0.0.1:${port}${route}`, sessionId: 's1' });
    v._resolveUploadedFile = async () => {
      voePollCalls += 1;
      return { file_code: 'voeRec200', download_url: 'https://voe.sx/voeRec200', embed_url: 'https://voe.sx/e/voeRec200' };
    };
    return v;
  };
  const voeRes = await makeVoe('/voe-ok-msg').upload(sampleFile);
  assert.equal(voeRes.file_code, 'voeRec200');
  assert.equal(voePollCalls, 1);

  voePollCalls = 0;
  await assert.rejects(() => makeVoe('/voe-403-json').upload(sampleFile), (err) => {
    assert.equal(err.httpStatus, 403);
    assert.equal(err.accountError, true);
    return true;
  });
  assert.equal(voePollCalls, 0);

  let vmPollCalls = 0;
  const makeVm = (route) => {
    const vm = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
    vm.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}${route}`, params: { sess_id: 's1' }, fileFieldName: 'file' });
    vm._captureVmFileCodes = async () => new Set();
    vm._resolveUploadedFileFromVmApi = async () => {
      vmPollCalls += 1;
      return { file_code: 'vmRec200', download_url: 'https://vidmoly.me/w/vmRec200', embed_url: 'https://vidmoly.me/embed-vmRec200.html' };
    };
    return vm;
  };

  const vmOk = await makeVm('/vm-200-ok').upload(sampleFile);
  assert.equal(vmOk.file_code, 'vmRec200');
  assert.equal(vmPollCalls, 1);

  vmPollCalls = 0;
  await assert.rejects(() => makeVm('/vm-401-json').upload(sampleFile), (err) => {
    assert.equal(err.httpStatus, 401);
    assert.equal(err.accountError, true);
    assert.notEqual(err.fileRejected, true);
    return true;
  });
  assert.equal(vmPollCalls, 0);

  vmPollCalls = 0;
  const vm524 = await makeVm('/vm-524').upload(sampleFile);
  assert.equal(vm524.file_code, 'vmRec200');
  assert.equal(vmPollCalls, 1);

  global.fetch = async () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    throw err;
  };
  const vmTimeout = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']] });
  await assert.rejects(() => vmTimeout._fetch('https://vidmoly.me/api/upload/config'), (err) => {
    assert.equal(err.transientNetwork, true);
    return true;
  });

  const doodTimeout = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  doodTimeout._sleep = async () => {};
  await assert.rejects(() => doodTimeout._fetch('https://doodstream.com/?op=upload_get_srv'), (err) => {
    assert.equal(err.transientNetwork, true);
    return true;
  });

  const dood = new DoodstreamUploader({ cookies: [['xfsts', 's1']], sessId: 's1' });
  const doodOk = dood._extractFromJson({ status: 'OK', msg: 'OK', result: [{ filecode: 'doodOk1234' }] });
  assert.equal(doodOk.file_code, 'doodOk1234');
  assert.throws(
    () => dood._extractFromJson({ status: 401, message: 'Unauthorized' }),
    (err) => err.httpStatus === 401 && err.accountError === true
  );
  dood._fetch = async () => makeFetchResponse('<html>no link</html>', 200, { 'content-type': 'text/html' });
  await assert.rejects(
    () => dood._parseUploadResponse('<form><input type="hidden" name="op" value="upload_result"><input type="hidden" name="st" value="Invalid session"></form>'),
    (err) => {
      assert.equal(err.accountError, true);
      assert.notEqual(err.fileRejected, true);
      return true;
    }
  );
  assert.match(DoodstreamUploader.getDoodstreamLogPath(), /doodstream-debug\.log$/);

  clearByseStorageCache();
  await assert.rejects(
    () => fetchByseAccountStorage('byse-key-401', {
      forceRefresh: true,
      fetchImpl: async () => makeFetchResponse({ status: 200, msg: 'Denied' }, 401, { 'content-type': 'application/json' })
    }),
    (err) => err.accountError === true
  );
  await assert.rejects(
    () => submitByseRemoteUpload('byse-key-500', 'https://example.com/a.mp4', {
      fetchImpl: async () => makeFetchResponse({ status: 1, msg: 'Crash' }, 500, { 'content-type': 'application/json' })
    }),
    (err) => err.transientNetwork === true
  );
  await assert.rejects(
    () => fetchByseFileInfo('byse-key-401', 'code1234', {
      fetchImpl: async () => makeFetchResponse({ status: 200, msg: 'Bad key' }, 401, { 'content-type': 'application/json' })
    }),
    (err) => err.accountError === true
  );
  await assert.rejects(
    () => submitVoeRemoteUpload({ id: 'v1', apiKey: 'voe-key-401-123456' }, 'https://example.com/a.mp4', {
      fetchImpl: async () => makeFetchResponse({ status: 200, msg: 'Bad key' }, 401, { 'content-type': 'application/json' })
    }),
    (err) => err.accountError === true
  );
  await assert.rejects(
    () => fetchVoeFileInfo('voe-key-500-123456', 'code1234', {
      fetchImpl: async () => makeFetchResponse({ status: 1, msg: 'Crash' }, 500, { 'content-type': 'application/json' })
    }),
    (err) => err.transientNetwork === true
  );

  clearVoeApiKeyCache('voe-shared-1');
  let releaseSettings;
  const settingsGate = new Promise((resolve) => { releaseSettings = resolve; });
  const sharedSettingsHtml = `
    <nav id="sidebarMenu"><small>Storage<span>10.00 GB</span><span class="float-end">12.00 GB</span></small></nav>
    <input type="text" name="api_key" value="SharedDerivedVoeApiKey12345678">
  `;
  const origLogin = VoeUploader.prototype.login;
  VoeUploader.prototype.login = async function fakeLogin() {
    this.cookies.set('voe_session', 'shared-sess');
  };
  t.after(() => {
    VoeUploader.prototype.login = origLogin;
    clearVoeApiKeyCache('voe-shared-1');
  });

  const sharedAccount = { id: 'voe-shared-1', email: 'u@example.com', password: 'pw' };
  const sharedFetch = async () => {
    await settingsGate;
    return makeFetchResponse(sharedSettingsHtml, 200, { 'content-type': 'text/html' });
  };

  const largeCaller = deriveVoeApiKey(sharedAccount, { fileSize: 5 * 1024 ** 3, fetchImpl: sharedFetch });
  const smallCaller = deriveVoeApiKey(sharedAccount, { fileSize: 500 * 1024 ** 2, fetchImpl: sharedFetch });
  releaseSettings();

  await assert.rejects(() => largeCaller, (err) => err.storageFull === true && err.accountError === true);
  assert.equal(await smallCaller, 'SharedDerivedVoeApiKey12345678');
});

test('VidmolyUploader rejects filename-as-filecode JSON, recovers via VM API, classifies item disk-full, and marks unconfirmed transientNetwork', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-vm-filecode-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const sampleFile = path.join(tempDir, 'Unser.Planet.2019.S01E05.German.Doku.720p.WEB.x264-BiGiNT.mkv');
  fs.writeFileSync(sampleFile, Buffer.alloc(1024, 7));

  let mode = 'filename-ok';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (mode === 'filename-ok') {
        res.end(JSON.stringify({ files: [{ filecode: path.basename(sampleFile), status: 'OK' }] }));
      } else if (mode === 'disk-full') {
        res.end(JSON.stringify({ files: [{ filecode: path.basename(sampleFile), status: 'not enough disk space' }] }));
      } else {
        res.end(JSON.stringify([{ file_code: path.basename(sampleFile), file_status: 'upload backend busy' }]));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  let pollCalls = 0;
  let pollResult = { file_code: 'abc123def456', download_url: 'https://vidmoly.me/w/abc123def456', embed_url: 'https://vidmoly.me/embed-abc123def456.html' };
  const makeVm = () => {
    const vm = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
    vm.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
    vm._captureVmFileCodes = async () => new Set();
    vm._resolveUploadedFileFromVmApi = async () => {
      pollCalls += 1;
      return pollResult;
    };
    return vm;
  };

  assert.equal(makeVm()._buildUrlsFromCode(path.basename(sampleFile)), null);

  mode = 'filename-ok';
  pollCalls = 0;
  const recovered = await makeVm().upload(sampleFile);
  assert.equal(recovered.file_code, 'abc123def456');
  assert.equal(pollCalls, 1);

  mode = 'disk-full';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(sampleFile), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    return true;
  });
  assert.equal(pollCalls, 0);

  mode = 'array-busy';
  pollCalls = 0;
  pollResult = null;
  await assert.rejects(() => makeVm().upload(sampleFile), (err) => {
    assert.equal(err.transientNetwork, true);
    assert.match(err.message, /upload backend busy/i);
    return true;
  });
  assert.equal(pollCalls, 1);
});

test('VidmolyUploader blocks 12-char filename prefix false-positives, parses redirects/HTML/result strings, and canonicalizes mirror URLs', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-vm-edge-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const prefixTrapFile = path.join(tempDir, 'Transformers.2007.German.720p.BluRay.x264-GROUP.mkv');
  const underscoreFile = path.join(tempDir, 'Parks_and_Recreation_S07E06.mkv');
  fs.writeFileSync(prefixTrapFile, Buffer.alloc(512, 5));
  fs.writeFileSync(underscoreFile, Buffer.alloc(512, 6));

  let mode = 'prefix-trap-json';
  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      if (req.url.startsWith('/result-broken')) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad Gateway');
      } else if (req.url.startsWith('/result-empty')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>done</body></html>');
      } else if (req.url.startsWith('/login')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><form action="/login"><input name="login"><input name="password"></form></html>');
      } else if (mode === 'prefix-trap-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', file_code: path.basename(prefixTrapFile), msg: 'Upload Completed' }));
      } else if (mode === 'underscore-stem-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', file_code: 'Parks_and_Recreation_S07E06', msg: 'Upload Completed' }));
      } else if (mode === 'empty-files-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', files: [] }));
      } else if (mode === 'bool-status-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: true, file_code: 'okcode123456' }));
      } else if (mode === 'string-result-code') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', result: 'rescode12345' }));
      } else if (mode === 'string-result-mirror-url') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 200, result: 'https://vidmoly.to/w/mirr12345678' }));
      } else if (mode === 'empty-200') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('');
      } else if (mode === 'redirect-ok-broken-target') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/result-broken?op=upload_result&st=OK&fn=redir1234567` });
        res.end();
      } else if (mode === 'redirect-disk-full') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/result-empty?op=upload_result&st=Not+enough+disk+space&fn=${encodeURIComponent(path.basename(prefixTrapFile))}` });
        res.end();
      } else if (mode === 'redirect-login') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/login` });
        res.end();
      } else if (mode === 'html-mirror-embed') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<textarea>https://vidmoly.net/embed-emb123456789-854x480.html</textarea>');
      } else if (mode === 'html-fn-st-diskfull') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<form><input name="fn" value="${path.basename(prefixTrapFile)}"><input name="st" value="Not enough disk space"></form>`);
      } else if (mode === 'html-prefix-trap') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<script>var file_code = "${path.basename(prefixTrapFile)}";</script>`);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  let pollCalls = 0;
  let pollResult = null;
  const makeVm = () => {
    const vm = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
    vm.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
    vm._captureVmFileCodes = async () => new Set();
    vm._resolveUploadedFileFromVmApi = async () => {
      pollCalls += 1;
      return pollResult;
    };
    return vm;
  };

  mode = 'prefix-trap-json';
  pollCalls = 0;
  pollResult = null;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.vidmolyUnconfirmedCode, true);
    assert.notEqual(err.transientNetwork, true);
    assert.notEqual(err.hosterTransient, true);
    assert.match(err.message, /Transformers\.2007/);
    return true;
  });
  assert.equal(pollCalls, 1);

  mode = 'underscore-stem-json';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(underscoreFile), (err) => {
    assert.equal(err.vidmolyUnconfirmedCode, true);
    assert.notEqual(err.transientNetwork, true);
    return true;
  });
  assert.equal(pollCalls, 1);

  mode = 'empty-files-json';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.transientNetwork, true);
    assert.notEqual(err.vidmolyUnconfirmedCode, true);
    assert.match(err.message, /"files":\[\]/);
    return true;
  });
  assert.equal(pollCalls, 1);

  mode = 'bool-status-json';
  assert.equal((await makeVm().upload(prefixTrapFile)).file_code, 'okcode123456');

  mode = 'string-result-code';
  assert.equal((await makeVm().upload(prefixTrapFile)).file_code, 'rescode12345');

  mode = 'string-result-mirror-url';
  const mirrorRes = await makeVm().upload(prefixTrapFile);
  assert.equal(mirrorRes.file_code, 'mirr12345678');
  assert.equal(mirrorRes.download_url, 'https://vidmoly.me/w/mirr12345678');

  mode = 'empty-200';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.transientNetwork, true);
    return true;
  });
  assert.equal(pollCalls, 1);

  mode = 'redirect-ok-broken-target';
  const redirRes = await makeVm().upload(prefixTrapFile);
  assert.equal(redirRes.file_code, 'redir1234567');
  assert.equal(redirRes.download_url, 'https://vidmoly.me/w/redir1234567');

  mode = 'redirect-disk-full';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    return true;
  });
  assert.equal(pollCalls, 0);

  mode = 'redirect-login';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.accountError, true);
    assert.equal(err.vidmolyAuthExpired, true);
    return true;
  });
  assert.equal(pollCalls, 0);

  mode = 'html-mirror-embed';
  const htmlMirror = await makeVm().upload(prefixTrapFile);
  assert.equal(htmlMirror.file_code, 'emb123456789');
  assert.equal(htmlMirror.download_url, 'https://vidmoly.me/w/emb123456789');

  mode = 'html-fn-st-diskfull';
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    return true;
  });

  mode = 'html-prefix-trap';
  pollCalls = 0;
  await assert.rejects(() => makeVm().upload(prefixTrapFile), (err) => {
    assert.equal(err.transientNetwork, true);
    return true;
  });
  assert.equal(pollCalls, 1);

  const confirmedVidmoly = assertUploadConfirmation({
    file_code: 'vm1234567890',
    download_url: 'https://vidmoly.to/w/vm1234567890',
    embed_url: 'https://vidmoly.net/embed-vm1234567890.html'
  }, 'vidmoly.me');
  assert.equal(confirmedVidmoly.download_url, 'https://vidmoly.me/w/vm1234567890');
  assert.equal(confirmedVidmoly.embed_url, 'https://vidmoly.me/embed-vm1234567890.html');

  const confirmedDood = assertUploadConfirmation({
    file_code: 'dd1234567890',
    download_url: 'https://dood.wf/d/dd1234567890',
    embed_url: 'https://myvidplay.com/e/dd1234567890'
  }, 'doodstream.com');
  assert.equal(confirmedDood.download_url, 'https://doodstream.com/d/dd1234567890');
  assert.equal(confirmedDood.embed_url, 'https://doodstream.com/e/dd1234567890');

  assert.throws(
    () => assertUploadConfirmation({
      file_code: 'Parks.and.Recreation.S07E06.mkv',
      download_url: 'https://vidmoly.me/w/Parks.and.Recreation.S07E06.mkv'
    }, 'vidmoly.me'),
    (err) => {
      assert.equal(err.hosterTransient, true);
      assert.equal(err.uploadUnconfirmed, true);
      const diag = JSON.parse(err.diagnostic.payloadSnippet);
      assert.equal(diag.reason, 'invalid_file_code');
      assert.equal(diag.fileCodeHasDot, true);
      return true;
    }
  );
});

test('VidmolyUploader VM API matches truncated German series titles, paginates >100 items, relogs expired sessions, and guards ambiguous truncations', async () => {
  const vm = new VidmolyUploader({
    cookies: [['vidmoly_session', 's1']],
    _credentials: { username: 'user1', password: 'pw1' }
  });
  vm._sleep = async () => {};

  const parksName = 'Parks.and.Recreation.S07E06.GERMAN.DUBBED.720p.BluRay.x264-TSCC.mkv';
  assert.ok(
    vm._scoreVmCandidate(
      { file_code: 'parks0000001', title_txt: 'Parks and Recreation S07E06 GERMAN DUBBED 720...' },
      parksName
    ) >= 110
  );

  const planetName = 'Unser.Planet.2019.S01E05.German.Doku.720p.WEB.x264-BiGiNT.mkv';
  assert.ok(
    vm._scoreVmCandidate(
      { file_code: 'planet000001', full_title: 'Unser Planet 2019 S01E05 German Doku 720p WEB x264-BiGiNT (1)' },
      planetName
    ) >= 110
  );

  const umlautLong = 'Die.Straße.der.Ölquellen.S06E06.Über-Größe.und.Äpfel.German.DL.1080p.WEB.H264-GROUPNAME.mkv';
  assert.ok(
    vm._scoreVmCandidate(
      { file_code: 'umlaut000001', title: 'Die Strasse der Oelquellen S06E06 Ueber-Groesse und Aepfel Ger...' },
      umlautLong
    ) >= 110
  );

  vm._fetchVmList = async (_sig, page = 1) => {
    if (page === 1) {
      const list = Array.from({ length: 100 }, (_, i) => ({
        file_code: `oldcode${String(i).padStart(5, '0')}`,
        full_title: `Other Show ${i}`
      }));
      return list;
    }
    return [{ file_code: 'page2code999', full_title: 'Parks and Recreation S07E06 GERMAN DUBBED 720...' }];
  };
  const baselineBefore = new Set(Array.from({ length: 100 }, (_, i) => `oldcode${String(i).padStart(5, '0')}`));
  const pagedHit = await vm._resolveUploadedFileFromVmApi(parksName, baselineBefore, undefined, { maxAttempts: 1 });
  assert.equal(pagedHit.file_code, 'page2code999');

  const ambigA = 'Sehr.Langer.Serientitel.Ueber.Die.Geschichte.Der.Welt.Und.Mehr.S01E01.German.1080p.mkv';
  vm._fetchVmList = async () => [
    { file_code: 'ambigcode001', full_title: 'Sehr Langer Serientitel Ueber Die Geschichte Der Welt Und Mehr...', file_size: 100_000 },
    { file_code: 'ambigcode002', full_title: 'Sehr Langer Serientitel Ueber Die Geschichte Der Welt Und Mehr...', file_size: 200_000 }
  ];
  const noGuess = await vm._resolveUploadedFileFromVmApi(ambigA, new Set(), undefined, { maxAttempts: 1 });
  assert.equal(noGuess, null);
  const sizeDisambiguated = await vm._resolveUploadedFileFromVmApi(ambigA, new Set(), undefined, { maxAttempts: 1, fileSize: 200_000 });
  assert.equal(sizeDisambiguated.file_code, 'ambigcode002');

  const relogVm = new VidmolyUploader({
    cookies: [['vidmoly_session', 'expired']],
    _credentials: { username: 'user1', password: 'pw1' }
  });
  let vmListCalls = 0;
  let relogCalls = 0;
  relogVm.login = async () => {
    relogCalls += 1;
    relogVm.cookies.set('vidmoly_session', 'fresh-sess');
  };
  relogVm._fetch = async () => {
    vmListCalls += 1;
    if (vmListCalls === 1) {
      return makeFetchResponse('<html><form action="/login"><input name="password"></form></html>', 200, { 'content-type': 'text/html' });
    }
    return makeFetchResponse({ files: [{ file_code: 'relog1234567', full_title: 'Parks and Recreation S07E06 GERMAN DUBBED 720p BluRay x264-TSCC' }] }, 200, { 'content-type': 'application/json' });
  };
  const relogList = await relogVm._fetchVmList();
  assert.equal(relogCalls, 1);
  assert.equal(relogList[0].file_code, 'relog1234567');
});

test('UploadManager preserves Vidmoly baseline across retries for delayed indexing, shares live claimedCodes across parallel jobs, rotates vm-acc-1->vm-acc-2->vm-acc-3 on filename-as-filecode, and retries post-upload unconfirmed once', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-vm-rot-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const sampleFile = path.join(tempDir, 'Parks.and.Recreation.S07E06.GERMAN.DUBBED.720p.BluRay.x264-TSCC.mkv');
  fs.writeFileSync(sampleFile, Buffer.alloc(1024, 9));

  const origLogin = VidmolyUploader.prototype.login;
  const origGetUploadParams = VidmolyUploader.prototype.getUploadParams;
  const origCapture = VidmolyUploader.prototype._captureVmFileCodes;
  const origResolve = VidmolyUploader.prototype._resolveUploadedFileFromVmApi;
  const origUpload = VidmolyUploader.prototype.upload;
  t.after(() => {
    VidmolyUploader.prototype.login = origLogin;
    VidmolyUploader.prototype.getUploadParams = origGetUploadParams;
    VidmolyUploader.prototype._captureVmFileCodes = origCapture;
    VidmolyUploader.prototype._resolveUploadedFileFromVmApi = origResolve;
    VidmolyUploader.prototype.upload = origUpload;
  });

  let uploadPosts = 0;
  let delayedIndexed = false;
  const delayServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      uploadPosts += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', file_code: path.basename(sampleFile), msg: 'Upload Completed' }));
    });
  });
  const delayPort = await delayServer.listen();
  t.after(() => delayServer.close());

  VidmolyUploader.prototype.login = async function () {
    this.cookies.set('vidmoly_session', 'sess-delay');
  };
  VidmolyUploader.prototype.getUploadParams = async () => ({
    uploadUrl: `http://127.0.0.1:${delayPort}/upload`,
    params: { sess_id: 's1' },
    fileFieldName: 'file'
  });
  let capturedCount = 0;
  VidmolyUploader.prototype._captureVmFileCodes = async () => {
    capturedCount += 1;
    return delayedIndexed ? new Set(['old001', 'lateCode1234']) : new Set(['old001']);
  };
  VidmolyUploader.prototype._resolveUploadedFileFromVmApi = async function (_fileName, baselineCodes) {
    if (delayedIndexed && baselineCodes instanceof Set && !baselineCodes.has('lateCode1234')) {
      return {
        file_code: 'lateCode1234',
        download_url: 'https://vidmoly.me/w/lateCode1234',
        embed_url: 'https://vidmoly.me/embed-lateCode1234.html'
      };
    }
    return null;
  };

  const singleAccMgr = new UploadManager(
    { 'vidmoly.me': { parallelCount: 1, retries: 3 } },
    {},
    { 'vidmoly.me': [{ id: 'vm-acc-1', label: 'UserAlpha', enabled: true, authType: 'login', username: 'UserAlpha', password: 'pw' }] }
  );
  singleAccMgr._sleepUntilAbortOrStop = async () => {
    delayedIndexed = true;
  };

  let singleSummary = null;
  singleAccMgr.once('batch-done', (s) => { singleSummary = s; });
  await singleAccMgr.startBatch([{
    jobId: 'j-delayed',
    hoster: 'vidmoly.me',
    accountId: 'vm-acc-1',
    username: 'UserAlpha',
    password: 'pw',
    file: sampleFile
  }]);
  assert.equal(singleSummary.succeeded, 1);
  assert.equal(singleSummary.files[0].results[0].file_code, 'lateCode1234');
  assert.equal(uploadPosts, 1);
  assert.equal(capturedCount, 1);

  VidmolyUploader.prototype.login = origLogin;
  VidmolyUploader.prototype.getUploadParams = origGetUploadParams;
  VidmolyUploader.prototype._captureVmFileCodes = origCapture;
  VidmolyUploader.prototype._resolveUploadedFileFromVmApi = origResolve;

  const parallelSample2 = path.join(tempDir, 'Parks.and.Recreation.S07E07.GERMAN.DUBBED.720p.BluRay.x264-TSCC.mkv');
  fs.writeFileSync(parallelSample2, Buffer.alloc(1024, 10));
  const receivedClaimedSets = [];
  let releaseSecondJob;
  const secondJobGate = new Promise((resolve) => { releaseSecondJob = resolve; });
  let bothStartedResolve;
  const bothStarted = new Promise((resolve) => { bothStartedResolve = resolve; });
  let startedParallel = 0;

  VidmolyUploader.prototype.login = async function (u) {
    this.cookies.set('vidmoly_session', `sess-${u}`);
  };
  VidmolyUploader.prototype.upload = async function (filePath, _cb, _sig, _thr, uploadOpts) {
    receivedClaimedSets.push(uploadOpts && uploadOpts.claimedCodes);
    startedParallel += 1;
    if (startedParallel === 2) bothStartedResolve();
    await bothStarted;
    if (path.basename(filePath) === path.basename(sampleFile)) {
      return {
        file_code: 'parcode00001',
        download_url: 'https://vidmoly.me/w/parcode00001',
        embed_url: 'https://vidmoly.me/embed-parcode00001.html'
      };
    }
    await secondJobGate;
    assert.equal(uploadOpts.claimedCodes.has('parcode00001'), true);
    return {
      file_code: 'parcode00002',
      download_url: 'https://vidmoly.me/w/parcode00002',
      embed_url: 'https://vidmoly.me/embed-parcode00002.html'
    };
  };

  const parallelMgr = new UploadManager(
    { 'vidmoly.me': { parallelCount: 2, retries: 0 } },
    {},
    { 'vidmoly.me': [{ id: 'vm-par-1', label: 'UserGamma', enabled: true, authType: 'login', username: 'UserGamma', password: 'pw' }] }
  );
  parallelMgr.on('progress', (ev) => {
    if (ev && ev.jobId === 'j-par-1' && ev.status === 'done') releaseSecondJob();
  });
  let parallelSummary = null;
  parallelMgr.once('batch-done', (s) => { parallelSummary = s; });
  await parallelMgr.startBatch([
    { jobId: 'j-par-1', hoster: 'vidmoly.me', accountId: 'vm-par-1', username: 'UserGamma', password: 'pw', file: sampleFile },
    { jobId: 'j-par-2', hoster: 'vidmoly.me', accountId: 'vm-par-1', username: 'UserGamma', password: 'pw', file: parallelSample2 }
  ]);
  assert.equal(parallelSummary.succeeded, 2);
  assert.ok(receivedClaimedSets[0] instanceof Set);
  assert.equal(receivedClaimedSets[0], receivedClaimedSets[1]);

  const attemptLog = [];
  VidmolyUploader.prototype.upload = async function () {
    const user = this._credentials ? this._credentials.username : 'unknown';
    attemptLog.push(user);
    if (user.toLowerCase() === 'useralpha') {
      const err = new Error('Vidmoly Upload nicht bestätigt: Server lieferte Dateinamen statt file_code ({"status":"OK","file_code":"Parks.mkv","msg":"Upload Completed"})');
      err.vidmolyUnconfirmedCode = true;
      throw err;
    }
    return {
      file_code: 'beta12345678',
      download_url: 'https://vidmoly.me/w/beta12345678',
      embed_url: 'https://vidmoly.me/embed-beta12345678.html'
    };
  };

  const accounts = [
    { id: 'vm-acc-1', label: 'UserAlpha', enabled: true, authType: 'login', username: 'UserAlpha', password: 'pw1' },
    { id: 'vm-acc-2', label: 'useralpha', enabled: true, authType: 'login', username: 'useralpha', password: 'pw1' },
    { id: 'vm-acc-3', label: 'UserBeta', enabled: true, authType: 'login', username: 'UserBeta', password: 'pw2' }
  ];
  const rotMgr = new UploadManager(
    { 'vidmoly.me': { parallelCount: 1, retries: 3 } },
    {},
    { 'vidmoly.me': accounts }
  );
  rotMgr._sleepUntilAbortOrStop = async () => {};
  const pausedEvents = [];
  rotMgr.on('account-paused', (ev) => pausedEvents.push(ev));

  let rotSummary = null;
  rotMgr.once('batch-done', (s) => { rotSummary = s; });
  await rotMgr.startBatch([
    { jobId: 'j-rot-1', hoster: 'vidmoly.me', accountId: 'vm-acc-1', username: 'UserAlpha', password: 'pw1', file: sampleFile },
    { jobId: 'j-rot-2', hoster: 'vidmoly.me', accountId: 'vm-acc-1', username: 'UserAlpha', password: 'pw1', file: sampleFile },
    { jobId: 'j-rot-3', hoster: 'vidmoly.me', accountId: 'vm-acc-1', username: 'UserAlpha', password: 'pw1', file: sampleFile }
  ]);
  assert.equal(rotSummary.succeeded, 3);
  assert.equal(rotSummary.failed, 0);
  assert.deepEqual(attemptLog, ['UserAlpha', 'useralpha', 'UserBeta', 'UserAlpha', 'useralpha', 'UserBeta', 'UserBeta']);
  assert.deepEqual(pausedEvents, [
    { hoster: 'vidmoly.me', accountId: 'vm-acc-1', mode: 'cooldown' },
    { hoster: 'vidmoly.me', accountId: 'vm-acc-2', mode: 'cooldown' }
  ]);

  const cf403 = new Error('Vidmoly Upload: Cloudflare-Schutzseite (HTTP 403)');
  cf403.httpStatus = 403;
  cf403.transientNetwork = true;
  assert.equal(rotMgr._isVidmolyAuthError(cf403), false);

  const unconfirmedMgr = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 3 } },
    {},
    { 'doodstream.com': [{ id: 'd1', enabled: true, apiKey: 'k1' }] }
  );
  unconfirmedMgr._sleepUntilAbortOrStop = async () => {};
  let unconfirmedCalls = 0;
  unconfirmedMgr._executeUpload = async () => {
    unconfirmedCalls += 1;
    if (unconfirmedCalls === 1) {
      assertUploadConfirmation({ file_code: 'bad.name.mkv', download_url: 'https://doodstream.com/d/bad.name.mkv' }, 'doodstream.com');
    }
    return { file_code: 'dood12345678', download_url: 'https://doodstream.com/d/dood12345678', embed_url: 'https://doodstream.com/e/dood12345678' };
  };
  let unconfirmedSummary = null;
  unconfirmedMgr.once('batch-done', (s) => { unconfirmedSummary = s; });
  await unconfirmedMgr.startBatch([{ jobId: 'j-unconf', hoster: 'doodstream.com', accountId: 'd1', apiKey: 'k1', file: sampleFile }]);
  assert.equal(unconfirmedCalls, 2);
  assert.equal(unconfirmedSummary.succeeded, 1);

  const outageMgr = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 3 } },
    {},
    { 'doodstream.com': [{ id: 'd1', enabled: true, apiKey: 'k1' }] }
  );
  outageMgr._sleepUntilAbortOrStop = async () => {};
  let outageCalls = 0;
  outageMgr._executeUpload = async () => {
    outageCalls += 1;
    const err = new Error('Kein Upload-Server erhalten: No servers available');
    err.hosterTransient = true;
    throw err;
  };
  let outageSummary = null;
  outageMgr.once('batch-done', (s) => { outageSummary = s; });
  await outageMgr.startBatch([{ jobId: 'j-outage', hoster: 'doodstream.com', accountId: 'd1', apiKey: 'k1', file: sampleFile }]);
  assert.equal(outageCalls, 1);
  assert.equal(outageSummary.failed, 1);
});

test('VidmolyUploader uses /api/files for VM list and classifies quota-exhausted filename-echo uploads as storageFull', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-vm-quota-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const sampleFile = path.join(tempDir, 'Example.Show.S02E85.720p.BluRay.x264-GRP.mkv');
  fs.writeFileSync(sampleFile, Buffer.alloc(1024 * 64, 5));

  const seenUrls = [];
  const vmList = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  vmList._fetch = async (url) => {
    seenUrls.push(String(url));
    return makeFetchResponse({
      status: 1,
      page: 1,
      files: [
        { file_code: 'code00000001', title_txt: 'Example Show S02E85 720p BluRay x264-GRP', file_size_txt: '64 KB' },
        { file_code: 'code00000002', title_txt: 'Example Show S02E85 720p BluRay x264-GRP', file_size_txt: '900 MB' }
      ]
    }, 200, { 'content-type': 'application/json' });
  };
  const listed = await vmList._fetchVmList();
  assert.equal(listed.length, 2);
  assert.match(seenUrls[0], /\/api\/files\?page=1&per=100/);
  const matched = await vmList._resolveUploadedFileFromVmApi(path.basename(sampleFile), new Set(), undefined, { maxAttempts: 1, fileSize: 64 * 1024 });
  assert.equal(matched.file_code, 'code00000001');

  let postCount = 0;
  const server = createTrackedHttpServer((req, res) => {
    postCount += 1;
    req.resume();
    req.once('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'OK', file_code: path.basename(sampleFile), msg: 'Upload Completed' }));
    });
  });
  const port = await server.listen();
  t.after(() => server.close());

  const vmFullAfter = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  vmFullAfter.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
  vmFullAfter._captureVmFileCodes = async () => new Set();
  vmFullAfter._resolveUploadedFileFromVmApi = async () => null;
  vmFullAfter._fetch = async () => makeFetchResponse({
    user: { usr_disk_used: 5242879990, usr_disk_space: 5000 }
  }, 200, { 'content-type': 'application/json' });

  await assert.rejects(() => vmFullAfter.upload(sampleFile), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    assert.match(err.message, /Speicherplatz des Accounts voll/i);
    return true;
  });
  assert.equal(postCount, 1);

  const vmFullBefore = new VidmolyUploader({
    cookies: [['vidmoly_session', 's1']],
    csrfToken: 'c1',
    userId: '1',
    _lastStorageQuota: { usedBytes: 5000 * 1024 * 1024 * 1024 - 1024, totalBytes: 5000 * 1024 * 1024 * 1024, freeBytes: 1024, spaceGb: 5000, usedKb: 5242879999 }
  });
  vmFullBefore.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
  vmFullBefore._fetch = async () => makeFetchResponse({
    user: { usr_disk_used: 5242879999, usr_disk_space: 5000 }
  }, 200, { 'content-type': 'application/json' });

  await assert.rejects(() => vmFullBefore.upload(sampleFile), (err) => {
    assert.equal(err.storageFull, true);
    assert.equal(err.accountError, true);
    return true;
  });
  assert.equal(postCount, 1);

  const vmUnlimited = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  vmUnlimited.getUploadParams = async () => ({ uploadUrl: `http://127.0.0.1:${port}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
  vmUnlimited._captureVmFileCodes = async () => new Set();
  vmUnlimited._resolveUploadedFileFromVmApi = async () => null;
  vmUnlimited._fetch = async () => makeFetchResponse({
    user: { usr_disk_used: 999999999, usr_disk_space: 0 }
  }, 200, { 'content-type': 'application/json' });

  await assert.rejects(() => vmUnlimited.upload(sampleFile), (err) => {
    assert.equal(err.vidmolyUnconfirmedCode, true);
    assert.notEqual(err.storageFull, true);
    return true;
  });
  assert.equal(postCount, 2);
});
