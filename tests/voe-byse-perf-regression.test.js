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

const VoeUploader = require('../lib/voe-upload');
const hosters = require('../lib/hosters');
const UploadManager = require('../lib/upload-manager');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHtmlRes(status, html, headers = {}, finalUrl = '') {
  return {
    status,
    headers: new globalThis.Headers({ 'content-type': 'text/html; charset=utf-8', ...headers }),
    url: finalUrl,
    async text() {
      return html;
    }
  };
}

function makeJsonRes(status, payload, headers = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    status,
    headers: new globalThis.Headers({ 'content-type': 'application/json', ...headers }),
    async text() {
      return body;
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

function makeMegaTask(index, hoster, prefix = 'NODE') {
  const nodeId = `${prefix}${String(index).padStart(4, '0')}`;
  const canonicalFileKey = `mega://file/${nodeId}`;
  return {
    jobId: `job-${prefix}-${index}-${hoster}`,
    hoster,
    accountId: `acc-${hoster}`,
    file: canonicalFileKey,
    sourceType: 'mega',
    megaMeta: {
      nodeId,
      folderId: null,
      fileName: `${prefix}_${String(index).padStart(2, '0')}.mkv`,
      fileSize: 1024,
      sourceKind: 'file',
      canonicalFileKey,
      rawUrl: `https://mega.nz/file/${nodeId}#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      redactedUrl: `https://mega.nz/file/${nodeId}#<redacted>`
    }
  };
}

test('HTTP keep-alive options match 30s/60s with tuned sockets in lib/voe-upload.js and lib/hosters.js', () => {
  const expectedConnect = {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: 256 * 1024
  };
  assert.deepEqual(VoeUploader.__test.UPLOAD_AGENT_OPTIONS, {
    connectTimeout: 15_000,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    connect: expectedConnect
  });
  assert.deepEqual(hosters.__test.UPLOAD_AGENT_OPTIONS, {
    connectTimeout: 15_000,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    connect: expectedConnect
  });
});

test('VOE _captureFileCodes coalesces 25 parallel calls, appends confirmed file_codes locally, isolates sessions, and expires on TTL', async (t) => {
  const origTtl = VoeUploader.__test.cacheConfig.fileCodesTtlMs;
  t.after(() => {
    VoeUploader.__test.cacheConfig.fileCodesTtlMs = origTtl;
    VoeUploader.clearControlCaches();
  });
  VoeUploader.clearControlCaches();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-fc-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'Episode_01.mkv');
  await fsp.writeFile(sampleFile, Buffer.alloc(2048, 0x33));

  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ file_code: 'confirmed01' }));
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  let listCallsAccA = 0;
  let listCallsAccB = 0;
  const gate = createDeferred();

  const attachFetch = (voe, accountTag) => {
    voe._fetch = async (url) => {
      if (url.includes('/api2/my-files')) {
        if (accountTag === 'A') {
          listCallsAccA += 1;
          if (listCallsAccA === 1) await gate.promise;
          return makeJsonRes(200, { data: [{ file_code: `initA${listCallsAccA}`, title: 'Existing A' }] });
        }
        listCallsAccB += 1;
        return makeJsonRes(200, { data: [{ file_code: 'initB1', title: 'Existing B' }] });
      }
      if (url.endsWith('/file-upload')) {
        return makeHtmlRes(200, '<meta name="csrf-token" content="csrf-fc">', {}, 'https://voe.sx/file-upload');
      }
      if (url.endsWith('/engine/delivery-node')) {
        return makeJsonRes(200, { success: true, server: `http://127.0.0.1:${port}/up`, session_id: 'sid-1' });
      }
      return makeJsonRes(404, {});
    };
    return voe;
  };

  const baseA = new VoeUploader({ cookies: [['voe_session', 'sess-A']], sessionKey: 'account:acc-A' });
  const clones = Array.from({ length: 25 }, () => attachFetch(baseA.cloneSession(), 'A'));
  const pendingAll = Promise.all(clones.map((c) => c._captureFileCodes()));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(listCallsAccA, 1);
  gate.resolve();
  const sets = await pendingAll;
  assert.equal(sets.length, 25);
  assert.equal(listCallsAccA, 1);
  for (const s of sets) {
    assert.equal(s.has('initA1'), true);
  }

  sets[0].add('mutated-locally-only');
  const cachedAfterMutation = await clones[1]._captureFileCodes();
  assert.equal(cachedAfterMutation.has('mutated-locally-only'), false);
  assert.equal(listCallsAccA, 1);

  const otherAcc = attachFetch(new VoeUploader({ cookies: [['voe_session', 'sess-B']], sessionKey: 'account:acc-B' }), 'B');
  const setB = await otherAcc._captureFileCodes();
  assert.equal(setB.has('initB1'), true);
  assert.equal(setB.has('initA1'), false);
  assert.equal(listCallsAccB, 1);

  const uploaded = await clones[0].upload(sampleFile);
  assert.equal(uploaded.file_code, 'confirmed01');
  assert.equal(listCallsAccA, 1);

  const afterUploadCodes = await clones[2]._captureFileCodes();
  assert.equal(afterUploadCodes.has('initA1'), true);
  assert.equal(afterUploadCodes.has('confirmed01'), true);
  assert.equal(listCallsAccA, 1);

  VoeUploader.__test.cacheConfig.fileCodesTtlMs = 15;
  await new Promise((r) => setTimeout(r, 25));
  const refreshed = await clones[3]._captureFileCodes();
  assert.equal(listCallsAccA, 2);
  assert.equal(refreshed.has('initA2'), true);
});

