'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const DoodstreamUploader = require('../lib/doodstream-upload');
const hosters = require('../lib/hosters');
const UploadManager = require('../lib/upload-manager');

function makeResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) || null,
      getSetCookie: () => {
        const raw = headerMap.get('set-cookie');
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

test('DoodstreamUploader.cloneSession preserves cookies, sessId, and apiKey', () => {
  const original = new DoodstreamUploader();
  original.cookies.set('xfss', 'cookie-val-1');
  original.sessId = 'sess-abc-123';
  original.apiKey = 'key-preserved-9999999999';

  const cloned = original.cloneSession();
  assert.equal(cloned.sessId, 'sess-abc-123');
  assert.equal(cloned.apiKey, 'key-preserved-9999999999');
  assert.equal(cloned.cookies.get('xfss'), 'cookie-val-1');

  cloned.cookies.set('xfss', 'mutated');
  cloned.apiKey = 'mutated-key';
  assert.equal(original.cookies.get('xfss'), 'cookie-val-1');
  assert.equal(original.apiKey, 'key-preserved-9999999999');

  const restored = new DoodstreamUploader({
    cookies: [['xfss', 'restored-cookie']],
    sessId: 'sess-restored',
    apiKey: 'key-restored-1111111111'
  });
  assert.equal(restored.cookies.get('xfss'), 'restored-cookie');
  assert.equal(restored.sessId, 'sess-restored');
  assert.equal(restored.apiKey, 'key-restored-1111111111');
});

test('DoodstreamUploader.login retries transient network and HTTP 5xx errors and respects abort signal', async () => {
  const originalFetch = global.fetch;
  const uploader = new DoodstreamUploader();
  uploader._sleep = async (_ms, sig) => {
    if (sig && sig.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
  };

  let loginCalls = 0;
  try {
    global.fetch = async (url) => {
      const href = String(url);
      if (href === 'https://doodstream.com') {
        return makeResponse('<html>home</html>', 200, { 'set-cookie': 'lang=english; Path=/' });
      }
      if (href.includes('op=login_ajax')) {
        loginCalls += 1;
        if (loginCalls === 1) {
          const err = new Error('read ECONNRESET');
          err.code = 'ECONNRESET';
          throw err;
        }
        if (loginCalls === 2) {
          return makeResponse('Bad Gateway', 502);
        }
        return makeResponse({ status: 'success' }, 200, { 'set-cookie': 'xfss=session-token; Path=/' });
      }
      if (href.includes('op=upload')) {
        return makeResponse('<input type="hidden" name="sess_id" value="sess-after-retry">', 200);
      }
      throw new Error(`Unexpected URL: ${href}`);
    };

    await uploader.login('demo-user', 'demo-pass');
    assert.equal(loginCalls, 3);
    assert.equal(uploader.sessId, 'sess-after-retry');
    assert.equal(uploader.cookies.get('xfss'), 'session-token');

    const abortController = new AbortController();
    abortController.abort();
    const abortedUploader = new DoodstreamUploader();
    abortedUploader.cookies.set('lang', 'english');
    let abortedFetchCalls = 0;
    global.fetch = async () => {
      abortedFetchCalls += 1;
      return makeResponse({ status: 'success' }, 200);
    };
    await assert.rejects(
      () => abortedUploader.login('demo-user', 'demo-pass', '123456', abortController.signal),
      (err) => err && err.name === 'AbortError'
    );
    assert.equal(abortedFetchCalls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('DoodstreamUploader.upload configures 30-minute headersTimeout matching bodyTimeout', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'doodstream-upload.js'), 'utf8');
  assert.match(source, /const UPLOAD_TIMEOUT = 1800000;/);
  assert.match(source, /bodyTimeout:\s*UPLOAD_TIMEOUT,\s*headersTimeout:\s*UPLOAD_TIMEOUT/);
  assert.doesNotMatch(source, /headersTimeout:\s*60000/);
});

test('hosters.getUploadServer never reuses stale doodstream.com node and enforces 5-minute TTL for other hosters', async () => {
  const {
    getUploadServer,
    LAST_UPLOAD_SERVERS,
    LAST_UPLOAD_SERVER_TTL_MS,
    SERVER_LOOKUP_RETRY
  } = hosters.__test;
  const originalFetch = global.fetch;
  const prevAttempts = SERVER_LOOKUP_RETRY.attempts;
  const prevDelay = SERVER_LOOKUP_RETRY.delayMs;

  SERVER_LOOKUP_RETRY.attempts = 1;
  SERVER_LOOKUP_RETRY.delayMs = 1;

  try {
    LAST_UPLOAD_SERVERS.set('doodstream.com', {
      url: 'https://expired-node.cloudatacdn.com/upload/01',
      cachedAt: Date.now()
    });

    global.fetch = async () => makeResponse({ status: 200, msg: 'No servers available for uploads', result: null }, 200);

    await assert.rejects(
      () => getUploadServer('doodstream.com', hosters.HOSTER_CONFIGS['doodstream.com'], 'valid-key'),
      (err) => {
        assert.equal(err.hosterTransient, true);
        return true;
      }
    );

    LAST_UPLOAD_SERVERS.delete('voe.sx');
    global.fetch = async () => makeResponse({ status: 200, result: 'https://node1.voe.sx/upload' }, 200);
    const freshVoe = await getUploadServer('voe.sx', hosters.HOSTER_CONFIGS['voe.sx'], 'voe-key');
    assert.equal(freshVoe, 'https://node1.voe.sx/upload');
    const cachedVoe = LAST_UPLOAD_SERVERS.get('voe.sx');
    assert.equal(typeof cachedVoe, 'object');
    assert.equal(cachedVoe.url, 'https://node1.voe.sx/upload');
    assert.equal(typeof cachedVoe.cachedAt, 'number');

    global.fetch = async () => makeResponse({ status: 200, msg: 'Server busy, try again', result: null }, 200);
    const reusedVoe = await getUploadServer('voe.sx', hosters.HOSTER_CONFIGS['voe.sx'], 'voe-key');
    assert.equal(reusedVoe, 'https://node1.voe.sx/upload');

    assert.equal(LAST_UPLOAD_SERVER_TTL_MS, 5 * 60 * 1000);
    LAST_UPLOAD_SERVERS.set('voe.sx', {
      url: 'https://node1.voe.sx/upload',
      cachedAt: Date.now() - LAST_UPLOAD_SERVER_TTL_MS - 1000
    });

    await assert.rejects(
      () => getUploadServer('voe.sx', hosters.HOSTER_CONFIGS['voe.sx'], 'voe-key'),
      (err) => {
        assert.equal(err.hosterTransient, true);
        return true;
      }
    );
    assert.equal(LAST_UPLOAD_SERVERS.has('voe.sx'), false);
  } finally {
    global.fetch = originalFetch;
    SERVER_LOOKUP_RETRY.attempts = prevAttempts;
    SERVER_LOOKUP_RETRY.delayMs = prevDelay;
    LAST_UPLOAD_SERVERS.delete('doodstream.com');
    LAST_UPLOAD_SERVERS.delete('voe.sx');
  }
});

test('UploadManager._getBaseline evicts null result from _baselineCache and caches non-null Set', async () => {
  let calls = 0;
  const manager = new UploadManager({}, {}, {}, {
    prefetchBaseline: async () => {
      calls += 1;
      if (calls === 1) return null;
      return new Set(['filecode01']);
    }
  });

  const first = await manager._getBaseline('doodstream.com', 'k1');
  assert.equal(first, null);
  assert.equal(manager._baselineCache.size, 0);
  assert.equal(calls, 1);

  const second = await manager._getBaseline('doodstream.com', 'k1');
  assert.ok(second instanceof Set);
  assert.equal(second.has('filecode01'), true);
  assert.equal(manager._baselineCache.size, 1);
  assert.equal(calls, 2);

  const third = await manager._getBaseline('doodstream.com', 'k1');
  assert.equal(third, second);
  assert.equal(calls, 2);
});

test('UploadManager derives Doodstream API key via acquireDoodstreamSession (OTP-safe) and uploads via API path', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-dood-api-'));
  t.after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });
  const file1 = path.join(tmpDir, 'ep01.mkv');
  const file2 = path.join(tmpDir, 'ep02.mkv');
  await fsp.writeFile(file1, Buffer.from('video-bytes-1'));
  await fsp.writeFile(file2, Buffer.from('video-bytes-2'));

  let acquireCalls = 0;
  let deriveCalls = 0;
  let webUploadCalls = 0;
  const apiUploadCalls = [];

  const manager = new UploadManager(
    { 'doodstream.com': { parallelCount: 2, retries: 0 } },
    {},
    {},
    {
      acquireDoodstreamSession: async () => {
        acquireCalls += 1;
        return {
          apiKey: '',
          async deriveApiKey() {
            deriveCalls += 1;
            return 'derivedkey1234567890abcd';
          },
          async upload() {
            webUploadCalls += 1;
            return {
              download_url: 'https://doodstream.com/d/webfallback1',
              embed_url: 'https://doodstream.com/e/webfallback1',
              file_code: 'webfallback1'
            };
          }
        };
      },
      prefetchBaseline: async () => new Set(['oldcode001']),
      uploadFile: async (hoster, filePath, apiKey, _progressCb, _signal, _throttle, opts) => {
        apiUploadCalls.push({ hoster, filePath, apiKey, hasBaseline: opts && opts.doodBaseline instanceof Set });
        const idx = apiUploadCalls.length;
        return {
          download_url: `https://doodstream.com/d/apicodes000${idx}`,
          embed_url: `https://doodstream.com/e/apicodes000${idx}`,
          file_code: `apicodes000${idx}`
        };
      }
    }
  );

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });

  await manager.startBatch([
    { jobId: 'j1', hoster: 'doodstream.com', accountId: 'dood-acc-1', username: 'u@example.test', password: 'pw', file: file1 },
    { jobId: 'j2', hoster: 'doodstream.com', accountId: 'dood-acc-1', username: 'u@example.test', password: 'pw', file: file2 }
  ]);

  assert.ok(summary);
  assert.equal(summary.succeeded, 2);
  assert.equal(summary.failed, 0);
  assert.equal(acquireCalls, 1);
  assert.equal(deriveCalls, 1);
  assert.equal(webUploadCalls, 0);
  assert.equal(apiUploadCalls.length, 2);
  assert.equal(apiUploadCalls[0].apiKey, 'derivedkey1234567890abcd');
  assert.equal(apiUploadCalls[0].hasBaseline, true);
  assert.equal(manager._doodDerivedApiKeys.get('dood-acc-1'), 'derivedkey1234567890abcd');
});