test('VOE unclear confirmation fallback recovers new file and refreshes or invalidates file_codes cache cleanly', async (t) => {
  t.after(() => VoeUploader.clearControlCaches());
  VoeUploader.clearControlCaches();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-fb-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const file1 = path.join(tmpDir, 'Fallback_Show_S01E01.mkv');
  const file2 = path.join(tmpDir, 'Missing_Show_S01E02.mkv');
  await fsp.writeFile(file1, Buffer.alloc(1024, 0x44));
  await fsp.writeFile(file2, Buffer.alloc(1024, 0x45));

  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'ok' }));
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  let listCalls = 0;
  let serverFiles = [{ file_code: 'oldCode1', title: 'Old_Show' }];

  const makeUploader = () => {
    const voe = new VoeUploader({ cookies: [['voe_session', 'sess-fb']], sessionKey: 'account:acc-fb' });
    voe._sleep = async () => {};
    voe._fetch = async (url) => {
      if (url.includes('/api2/my-files')) {
        listCalls += 1;
        return makeJsonRes(200, { data: serverFiles });
      }
      if (url.endsWith('/file-upload')) {
        return makeHtmlRes(200, '<meta name="csrf-token" content="csrf-fb">', {}, 'https://voe.sx/file-upload');
      }
      if (url.endsWith('/engine/delivery-node')) {
        return makeJsonRes(200, { success: true, server: `http://127.0.0.1:${port}/up`, session_id: 'sid-fb' });
      }
      return makeJsonRes(404, {});
    };
    return voe;
  };

  const u1 = makeUploader();
  const initialCodes = await u1._captureFileCodes();
  assert.equal(initialCodes.has('oldCode1'), true);
  assert.equal(listCalls, 1);

  serverFiles = [
    { file_code: 'oldCode1', title: 'Old_Show' },
    { file_code: 'extCode9', title: 'External_File' },
    { file_code: 'recCode2', title: 'Fallback_Show_S01E01.mkv' }
  ];

  const recovered = await u1.upload(file1);
  assert.equal(recovered.file_code, 'recCode2');
  assert.equal(listCalls, 2);

  const syncedCodes = await makeUploader()._captureFileCodes();
  assert.equal(syncedCodes.has('oldCode1'), true);
  assert.equal(syncedCodes.has('extCode9'), true);
  assert.equal(syncedCodes.has('recCode2'), true);
  assert.equal(listCalls, 2);

  const u2 = makeUploader();
  await assert.rejects(
    () => u2.upload(file2),
    (err) => {
      assert.equal(err.hosterTransient, true);
      return true;
    }
  );
  const callsAfterFailedFallback = listCalls;
  await makeUploader()._captureFileCodes();
  assert.equal(listCalls, callsAfterFailedFallback + 1);
});

test('VOE _getUploadParams coalesces 25 parallel calls, caches by TTL, and invalidates + retries once on 419/403 in delivery-node and POST', async (t) => {
  const origTtl = VoeUploader.__test.cacheConfig.uploadParamsTtlMs;
  t.after(() => {
    VoeUploader.__test.cacheConfig.uploadParamsTtlMs = origTtl;
    VoeUploader.clearControlCaches();
  });
  VoeUploader.clearControlCaches();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-csrf-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'Clip.mkv');
  await fsp.writeFile(sampleFile, Buffer.alloc(1024, 0x55));

  let postCalls = 0;
  let postMode = 'ok';
  const mockServer = createTrackedHttpServer((req, res) => {
    const csrf = req.headers['x-csrf-token'];
    req.resume();
    req.once('end', () => {
      postCalls += 1;
      if (postMode === 'reject-v2' && csrf === 'csrf-v2') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'CSRF token mismatch' }));
        return;
      }
      if (postMode === 'always-419') {
        res.writeHead(419, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Page Expired' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ file_code: `ok-${csrf}` }));
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  let paramFetches = 0;
  let deliveryCalls = 0;
  let rejectDeliveryV1 = false;
  const gate = createDeferred();

  const attachMocks = (voe) => {
    voe._fetch = async (url, opts = {}) => {
      if (url.endsWith('/file-upload')) {
        paramFetches += 1;
        const seq = paramFetches;
        if (seq === 1) await gate.promise;
        return makeHtmlRes(200, `<meta name="csrf-token" content="csrf-v${seq}">`, {}, 'https://voe.sx/file-upload');
      }
      if (url.endsWith('/engine/delivery-node')) {
        deliveryCalls += 1;
        const tok = opts.headers && opts.headers['X-CSRF-TOKEN'];
        if (rejectDeliveryV1 && tok === 'csrf-v1') {
          return makeJsonRes(419, { success: false, message: 'CSRF token mismatch' });
        }
        return makeJsonRes(200, { success: true, server: `http://127.0.0.1:${port}/up`, session_id: `sid-${tok}` });
      }
      if (url.includes('/api2/my-files')) {
        return makeJsonRes(200, { data: [] });
      }
      return makeJsonRes(404, {});
    };
    return voe;
  };

  const base = new VoeUploader({ cookies: [['voe_session', 'sess-csrf']], sessionKey: 'account:acc-csrf' });
  const clones = Array.from({ length: 25 }, () => attachMocks(base.cloneSession()));
  const pendingParams = Promise.all(clones.map((c) => c._getUploadParams()));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(paramFetches, 1);
  gate.resolve();
  const paramsList = await pendingParams;
  assert.equal(paramFetches, 1);
  for (const p of paramsList) {
    assert.equal(p.csrfToken, 'csrf-v1');
  }

  const cachedHit = await clones[0]._getUploadParams();
  assert.equal(cachedHit.csrfToken, 'csrf-v1');
  assert.equal(cachedHit.fromCache, true);
  assert.equal(paramFetches, 1);

  rejectDeliveryV1 = true;
  const resAfterDelivery419 = await clones[1].upload(sampleFile);
  assert.equal(resAfterDelivery419.file_code, 'ok-csrf-v2');
  assert.equal(paramFetches, 2);
  assert.equal(deliveryCalls, 2);
  assert.equal(postCalls, 1);

  postMode = 'reject-v2';
  const resAfterPost403 = await clones[2].upload(sampleFile);
  assert.equal(resAfterPost403.file_code, 'ok-csrf-v3');
  assert.equal(paramFetches, 3);
  assert.equal(postCalls, 3);

  postMode = 'always-419';
  const postCallsBeforePersistent = postCalls;
  await assert.rejects(
    () => clones[3].upload(sampleFile),
    (err) => {
      assert.equal(err.httpStatus, 419);
      assert.equal(err.accountError, true);
      return true;
    }
  );
  assert.equal(paramFetches, 4);
  assert.equal(postCalls, postCallsBeforePersistent + 2);
  assert.equal(VoeUploader.__test.uploadParamsCache.has('account:acc-csrf'), false);

  postMode = 'ok';
  VoeUploader.__test.cacheConfig.uploadParamsTtlMs = 15;
  const freshNow = await clones[4]._getUploadParams();
  assert.equal(freshNow.csrfToken, 'csrf-v5');
  assert.equal(paramFetches, 5);
  await new Promise((r) => setTimeout(r, 25));
  const afterTtl = await clones[4]._getUploadParams();
  assert.equal(afterTtl.csrfToken, 'csrf-v6');
  assert.equal(paramFetches, 6);
});

test('BYSE findAttachmentVoidPatches caches by filePath|size|mtimeMs, coalesces parallel calls, skips errors, and bounds Map to 500 entries', async (t) => {
  t.after(() => hosters.__test.clearAttachmentVoidPatchesCache());
  hosters.__test.clearAttachmentVoidPatchesCache();

  const { getCachedAttachmentVoidPatches, ATTACHMENT_VOID_PATCHES_CACHE, ATTACHMENT_VOID_PATCHES_MAX_ENTRIES } = hosters.__test;
  assert.equal(ATTACHMENT_VOID_PATCHES_MAX_ENTRIES, 500);

  let finderCalls = 0;
  const gate = createDeferred();
  const fakeFinder = async () => {
    finderCalls += 1;
    if (finderCalls === 1) await gate.promise;
    return [{ offset: 12, bytes: Buffer.from([0xec, 0x80]) }];
  };

  const stat1 = { size: 4096, mtimeMs: 1700000001000 };
  const parallel = Promise.all(
    Array.from({ length: 10 }, () => getCachedAttachmentVoidPatches('C:\\mkv\\ep1.mkv', stat1, fakeFinder))
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(finderCalls, 1);
  gate.resolve();
  const results = await parallel;
  assert.equal(finderCalls, 1);
  assert.equal(results.length, 10);
  assert.equal(results[0].length, 1);

  await getCachedAttachmentVoidPatches('C:\\mkv\\ep1.mkv', stat1, fakeFinder);
  assert.equal(finderCalls, 1);

  await getCachedAttachmentVoidPatches('C:\\mkv\\ep1.mkv', { size: 4096, mtimeMs: 1700000002000 }, fakeFinder);
  assert.equal(finderCalls, 2);

  await getCachedAttachmentVoidPatches('C:\\mkv\\ep1.mkv', { size: 8192, mtimeMs: 1700000002000 }, fakeFinder);
  assert.equal(finderCalls, 3);

  let errorAttempts = 0;
  const flakyFinder = async () => {
    errorAttempts += 1;
    if (errorAttempts === 1) throw new Error('EPERM transient');
    return [];
  };
  await assert.rejects(
    () => getCachedAttachmentVoidPatches('C:\\mkv\\flaky.mkv', { size: 100, mtimeMs: 1000 }, flakyFinder),
    /EPERM transient/
  );
  const recovered = await getCachedAttachmentVoidPatches('C:\\mkv\\flaky.mkv', { size: 100, mtimeMs: 1000 }, flakyFinder);
  assert.deepEqual(recovered, []);
  assert.equal(errorAttempts, 2);

  hosters.__test.clearAttachmentVoidPatchesCache();
  for (let i = 0; i < 505; i += 1) {
    await getCachedAttachmentVoidPatches(`C:\\mkv\\file_${i}.mkv`, { size: 1000 + i, mtimeMs: 5000 + i }, async () => []);
  }
  assert.equal(ATTACHMENT_VOID_PATCHES_CACHE.size, 500);
  assert.equal(ATTACHMENT_VOID_PATCHES_CACHE.has('C:\\mkv\\file_0.mkv|1000|5000'), false);
  assert.equal(ATTACHMENT_VOID_PATCHES_CACHE.has('C:\\mkv\\file_4.mkv|1004|5004'), false);
  assert.equal(ATTACHMENT_VOID_PATCHES_CACHE.has('C:\\mkv\\file_5.mkv|1005|5005'), true);
  assert.equal(ATTACHMENT_VOID_PATCHES_CACHE.has('C:\\mkv\\file_504.mkv|1504|5504'), true);

  hosters.__test.clearAttachmentVoidPatchesCache();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-byse-patch-e2e-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleMkv = path.join(tmpDir, 'clip.mkv');
  await fsp.writeFile(sampleMkv, Buffer.alloc(2048, 0x22));
  const st = await fsp.stat(sampleMkv);

  let serverPort = 0;
  const mockServer = createTrackedHttpServer((req, res) => {
    req.resume();
    req.once('end', () => {
      if (req.url && req.url.includes('/v2/uploads')) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            id: 'up-patch-1',
            part_size: 65536,
            parts: 1,
            parts_at_once: 1,
            part_url: `http://127.0.0.1:${serverPort}/up/part?n={n}`,
            state_url: `http://127.0.0.1:${serverPort}/up/state`,
            cancel_url: `http://127.0.0.1:${serverPort}/up/cancel`
          }
        }));
        return;
      }
      if (req.url && req.url.includes('/up/state')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'done', file_code: 'byse123' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  serverPort = await mockServer.listen();
  t.after(() => mockServer.close());

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    return origFetch(`http://127.0.0.1:${serverPort}${parsed.pathname}${parsed.search}`, init);
  };

  let realFinderCalls = 0;
  const hostersPath = require.resolve('../lib/hosters');
  const cachedHosters = require.cache[hostersPath];
  const origLoad = Module._load;
  delete require.cache[hostersPath];
  Module._load = function mockedLoad(requestName, parent, isMain) {
    if (requestName === 'undici') {
      const actual = origLoad.call(this, requestName, parent, isMain);
      return {
        ...actual,
        request: (url, opts) => {
          const parsed = new URL(String(url));
          const rewritten = `http://127.0.0.1:${serverPort}${parsed.pathname}${parsed.search}`;
          return realUndiciRequest(rewritten, opts);
        }
      };
    }
    if (requestName === './matroska-attachments' && parent && parent.filename === hostersPath) {
      const actual = origLoad.call(this, requestName, parent, isMain);
      return {
        ...actual,
        findAttachmentVoidPatches: async (...args) => {
          realFinderCalls += 1;
          return actual.findAttachmentVoidPatches(...args);
        }
      };
    }
    return origLoad.call(this, requestName, parent, isMain);
  };
  let isolatedHosters;
  try {
    isolatedHosters = require(hostersPath);
  } finally {
    Module._load = origLoad;
    if (cachedHosters) require.cache[hostersPath] = cachedHosters;
  }

  const res1 = await isolatedHosters.uploadFile('byse.sx', sampleMkv, 'key-patch-e2e', null, null, null, {
    byseBaseline: new Set()
  });
  const res2 = await isolatedHosters.uploadFile('byse.sx', sampleMkv, 'key-patch-e2e', null, null, null, {
    byseBaseline: new Set()
  });
  assert.equal(res1.file_code, 'byse123');
  assert.equal(res2.file_code, 'byse123');
  assert.equal(realFinderCalls, 1);
  assert.equal(isolatedHosters.__test.ATTACHMENT_VOID_PATCHES_CACHE.has(`${sampleMkv}|${st.size}|${st.mtimeMs}`), true);
});

test('UploadManager prioritizes active warm local files (_activeLocalFileRefs) and aligns FIFO to oldest file in queue', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-warm-sched-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 4; i += 1) {
    const filePath = path.join(tmpDir, `Episode_${i}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const manager = new UploadManager(
    {
      'voe.sx': { parallelCount: 1, retries: 0 },
      'byse.sx': { parallelCount: 1, retries: 0 }
    },
    {},
    {},
    { maxLocalFileLead: 24, localLeadRecheckMs: 10 }
  );

  const voeStartedFile3 = createDeferred();
  const byseStartedFile1 = createDeferred();
  const releaseByseFile1 = createDeferred();
  const releaseVoeFile3 = createDeferred();
  const byseOrder = [];
  let maxActiveRefsOnFile3 = 0;

  manager._executeUpload = async (task) => {
    const key = manager._canonicalLocalFileKey(task.file);
    const refs = manager._activeLocalFileRefs.get(key) || 0;
    if (task.file === files[2]) {
      maxActiveRefsOnFile3 = Math.max(maxActiveRefsOnFile3, refs);
    }
    if (task.hoster === 'voe.sx' && task.file === files[2]) {
      voeStartedFile3.resolve();
      await releaseVoeFile3.promise;
    } else if (task.hoster === 'byse.sx') {
      byseOrder.push(path.basename(task.file));
      if (task.file === files[0]) {
        byseStartedFile1.resolve();
        await releaseByseFile1.promise;
      }
      if (task.file === files[2]) {
        releaseVoeFile3.resolve();
      }
    }
    return {
      download_url: `https://example.test/${task.hoster}/${path.basename(task.file)}`,
      embed_url: `https://example.test/e/${task.hoster}/${path.basename(task.file)}`,
      file_code: `${task.hoster}-${path.basename(task.file)}`
    };
  };

  const tasks = [
    { jobId: 'b-1', hoster: 'byse.sx', file: files[0] },
    { jobId: 'b-2', hoster: 'byse.sx', file: files[1] },
    { jobId: 'v-3', hoster: 'voe.sx', file: files[2] },
    { jobId: 'b-3', hoster: 'byse.sx', file: files[2] },
    { jobId: 'b-4', hoster: 'byse.sx', file: files[3] }
  ];

  const batchPromise = manager.startBatch(tasks);
  await Promise.all([voeStartedFile3.promise, byseStartedFile1.promise]);
  await new Promise((r) => setTimeout(r, 15));
  releaseByseFile1.resolve();
  await batchPromise;

  assert.deepEqual(byseOrder, ['Episode_1.mkv', 'Episode_3.mkv', 'Episode_2.mkv', 'Episode_4.mkv']);
  assert.equal(maxActiveRefsOnFile3, 2);
  assert.equal(manager._activeLocalFileRefs.size, 0);
  assert.equal(manager._unfinishedLocalFilesByHoster.size, 0);

  const fifoMgr = new UploadManager(
    {
      'voe.sx': { parallelCount: 1, retries: 0 },
      'byse.sx': { parallelCount: 1, retries: 0 }
    },
    {},
    {},
    { maxLocalFileLead: 24, localLeadRecheckMs: 10 }
  );
  const byseGate = createDeferred();
  const byseFirst = createDeferred();
  const byseFifoOrder = [];
  fifoMgr._executeUpload = async (task) => {
    if (task.hoster === 'byse.sx') {
      byseFifoOrder.push(path.basename(task.file));
      if (byseFifoOrder.length === 1) {
        byseFirst.resolve();
        await byseGate.promise;
      }
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };
  const fifoTasks = [
    { jobId: 'fv-1', hoster: 'voe.sx', file: files[0] },
    { jobId: 'fv-2', hoster: 'voe.sx', file: files[1] },
    { jobId: 'fv-3', hoster: 'voe.sx', file: files[2] },
    { jobId: 'fv-4', hoster: 'voe.sx', file: files[3] },
    { jobId: 'fb-4', hoster: 'byse.sx', file: files[3] },
    { jobId: 'fb-3', hoster: 'byse.sx', file: files[2] },
    { jobId: 'fb-2', hoster: 'byse.sx', file: files[1] },
    { jobId: 'fb-1', hoster: 'byse.sx', file: files[0] }
  ];
  const fifoBatch = fifoMgr.startBatch(fifoTasks);
  await byseFirst.promise;
  await new Promise((r) => setTimeout(r, 20));
  byseGate.resolve();
  await fifoBatch;
  assert.deepEqual(byseFifoOrder, ['Episode_4.mkv', 'Episode_1.mkv', 'Episode_2.mkv', 'Episode_3.mkv']);
});