test('UploadManager falls back to DoodstreamUploader web upload on derivation failure and clears cached key on doodapi auth rejection', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-dood-fb-'));
  t.after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });
  const fileA = path.join(tmpDir, 'fallbackA.mkv');
  const fileB = path.join(tmpDir, 'fallbackB.mkv');
  await fsp.writeFile(fileA, Buffer.from('video-bytes-a'));
  await fsp.writeFile(fileB, Buffer.from('video-bytes-b'));

  let webUploadsA = 0;
  let apiUploadsA = 0;
  const managerA = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    {},
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() {
          return null;
        },
        async upload() {
          webUploadsA += 1;
          return {
            download_url: 'https://doodstream.com/d/webcode0001',
            embed_url: 'https://doodstream.com/e/webcode0001',
            file_code: 'webcode0001'
          };
        }
      }),
      uploadFile: async () => {
        apiUploadsA += 1;
        throw new Error('should not call API upload when derivation returns null');
      }
    }
  );

  let summaryA = null;
  managerA.once('batch-done', (s) => { summaryA = s; });
  await managerA.startBatch([
    { jobId: 'ja1', hoster: 'doodstream.com', accountId: 'dood-no-key', username: 'u@example.test', password: 'pw', file: fileA }
  ]);
  assert.equal(summaryA.succeeded, 1);
  assert.equal(apiUploadsA, 0);
  assert.equal(webUploadsA, 1);
  assert.equal(managerA._doodDerivedApiKeys.get('dood-no-key'), '');

  let webUploadsB = 0;
  let apiUploadsB = 0;
  const managerB = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    {},
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() {
          return 'rejectedkey1234567890abcd';
        },
        async upload() {
          webUploadsB += 1;
          return {
            download_url: 'https://doodstream.com/d/webcode0002',
            embed_url: 'https://doodstream.com/e/webcode0002',
            file_code: 'webcode0002'
          };
        }
      }),
      prefetchBaseline: async () => new Set(),
      uploadFile: async () => {
        apiUploadsB += 1;
        const err = new Error('403 Wrong Auth');
        err.accountError = true;
        throw err;
      }
    }
  );

  let summaryB = null;
  managerB.once('batch-done', (s) => { summaryB = s; });
  await managerB.startBatch([
    { jobId: 'jb1', hoster: 'doodstream.com', accountId: 'dood-bad-key', username: 'u@example.test', password: 'pw', file: fileB }
  ]);
  assert.equal(summaryB.succeeded, 1);
  assert.equal(apiUploadsB, 1);
  assert.equal(webUploadsB, 1);
  assert.equal(managerB._doodDerivedApiKeys.has('dood-bad-key'), false);
});