test('UploadManager soft local file lead prefers shared/within-lead files without stalling fast hosters and stays 100% deadlock-free on pause, failure, stall, and globalSemaphore=1', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-lead-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 10; i += 1) {
    const filePath = path.join(tmpDir, `Show_${String(i).padStart(2, '0')}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const runSoftLeadTest = async () => {
    const mgr = new UploadManager(
      {
        'clouddrop.cc': { parallelCount: 1, retries: 0 },
        'voe.sx': { parallelCount: 1, retries: 0 }
      },
      {},
      {},
      { maxLocalFileLead: 3, localLeadRecheckMs: 15, localLeadPeerStallMs: 5000 }
    );
    const voeFile1Started = createDeferred();
    const voeFile1Gate = createDeferred();
    const voeRemainingGate = createDeferred();
    const clouddropAllDone = createDeferred();
    const clouddropCompleted = [];

    mgr._executeUpload = async (task) => {
      const idx = files.indexOf(task.file) + 1;
      if (task.hoster === 'voe.sx') {
        if (idx === 1) {
          voeFile1Started.resolve();
          await voeFile1Gate.promise;
        } else {
          await voeRemainingGate.promise;
        }
      } else {
        await new Promise((r) => setTimeout(r, 3));
        clouddropCompleted.push(idx);
        if (clouddropCompleted.length === 10) clouddropAllDone.resolve();
      }
      return {
        download_url: `https://example.test/${task.hoster}/${idx}`,
        embed_url: `https://example.test/e/${task.hoster}/${idx}`,
        file_code: `${task.hoster}-${idx}`
      };
    };

    const tasks = [];
    for (let i = 0; i < files.length; i += 1) {
      tasks.push({ jobId: `cd-${i + 1}`, hoster: 'clouddrop.cc', file: files[i] });
      tasks.push({ jobId: `voe-${i + 1}`, hoster: 'voe.sx', file: files[i] });
    }

    const batchPromise = mgr.startBatch(tasks);
    await voeFile1Started.promise;
    await Promise.race([
      clouddropAllDone.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Fast hoster stalled behind slow peer')), 2000))
    ]);

    assert.deepEqual(clouddropCompleted, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    voeFile1Gate.resolve();
    voeRemainingGate.resolve();
    await batchPromise;
    assert.equal(mgr._activeLocalFileRefs.size, 0);
  };
  await runSoftLeadTest();

  const runDeadlockFreeOnPeerFailure = async () => {
    const mgr = new UploadManager(
      {
        'clouddrop.cc': { parallelCount: 2, retries: 0 },
        'voe.sx': { parallelCount: 1, retries: 0 }
      },
      {},
      {},
      { maxLocalFileLead: 2, localLeadRecheckMs: 15 }
    );
    const voeFile1Started = createDeferred();
    const failVoeFile1 = createDeferred();
    let cdDone = 0;

    mgr._executeUpload = async (task) => {
      if (task.hoster === 'voe.sx') {
        if (task.file === files[0]) {
          voeFile1Started.resolve();
          await failVoeFile1.promise;
        }
        const err = new Error('VOE Account gesperrt');
        err.accountError = true;
        throw err;
      }
      await new Promise((r) => setTimeout(r, 2));
      cdDone += 1;
      return {
        download_url: `https://example.test/cd/${task.jobId}`,
        embed_url: `https://example.test/e/cd/${task.jobId}`,
        file_code: task.jobId
      };
    };

    const tasks = [];
    for (let i = 0; i < 8; i += 1) {
      tasks.push({ jobId: `f-cd-${i}`, hoster: 'clouddrop.cc', file: files[i] });
      tasks.push({ jobId: `f-voe-${i}`, hoster: 'voe.sx', accountId: 'voe-bad', file: files[i] });
    }

    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Deadlock on peer failure')), 4000);
      timer.unref();
    });
    const batchPromise = mgr.startBatch(tasks);
    await voeFile1Started.promise;
    await new Promise((r) => setTimeout(r, 40));
    failVoeFile1.resolve();
    await Promise.race([batchPromise, timeout]);
    assert.equal(cdDone, 8);
  };
  await runDeadlockFreeOnPeerFailure();

  const runDeadlockFreeOnPeerStall = async () => {
    const mgr = new UploadManager(
      {
        'clouddrop.cc': { parallelCount: 1, retries: 0 },
        'voe.sx': { parallelCount: 1, retries: 0 }
      },
      {},
      {},
      { maxLocalFileLead: 2, localLeadRecheckMs: 15, localLeadPeerStallMs: 60 }
    );
    const releaseStalledVoe = createDeferred();
    const allCdFinished = createDeferred();
    let cdCount = 0;

    mgr._executeUpload = async (task) => {
      if (task.hoster === 'voe.sx' && task.file === files[0]) {
        await releaseStalledVoe.promise;
      } else if (task.hoster === 'clouddrop.cc') {
        cdCount += 1;
        if (cdCount === 6) allCdFinished.resolve();
      }
      return {
        download_url: `https://example.test/${task.jobId}`,
        embed_url: `https://example.test/e/${task.jobId}`,
        file_code: task.jobId
      };
    };

    const tasks = [];
    for (let i = 0; i < 6; i += 1) {
      tasks.push({ jobId: `s-cd-${i}`, hoster: 'clouddrop.cc', file: files[i] });
      tasks.push({ jobId: `s-voe-${i}`, hoster: 'voe.sx', file: files[i] });
    }

    const batchPromise = mgr.startBatch(tasks);
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Deadlock on peer stall')), 3000);
      timer.unref();
    });
    await Promise.race([allCdFinished.promise, timeout]);
    assert.equal(cdCount, 6);
    releaseStalledVoe.resolve();
    await batchPromise;
  };
  await runDeadlockFreeOnPeerStall();

  const runDeadlockFreeWithGlobalLimitOne = async () => {
    const mgr = new UploadManager(
      {
        'clouddrop.cc': { parallelCount: 2, retries: 0 },
        'voe.sx': { parallelCount: 2, retries: 0 }
      },
      { parallelUploadCount: 1 },
      {},
      { maxLocalFileLead: 2, localLeadRecheckMs: 15 }
    );
    let done = 0;
    mgr._executeUpload = async (task) => {
      await new Promise((r) => setTimeout(r, 2));
      done += 1;
      return {
        download_url: `https://example.test/${task.jobId}`,
        embed_url: `https://example.test/e/${task.jobId}`,
        file_code: task.jobId
      };
    };
    const tasks = [];
    for (let i = 0; i < 6; i += 1) {
      tasks.push({ jobId: `g-cd-${i}`, hoster: 'clouddrop.cc', file: files[i] });
      tasks.push({ jobId: `g-voe-${i}`, hoster: 'voe.sx', file: files[i] });
    }
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Deadlock with globalSemaphore=1')), 4000);
      timer.unref();
    });
    await Promise.race([mgr.startBatch(tasks), timeout]);
    assert.equal(done, 12);
    assert.equal(mgr.globalSemaphore.active, 0);
  };
  await runDeadlockFreeWithGlobalLimitOne();
});

test('UploadManager bounds concurrent in-flight MEGA acquireStagedFile calls per hoster and avoids reverse-wave AB-BA deadlock', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-gate-'));
  t.after(() => fsp.rm(tempRoot, { recursive: true, force: true }));

  const stagedFile = path.join(tempRoot, 'staged.mkv');
  await fsp.writeFile(stagedFile, Buffer.alloc(1024, 0x61));

  const activeByHoster = { 'voe.sx': 0, 'doodstream.com': 0 };
  const peakByHoster = { 'voe.sx': 0, 'doodstream.com': 0 };
  const releaseAllStage = createDeferred();
  const reachedCap = createDeferred();

  const mockCoordinator = {
    _disposed: false,
    _plans: new Map(),
    setEntryUpdateListener() {},
    setDownloadFactory() {},
    registerFilePlan(key) {
      this._plans.set(key, { state: 'planned' });
    },
    kickPrefetch() {},
    async acquireReadyIfVerified() {
      return null;
    },
    getStagedIfReady() {
      return null;
    },
    async acquireStagedFile(_key, _dl, opts) {
      const h = opts.hoster;
      activeByHoster[h] = (activeByHoster[h] || 0) + 1;
      peakByHoster[h] = Math.max(peakByHoster[h] || 0, activeByHoster[h]);
      if (activeByHoster['voe.sx'] >= 16 && activeByHoster['doodstream.com'] >= 20) {
        reachedCap.resolve();
      }
      try {
        await releaseAllStage.promise;
        return { filePath: stagedFile, fileSize: 1024 };
      } finally {
        activeByHoster[h] -= 1;
      }
    },
    releaseHoster() {},
    cleanupBatch() {}
  };

  const capManager = new UploadManager(
    {
      'voe.sx': { parallelCount: 4, retries: 0 },
      'doodstream.com': { parallelCount: 10, retries: 0 }
    },
    {
      mega: {
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {},
    { megaStageCoordinator: mockCoordinator }
  );
  capManager._executeUpload = async (task) => ({
    download_url: `https://example.test/${task.jobId}`,
    embed_url: `https://example.test/e/${task.jobId}`,
    file_code: task.jobId
  });

  const stampedeTasks = [];
  for (let i = 1; i <= 80; i += 1) {
    stampedeTasks.push(makeMegaTask(i, 'voe.sx', 'VOE'));
    stampedeTasks.push(makeMegaTask(i, 'doodstream.com', 'DOOD'));
  }

  let capSummary = null;
  capManager.once('batch-done', (s) => { capSummary = s; });
  const stampedePromise = capManager.startBatch(stampedeTasks);

  await Promise.race([
    reachedCap.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Cap wait timeout')), 3000))
  ]);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(peakByHoster['voe.sx'], 16);
  assert.equal(peakByHoster['doodstream.com'], 20);
  assert.equal(capManager._megaStageGates['voe.sx'].pending, 64);
  assert.equal(capManager._megaStageGates['doodstream.com'].pending, 60);

  releaseAllStage.resolve();
  await stampedePromise;

  assert.ok(capSummary);
  assert.equal(capSummary.succeeded, 160);
  assert.equal(peakByHoster['voe.sx'], 16);
  assert.equal(peakByHoster['doodstream.com'], 20);
  assert.equal(capManager._megaStageGates['voe.sx'].active, 0);
  assert.equal(capManager._megaStageGates['voe.sx'].pending, 0);
  assert.equal(capManager._megaStageGates['doodstream.com'].active, 0);
  assert.equal(capManager._megaStageGates['doodstream.com'].pending, 0);

  const reverseRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-rev-'));
  t.after(() => fsp.rm(reverseRoot, { recursive: true, force: true }));

  const reverseManager = new UploadManager(
    {
      'voe.sx': { parallelCount: 2, retries: 0 },
      'doodstream.com': { parallelCount: 2, retries: 0 }
    },
    {
      mega: {
        maxConcurrentFiles: 2,
        maxActiveMegaDownloads: 2,
        maxDiskGb: 5,
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: reverseRoot
      }
    },
    {},
    {
      megaStageConcurrencyLimit: 2,
      downloadMegaFileToPath: async (meta, destPath) => {
        await new Promise((r) => setTimeout(r, 8));
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        const buf = Buffer.alloc(1024, 0x77);
        await fsp.writeFile(destPath, buf);
        return { filePath: destPath, fileSize: buf.length, fileName: meta.fileName };
      }
    }
  );
  reverseManager._executeUpload = async (task) => {
    assert.equal(fs.existsSync(task.file), true);
    await new Promise((r) => setTimeout(r, 5));
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const reverseTasks = [
    makeMegaTask(1, 'voe.sx', 'VOEONLY'),
    makeMegaTask(2, 'voe.sx', 'VOEONLY'),
    makeMegaTask(3, 'voe.sx', 'VOEONLY'),
    makeMegaTask(4, 'voe.sx', 'VOEONLY'),
    makeMegaTask(1, 'doodstream.com', 'SHARED'),
    makeMegaTask(2, 'doodstream.com', 'SHARED'),
    makeMegaTask(3, 'doodstream.com', 'SHARED'),
    makeMegaTask(4, 'doodstream.com', 'SHARED'),
    makeMegaTask(1, 'voe.sx', 'SHARED'),
    makeMegaTask(2, 'voe.sx', 'SHARED'),
    makeMegaTask(3, 'voe.sx', 'SHARED'),
    makeMegaTask(4, 'voe.sx', 'SHARED')
  ];

  let reverseSummary = null;
  reverseManager.once('batch-done', (s) => { reverseSummary = s; });
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Reverse-wave MEGA stage gate deadlock')), 5000);
    timer.unref();
  });
  await Promise.race([reverseManager.startBatch(reverseTasks), timeout]);

  assert.ok(reverseSummary);
  assert.equal(reverseSummary.total, 12);
  assert.equal(reverseSummary.succeeded, 12);
  assert.equal(reverseManager.semaphores['voe.sx'].active, 0);
  assert.equal(reverseManager.semaphores['doodstream.com'].active, 0);
  assert.equal(reverseManager._megaStageGates['voe.sx'].active, 0);
  assert.equal(reverseManager._megaStageGates['voe.sx'].pending, 0);
});