test('UploadManager._isHosterTransientError matches German umlaut zurück', () => {
  const manager = new UploadManager({}, {}, {});
  assert.equal(manager._isHosterTransientError(new Error('Doodstream Upload: Server gab leeren Link zurück')), true);
});

test('UploadManager does not fall back to web upload when derived-key API upload reports storageFull', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-dood-full-'));
  t.after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });
  const filePath = path.join(tmpDir, 'full.mkv');
  await fsp.writeFile(filePath, Buffer.from('video-bytes-full'));

  let webUploads = 0;
  const manager = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    {},
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() {
          return 'storagefullkey1234567890';
        },
        async upload() {
          webUploads += 1;
          return {
            download_url: 'https://doodstream.com/d/shouldnotrun',
            embed_url: 'https://doodstream.com/e/shouldnotrun',
            file_code: 'shouldnotrun'
          };
        }
      }),
      prefetchBaseline: async () => new Set(),
      uploadFile: async () => {
        const err = new Error('Not enough disk space');
        err.storageFull = true;
        err.accountError = true;
        throw err;
      }
    }
  );

  let summary = null;
  manager.once('batch-done', (s) => { summary = s; });
  await manager.startBatch([
    { jobId: 'jf1', hoster: 'doodstream.com', accountId: 'dood-full-1', username: 'u@example.test', password: 'pw', file: filePath }
  ]);

  assert.equal(summary.succeeded, 0);
  assert.equal(summary.failed, 1);
  assert.equal(webUploads, 0);
  assert.equal(manager._doodDerivedApiKeys.has('dood-full-1'), false);
});