test('VOE parallel unclear fallback isolates unclaimed listing codes from sibling recovery while blocking duplicate claims', async (t) => {
  t.after(() => VoeUploader.clearControlCaches());
  VoeUploader.clearControlCaches();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-par-fb-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const ep1 = path.join(tmpDir, 'Parallel_Ep1.mkv');
  const ep2 = path.join(tmpDir, 'Parallel_Ep2.mkv');
  await fsp.writeFile(ep1, Buffer.alloc(1024, 0x11));
  await fsp.writeFile(ep2, Buffer.alloc(1024, 0x22));

  const ep1PostRelease = createDeferred();
  const ep1Posted = createDeferred();
  const mockServer = createTrackedHttpServer((req, res) => {
    const isEp1 = req.url === '/up-ep1';
    req.resume();
    req.once('end', async () => {
      if (isEp1) {
        ep1Posted.resolve();
        await ep1PostRelease.promise;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'ok' }));
    });
  });
  const port = await mockServer.listen();
  t.after(() => mockServer.close());

  let serverFiles = [{ file_code: 'old0', title: 'Old_File.mkv' }];

  const makeClone = (route) => {
    const voe = new VoeUploader({ cookies: [['voe_session', 'sess-par']], sessionKey: 'account:acc-par-fb' });
    voe._sleep = async () => {};
    voe._fetch = async (url) => {
      if (url.includes('/api2/my-files')) {
        return makeJsonRes(200, { data: serverFiles });
      }
      if (url.endsWith('/file-upload')) {
        return makeHtmlRes(200, '<meta name="csrf-token" content="csrf-par">', {}, 'https://voe.sx/file-upload');
      }
      if (url.endsWith('/engine/delivery-node')) {
        return makeJsonRes(200, { success: true, server: `http://127.0.0.1:${port}${route}`, session_id: 'sid-par' });
      }
      return makeJsonRes(404, {});
    };
    return voe;
  };

  const u1 = makeClone('/up-ep1');
  const u2 = makeClone('/up-ep2');
  const u1Promise = u1.upload(ep1);
  await ep1Posted.promise;

  serverFiles = [
    { file_code: 'old0', title: 'Old_File.mkv' },
    { file_code: 'codeEp1', title: 'Parallel_Ep1.mkv' },
    { file_code: 'codeEp2', title: 'Parallel_Ep2.mkv' }
  ];

  const res2 = await u2.upload(ep2);
  assert.equal(res2.file_code, 'codeEp2');

  ep1PostRelease.resolve();
  const res1 = await u1Promise;
  assert.equal(res1.file_code, 'codeEp1');

  const u3 = makeClone('/up-ep2');
  const dupRecovered = await u3._resolveUploadedFile('Parallel_Ep2.mkv', u3._buildEffectiveBaseline(new Set(['old0'])), null);
  assert.equal(dupRecovered, null);
});

test('UploadManager MAX_LOCAL_FILE_LEAD never throttles disjoint hoster waves sharing no files with a slow peer', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-disjoint-lead-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 12; i += 1) {
    const filePath = path.join(tmpDir, `WaveFile_${String(i).padStart(2, '0')}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const mgr = new UploadManager(
    {
      'doodstream.com': { parallelCount: 1, retries: 0 },
      'clouddrop.cc': { parallelCount: 2, retries: 0 },
      'vidmoly.me': { parallelCount: 2, retries: 0 }
    },
    {},
    {},
    { maxLocalFileLead: 2, localLeadRecheckMs: 15, localLeadPeerStallMs: 5000 }
  );

  const doodFile1Started = createDeferred();
  const releaseDood = createDeferred();
  const wave2Finished = createDeferred();
  let wave2Done = 0;

  mgr._executeUpload = async (task) => {
    if (task.hoster === 'doodstream.com') {
      if (task.file === files[0]) doodFile1Started.resolve();
      await releaseDood.promise;
    } else {
      await new Promise((r) => setTimeout(r, 3));
      wave2Done += 1;
      if (wave2Done === 12) wave2Finished.resolve();
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const tasks = [];
  for (let i = 0; i < 6; i += 1) {
    tasks.push({ jobId: `w1-dood-${i}`, hoster: 'doodstream.com', file: files[i] });
  }
  for (let i = 6; i < 12; i += 1) {
    tasks.push({ jobId: `w2-cd-${i}`, hoster: 'clouddrop.cc', file: files[i] });
    tasks.push({ jobId: `w2-vm-${i}`, hoster: 'vidmoly.me', file: files[i] });
  }

  const batchPromise = mgr.startBatch(tasks);
  await doodFile1Started.promise;

  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Disjoint wave throttled by unrelated peer')), 2000);
    timer.unref();
  });
  await Promise.race([wave2Finished.promise, timeout]);
  assert.equal(wave2Done, 12);

  releaseDood.resolve();
  await batchPromise;
});

test('VOE credential swap on same accountId and direct login invalidate stale fileCodesCache cleanly', async (t) => {
  t.after(() => VoeUploader.clearControlCaches());
  VoeUploader.clearControlCaches();

  const origFetch = VoeUploader.prototype._fetch;
  t.after(() => { VoeUploader.prototype._fetch = origFetch; });

  let loginPosts = 0;
  let listCalls = 0;

  VoeUploader.prototype._fetch = async function mockedVoeFetch(url, opts = {}) {
    const method = (opts && opts.method) || 'GET';
    if (url.endsWith('/login') && method === 'GET') {
      return makeHtmlRes(200, '<meta name="csrf-token" content="login-csrf">', {}, 'https://voe.sx/login');
    }
    if (url.endsWith('/login') && method === 'POST') {
      loginPosts += 1;
      const bodyStr = String((opts && opts.body) || '');
      const isUserB = bodyStr.includes('userB');
      this.cookies.set('voe_session', isUserB ? 'sess-userB' : 'sess-userA');
      return makeHtmlRes(200, '<html>dashboard</html>', {}, 'https://voe.sx/dashboard');
    }
    if (url.includes('/api2/my-files')) {
      listCalls += 1;
      const isUserB = this.cookies.get('voe_session') === 'sess-userB';
      return makeJsonRes(200, {
        data: [{ file_code: isUserB ? 'accB_code1' : 'accA_code1', title: isUserB ? 'B.mkv' : 'A.mkv' }]
      });
    }
    return makeJsonRes(404, {});
  };

  const mgr = new UploadManager({}, {}, {});
  const { uploader: voeA } = await mgr._acquireVoeUploader({
    hoster: 'voe.sx',
    accountId: 'acc-cred-swap',
    username: 'userA@example.test',
    password: 'pwA'
  });
  const codesA = await voeA._captureFileCodes();
  assert.equal(codesA.has('accA_code1'), true);
  assert.equal(loginPosts, 1);
  assert.equal(listCalls, 1);

  const { uploader: voeB } = await mgr._acquireVoeUploader({
    hoster: 'voe.sx',
    accountId: 'acc-cred-swap',
    username: 'userB@example.test',
    password: 'pwB'
  });
  const codesB = await voeB._captureFileCodes();
  assert.equal(loginPosts, 2);
  assert.equal(listCalls, 2);
  assert.equal(codesB.has('accB_code1'), true);
  assert.equal(codesB.has('accA_code1'), false);

  const direct = new VoeUploader();
  direct.setSessionKey('account:direct-relogin');
  await direct.login('userA@example.test', 'pwA');
  const directA = await direct._captureFileCodes();
  assert.equal(directA.has('accA_code1'), true);
  await direct.login('userB@example.test', 'pwB');
  const directB = await direct._captureFileCodes();
  assert.equal(directB.has('accB_code1'), true);
  assert.equal(directB.has('accA_code1'), false);
});
