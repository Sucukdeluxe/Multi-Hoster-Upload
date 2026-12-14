'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const DoodstreamUploader = require('../lib/doodstream-upload');
const VoeUploader = require('../lib/voe-upload');
const UploadManager = require('../lib/upload-manager');
const { assertUploadConfirmation } = require('../lib/upload-confirmation');
const { classifyAccountFailure } = require('../lib/account-rotation');

function makeHtmlRes(status, html, headers = {}, finalUrl = '') {
  const h = new globalThis.Headers({ 'content-type': 'text/html; charset=utf-8', ...headers });
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: h,
    url: finalUrl,
    async text() {
      return html;
    }
  };
}

test('Bug U1a: DoodstreamUploader checks hiddenFields.st rejection before accepting fn filename echo', async () => {
  const rejectedFilename = 'Wer.stiehlt.mir.die.Show.S12E02.GERMAN.1080p.WEB.H264-GROUPNAME.mkv';
  const cdnRejectHtml = [
    '<form name="F1" action="https://doodstream.com/" method="POST">',
    '<textarea name="op">upload_result</textarea>',
    `<textarea name="fn">${rejectedFilename}</textarea>`,
    '<textarea name="st">File size exceeds maximum allowed limit (5GB)</textarea>',
    '</form>'
  ].join('\n');

  const dood = new DoodstreamUploader();
  dood._lastUploadUrl = 'https://cdn-01.doodstream.com/upload/01';
  let followCalls = 0;
  dood._fetch = async () => {
    followCalls += 1;
    return makeHtmlRes(200, '<html><body>No link</body></html>');
  };

  await assert.rejects(
    () => dood._parseUploadResponse(cdnRejectHtml, null, 'https://cdn-01.doodstream.com/upload/01', rejectedFilename),
    (err) => {
      assert.equal(err.fileRejected, true);
      assert.notEqual(err.hosterTransient, true);
      assert.notEqual(err.accountError, true);
      assert.match(err.message, /File size exceeds maximum allowed limit/i);
      return true;
    }
  );
  assert.equal(followCalls, 0);

  const cdnEchoOkHtml = [
    '<form name="F1" action="https://doodstream.com/" method="POST">',
    '<input type="hidden" name="op" value="upload_result">',
    `<input type="hidden" name="fn" value="${rejectedFilename}">`,
    '<input type="hidden" name="st" value="OK">',
    '</form>'
  ].join('\n');

  const doodEcho = new DoodstreamUploader();
  doodEcho._lastUploadUrl = 'https://cdn-02.doodstream.com/upload/02';
  doodEcho._fetch = async () => makeHtmlRes(200, '<html><body>Upload finished without link</body></html>');

  await assert.rejects(
    () => doodEcho._parseUploadResponse(cdnEchoOkHtml, null, 'https://cdn-02.doodstream.com/upload/02', rejectedFilename),
    (err) => {
      assert.equal(err.fileRejected, true);
      assert.notEqual(err.hosterTransient, true);
      return true;
    }
  );

  const doodCatchEcho = new DoodstreamUploader();
  doodCatchEcho._fetch = async () => {
    const netErr = new Error('socket hang up');
    netErr.transientNetwork = true;
    throw netErr;
  };
  await assert.rejects(
    () => doodCatchEcho._parseUploadResponse(cdnEchoOkHtml, null, 'https://cdn-02.doodstream.com/upload/02', rejectedFilename),
    (err) => {
      assert.equal(err.message, 'socket hang up');
      assert.equal(err.transientNetwork, true);
      return true;
    }
  );

  const validCodeHtml = [
    '<form name="F1" action="https://doodstream.com/" method="POST">',
    '<input type="hidden" name="op" value="upload_result">',
    '<input type="hidden" name="fn" value="ab12cd34ef56">',
    '<input type="hidden" name="st" value="OK">',
    '</form>'
  ].join('\n');

  const doodValid = new DoodstreamUploader();
  doodValid._fetch = async () => makeHtmlRes(200, '<html><body>Done</body></html>');
  const validRes = await doodValid._parseUploadResponse(validCodeHtml, null, 'https://cdn-03.doodstream.com/upload/03', rejectedFilename);
  assert.equal(validRes.file_code, 'ab12cd34ef56');
  assert.equal(validRes.download_url, 'https://doodstream.com/d/ab12cd34ef56');

  const fallbackFormEchoHtml = [
    '<form action="https://doodstream.com/upload_done" method="POST">',
    `<input type="hidden" name="file_code" value="${rejectedFilename}">`,
    '</form>'
  ].join('\n');
  const doodFallback = new DoodstreamUploader();
  doodFallback._fetch = async () => makeHtmlRes(200, '<html><body>Empty redirect</body></html>');
  await assert.rejects(
    () => doodFallback._parseUploadResponse(fallbackFormEchoHtml, null, 'https://doodstream.com/', rejectedFilename),
    (err) => {
      assert.equal(err.fileRejected, true);
      return true;
    }
  );

  const stStorageHtml = [
    '<form action="https://doodstream.com/" method="POST">',
    '<input type="hidden" name="op" value="upload_result">',
    `<input type="hidden" name="fn" value="${rejectedFilename}">`,
    '<input type="hidden" name="st" value="Not enough disk space">',
    '</form>'
  ].join('\n');
  const doodFull = new DoodstreamUploader();
  await assert.rejects(
    () => doodFull._parseUploadResponse(stStorageHtml, null, 'https://cdn-04.doodstream.com/upload/04', rejectedFilename),
    (err) => {
      assert.equal(err.storageFull, true);
      assert.equal(err.accountError, true);
      return true;
    }
  );
});

test('Bug U1b: assertUploadConfirmation does not mask fileRejected or DoodStream filename echoes as hosterTransient', () => {
  const filenameEcho = 'Wer.stiehlt.mir.die.Show.S12E02.GERMAN.1080p.WEB.H264-GROUPNAME.mkv';

  assert.throws(
    () => assertUploadConfirmation({
      file_code: filenameEcho,
      download_url: `https://doodstream.com/d/${filenameEcho}`,
      fileRejected: true
    }, 'doodstream.com'),
    (err) => {
      assert.equal(err.fileRejected, true);
      assert.notEqual(err.hosterTransient, true);
      assert.equal(err.uploadUnconfirmed, true);
      return true;
    }
  );

  assert.throws(
    () => assertUploadConfirmation({
      file_code: filenameEcho,
      download_url: `https://doodstream.com/d/${filenameEcho}`
    }, 'doodstream.com'),
    (err) => {
      assert.notEqual(err.hosterTransient, true);
      assert.equal(err.filenameEcho, true);
      assert.equal(err.uploadUnconfirmed, true);
      const diag = JSON.parse(err.diagnostic.payloadSnippet);
      assert.equal(diag.reason, 'invalid_file_code');
      assert.equal(diag.fileCodeHasDot, true);
      return true;
    }
  );

  assert.throws(
    () => assertUploadConfirmation({
      file_code: 'Parks.and.Recreation.S07E06.mkv',
      download_url: 'https://vidmoly.me/w/Parks.and.Recreation.S07E06.mkv'
    }, 'vidmoly.me'),
    (err) => {
      assert.equal(err.hosterTransient, true);
      assert.equal(err.uploadUnconfirmed, true);
      return true;
    }
  );
});

test('Bug U1c: UploadManager does not blindly fall back from DoodStream API to Web on non-auth 401/403 or fileRejected and logs fallback reason on genuine auth rejection', async (t) => {
  const mgr = new UploadManager({}, {}, {});

  const nonAuthErrors = [
    new Error('403 File too large'),
    Object.assign(new Error('403 File too large'), { httpStatus: 403, accountError: true }),
    new Error('HTTP 403: File size exceeds 5GB limit'),
    Object.assign(new Error('HTTP 403: File size exceeds 5GB limit'), { httpStatus: 403, accountError: true }),
    new Error('Doodstream Upload HTTP 403: Unsupported file format'),
    new Error('Upload failed for Episode 403'),
    new Error('Chunk 401 transfer interrupted'),
    new Error('Upload-Antwort von doodstream.com war kein JSON (HTTP 403): <html><title>403 Forbidden</title></html>'),
    Object.assign(
      new Error('Upload-Antwort von doodstream.com war kein JSON (HTTP 403): <html><title>403 Forbidden</title></html>'),
      { httpStatus: 403, accountError: true }
    ),
    Object.assign(
      new Error('Upload-Antwort von doodstream.com war kein JSON (HTTP 403): Access denied'),
      { httpStatus: 403, accountError: true }
    ),
    Object.assign(new Error('403 Wrong Auth'), { fileRejected: true })
  ];
  for (const err of nonAuthErrors) {
    assert.equal(mgr._isDoodDerivedKeyAuthRejection(err), false, `should not classify as auth rejection: ${err.message}`);
  }

  const realAuthErrors = [
    Object.assign(new Error('403 Wrong Auth'), { httpStatus: 403, accountError: true }),
    Object.assign(new Error('401 Unauthorized'), { httpStatus: 401, accountError: true }),
    new Error('403 Invalid API key'),
    new Error('403 Not authorized'),
    Object.assign(new Error('Upload fehlgeschlagen (HTTP 401, application/json)'), { httpStatus: 401, accountError: true }),
    Object.assign(new Error('Upload fehlgeschlagen (HTTP 403, application/json)'), { httpStatus: 403, accountError: true }),
    Object.assign(new Error('401 Access denied'), { httpStatus: 401, accountError: true }),
    Object.assign(new Error('403 Access denied'), { httpStatus: 403, accountError: true }),
    Object.assign(new Error('Kein Upload-Server erhalten: 401 {"status":401}'), { accountError: true }),
    Object.assign(new Error('Kein Upload-Server erhalten: 403 Access denied'), { accountError: true })
  ];
  for (const err of realAuthErrors) {
    assert.equal(mgr._isDoodDerivedKeyAuthRejection(err), true, `should classify as auth rejection: ${err.message}`);
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-u1c-dood-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const hugeFile = path.join(tmpDir, 'Wer.stiehlt.mir.die.Show.S12E02.mkv');
  const normalFile = path.join(tmpDir, 'Normal.Episode.S01E01.mkv');
  await fsp.writeFile(hugeFile, Buffer.from('huge-simulated-file'));
  await fsp.writeFile(normalFile, Buffer.from('normal-simulated-file'));

  let webUploadCalls = 0;
  let apiUploadCalls = 0;
  let deriveCalls = 0;
  const rotLogs = [];

  const batchMgr = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 2 } },
    {},
    { 'doodstream.com': [{ id: 'dood-1', enabled: true, authType: 'login', username: 'u@example.test', password: 'pw' }] },
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() {
          deriveCalls += 1;
          return 'validderivedkey1234567890';
        },
        async upload() {
          webUploadCalls += 1;
          return {
            download_url: 'https://doodstream.com/d/webfallback99',
            embed_url: 'https://doodstream.com/e/webfallback99',
            file_code: 'webfallback99'
          };
        }
      }),
      prefetchBaseline: async () => new Set(),
      uploadFile: async (_hoster, filePath) => {
        apiUploadCalls += 1;
        if (path.basename(filePath) === path.basename(hugeFile)) {
          const err = new Error('403 File size exceeds 5GB limit');
          err.httpStatus = 403;
          err.fileRejected = true;
          throw err;
        }
        return {
          download_url: 'https://doodstream.com/d/goodcode1234',
          embed_url: 'https://doodstream.com/e/goodcode1234',
          file_code: 'goodcode1234'
        };
      }
    }
  );
  batchMgr._sleepUntilAbortOrStop = async () => {};
  batchMgr.on('rot-log', (entry) => rotLogs.push(entry));

  let summary = null;
  batchMgr.once('batch-done', (s) => { summary = s; });
  await batchMgr.startBatch([
    { jobId: 'u1-huge', hoster: 'doodstream.com', accountId: 'dood-1', username: 'u@example.test', password: 'pw', file: hugeFile },
    { jobId: 'u1-ok', hoster: 'doodstream.com', accountId: 'dood-1', username: 'u@example.test', password: 'pw', file: normalFile }
  ]);

  assert.equal(summary.failed, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(webUploadCalls, 0);
  assert.equal(apiUploadCalls, 2);
  assert.equal(deriveCalls, 1);
  assert.equal(batchMgr._doodDerivedApiKeys.get('dood-1'), 'validderivedkey1234567890');
  assert.equal(rotLogs.some((e) => e.event === 'doodstream-api-fallback-web'), false);

  const authRotLogs = [];
  let authWebCalls = 0;
  const authFallbackMgr = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    { 'doodstream.com': [{ id: 'dood-auth', enabled: true, authType: 'login', username: 'u@example.test', password: 'pw' }] },
    {
      acquireDoodstreamSession: async () => ({
        apiKey: '',
        async deriveApiKey() {
          return 'expiredderivedkey12345678';
        },
        async upload() {
          authWebCalls += 1;
          return {
            download_url: 'https://doodstream.com/d/webcode88888',
            embed_url: 'https://doodstream.com/e/webcode88888',
            file_code: 'webcode88888'
          };
        }
      }),
      prefetchBaseline: async () => new Set(),
      uploadFile: async () => {
        const err = new Error('403 Wrong Auth');
        err.httpStatus = 403;
        err.accountError = true;
        throw err;
      }
    }
  );
  authFallbackMgr.on('rot-log', (entry) => authRotLogs.push(entry));
  let authSummary = null;
  authFallbackMgr.once('batch-done', (s) => { authSummary = s; });
  await authFallbackMgr.startBatch([
    { jobId: 'u1-auth', hoster: 'doodstream.com', accountId: 'dood-auth', username: 'u@example.test', password: 'pw', file: normalFile }
  ]);

  assert.equal(authSummary.succeeded, 1);
  assert.equal(authWebCalls, 1);
  const fbLog = authRotLogs.find((e) => e.event === 'doodstream-api-fallback-web');
  assert.ok(fbLog);
  assert.match(String(fbLog.error || ''), /403 Wrong Auth/);
});

test('Bug U5: VoeUploader.login retries HTTP 200 without CSRF token and UploadManager does not fast-fail account', async (t) => {
  const voeRecover = new VoeUploader();
  voeRecover._controlRetryDelaysMs = [2, 2, 2];
  let recoverGets = 0;
  let recoverPosts = 0;
  voeRecover._fetch = async (_url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') {
      recoverGets += 1;
      if (recoverGets <= 2) {
        return makeHtmlRes(200, '<html><body><h1>Temporary maintenance</h1></body></html>');
      }
      return makeHtmlRes(200, '<meta name="csrf-token" content="csrf-recovered">');
    }
    recoverPosts += 1;
    voeRecover.cookies.set('voe_session', 'sess-recovered');
    return makeHtmlRes(200, '<html>dashboard</html>', {}, 'https://voe.sx/dashboard');
  };

  await voeRecover.login('user@example.test', 'secret');
  assert.equal(recoverGets, 3);
  assert.equal(recoverPosts, 1);
  assert.equal(voeRecover.hasValidSession(), true);

  const voeExhaust = new VoeUploader();
  voeExhaust._controlRetryDelaysMs = [2, 2, 2];
  let exhaustGets = 0;
  let exhaustPosts = 0;
  voeExhaust._fetch = async (_url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') {
      exhaustGets += 1;
      return makeHtmlRes(200, '<html><body>Empty edge response</body></html>');
    }
    exhaustPosts += 1;
    return makeHtmlRes(200, '<html>unexpected</html>');
  };

  let exhaustedErr = null;
  await assert.rejects(
    () => voeExhaust.login('user@example.test', 'secret'),
    (err) => {
      exhaustedErr = err;
      assert.match(err.message, /VOE Login: CSRF-Token nicht gefunden/);
      assert.equal(err.httpStatus, 200);
      assert.equal(err.hosterTransient, true);
      assert.equal(err.transientNetwork, true);
      assert.notEqual(err.accountError, true);
      assert.equal(classifyAccountFailure(err), 'none');
      return true;
    }
  );
  assert.equal(exhaustGets, 4);
  assert.equal(exhaustPosts, 0);

  const mgr = new UploadManager({}, {}, {});
  assert.equal(mgr._shouldSkipRetryOnAccountError(exhaustedErr), false);
  const hosterTransientOnly = new Error('VOE Login: CSRF-Token nicht gefunden');
  hosterTransientOnly.hosterTransient = true;
  assert.equal(mgr._shouldSkipRetryOnAccountError(hosterTransientOnly), false);
  assert.equal(mgr._shouldSkipRetryOnAccountError(new Error('VOE Login: CSRF-Token nicht gefunden')), false);

  const uploadSessionCsrfErr = new Error('VOE Upload: CSRF-Token nicht gefunden. Bist du eingeloggt?');
  uploadSessionCsrfErr.accountError = true;
  assert.equal(mgr._shouldSkipRetryOnAccountError(uploadSessionCsrfErr), true);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-u5-voe-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleFile = path.join(tmpDir, 'voe-sample.mkv');
  await fsp.writeFile(sampleFile, Buffer.from('voe-video-bytes'));

  class MissingCsrfVoeUploader extends VoeUploader {
    constructor(session) {
      super(session);
      this._controlRetryDelaysMs = [1, 1, 1];
    }
    async _fetch() {
      return makeHtmlRes(200, '<html><body>Maintenance</body></html>');
    }
  }

  const batchMgr = new UploadManager(
    { 'voe.sx': { parallelCount: 1, retries: 2 } },
    {},
    { 'voe.sx': [{ id: 'voe-1', enabled: true, authType: 'login', username: 'u@example.test', password: 'pw' }] },
    { VoeUploader: MissingCsrfVoeUploader }
  );
  batchMgr._sleepUntilAbortOrStop = async () => {};
  const rotLogs = [];
  const paused = [];
  batchMgr.on('rot-log', (e) => rotLogs.push(e));
  batchMgr.on('account-paused', (e) => paused.push(e));

  let summary = null;
  batchMgr.once('batch-done', (s) => { summary = s; });
  await batchMgr.startBatch([
    { jobId: 'u5-job', hoster: 'voe.sx', accountId: 'voe-1', username: 'u@example.test', password: 'pw', file: sampleFile }
  ]);

  assert.equal(summary.failed, 1);
  assert.equal(rotLogs.some((e) => e.event === 'fast-fail'), false);
  assert.equal(rotLogs.some((e) => e.event === 'hoster-transient'), true);
  assert.equal(rotLogs.some((e) => e.event === 'skip-rotation-hoster-transient'), true);
  assert.equal(paused.length, 0);
});

test('Bug U8: MEGA staged-ready handoff emits status queued staged-ready once without back-to-back duplicate', async (t) => {
  const mgr = new UploadManager({}, {}, {});
  const directEvents = [];
  mgr._emitProgress = (_uid, _fn, _h, payload) => {
    directEvents.push(payload);
  };
  mgr._resolveMegaStageLeader = () => 'j-dedup';

  const canonicalKey = 'mega://file/dedup1';
  const taskCtx = {
    uploadId: 'u-dedup',
    jobId: 'j-dedup',
    fileName: 'Episode.S01E01.mkv',
    fileSize: 500_000_000,
    maxAttempts: 3,
    task: { hoster: 'voe.sx', accountId: 'a1', file: canonicalKey },
    settled: false,
    enteredHosterUpload: false,
    lastEmit: 0,
    lastPhase: '',
    lastMode: '',
    lastPct: -1,
    lastSpeedKbs: -1,
    lastAuthWarning: false
  };
  mgr._registerMegaStageTask(canonicalKey, taskCtx);

  const readySnapshot = {
    canonicalKey,
    state: 'ready',
    megaPhase: 'staged-ready',
    waitReason: 'upload-slot',
    stage: 'staged-ready',
    mode: 'hybrid',
    percent: 100,
    downloadedBytes: 500_000_000,
    totalBytes: 500_000_000,
    speedBps: 0,
    speedBytesPerSec: 0,
    directSlots: 0,
    proxySlots: 0,
    activeProxySlots: 0,
    activeProxies: 0,
    poolHealthy: 10,
    proxyPoolReady: 10,
    proxyAuthWarning: false
  };
  const fakeCoordinator = {
    _plans: new Map([[canonicalKey, { state: 'ready', snapshot: readySnapshot }]]),
    _buildEntrySnapshot: (entry) => entry.snapshot
  };

  mgr._handleMegaStageEntryUpdate(canonicalKey, readySnapshot);
  mgr._emitMegaStagedReady(taskCtx, fakeCoordinator, canonicalKey);
  assert.equal(directEvents.length, 1);
  assert.equal(directEvents[0].status, 'queued');
  assert.equal(directEvents[0].megaPhase, 'staged-ready');

  taskCtx.fileSize = 512_000_000;
  mgr._emitMegaStagedReady(taskCtx, fakeCoordinator, canonicalKey);
  assert.equal(directEvents.length, 2);
  assert.equal(directEvents[1].bytesTotal, 512_000_000);

  const freshCtx = {
    uploadId: 'u-fresh',
    jobId: 'j-fresh',
    fileName: 'Episode.S01E02.mkv',
    fileSize: 250_000_000,
    maxAttempts: 3,
    task: { hoster: 'byse.sx', accountId: 'a2', file: 'mega://file/fresh2' },
    settled: false,
    enteredHosterUpload: false,
    lastEmit: 0,
    lastPhase: '',
    lastMode: '',
    lastPct: -1,
    lastSpeedKbs: -1,
    lastAuthWarning: false
  };
  const beforeFresh = directEvents.length;
  mgr._emitMegaStagedReady(freshCtx, null, 'mega://file/fresh2');
  assert.equal(directEvents.length, beforeFresh + 1);
  assert.equal(directEvents[beforeFresh].megaPhase, 'staged-ready');

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-u8-mega-'));
  t.after(() => fsp.rm(tempRoot, { recursive: true, force: true }));

  let releaseSlotBlocker;
  const slotBlockerReleased = new Promise((resolve) => { releaseSlotBlocker = resolve; });
  let blockerStartedResolve;
  const blockerStarted = new Promise((resolve) => { blockerStartedResolve = resolve; });

  const progressEvents = [];
  const pipeMgr = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    { mega: { tempDir: tempRoot, downloadMode: 'direct-only', maxConcurrentFiles: 4, maxActiveMegaDownloads: 2, maxDiskGb: 5 } },
    { 'byse.sx': [{ id: 'byse-1', enabled: true, apiKey: 'k-byse' }] },
    {
      prefetchBaseline: async () => new Set(),
      downloadMegaFileToPath: async (_meta, destPath, opts = {}) => {
        const data = Buffer.alloc(65536, 0x42);
        await fsp.writeFile(destPath, data);
        if (opts && typeof opts.onProgress === 'function') {
          opts.onProgress({
            stage: 'direct',
            mode: 'direct',
            downloadedBytes: data.length,
            totalBytes: data.length,
            percent: 100,
            speedBytesPerSec: 1_000_000
          });
        }
        return { filePath: destPath, fileSize: data.length, mode: 'direct', stage: 'direct' };
      },
      uploadFile: async (_hoster, filePath) => {
        if (path.basename(filePath) === 'blocker.mkv') {
          blockerStartedResolve();
          await slotBlockerReleased;
          return { download_url: 'https://byse.sx/d/blockcode01', embed_url: 'https://byse.sx/e/blockcode01', file_code: 'blockcode01' };
        }
        return { download_url: 'https://byse.sx/d/megacode002', embed_url: 'https://byse.sx/e/megacode002', file_code: 'megacode002' };
      }
    }
  );
  pipeMgr.on('progress', (ev) => {
    if (ev && ev.jobId === 'mega-u8') progressEvents.push(ev);
  });

  const blockerFile = path.join(tempRoot, 'blocker.mkv');
  await fsp.writeFile(blockerFile, Buffer.alloc(1024, 0x11));

  let stagedReadySeenResolve;
  const stagedReadySeen = new Promise((resolve) => { stagedReadySeenResolve = resolve; });
  pipeMgr.on('progress', (ev) => {
    if (ev && ev.jobId === 'mega-u8' && ev.megaPhase === 'staged-ready') {
      stagedReadySeenResolve();
    }
  });

  const batchPromise = pipeMgr.startBatch([
    { jobId: 'local-blocker', hoster: 'byse.sx', accountId: 'byse-1', apiKey: 'k-byse', file: blockerFile },
    {
      jobId: 'mega-u8',
      hoster: 'byse.sx',
      accountId: 'byse-1',
      apiKey: 'k-byse',
      sourceType: 'mega',
      file: 'mega://file/u8node01',
      displayName: 'Mega.Handoff.S01E01.mkv',
      megaMeta: {
        canonicalFileKey: 'mega://file/u8node01',
        nodeId: 'u8node01',
        sourceKind: 'file',
        fileName: 'Mega.Handoff.S01E01.mkv',
        fileSize: 65536
      }
    }
  ]);

  await blockerStarted;
  await stagedReadySeen;
  await new Promise((resolve) => setTimeout(resolve, 60));
  releaseSlotBlocker();
  await batchPromise;

  const stagedReadyEvents = progressEvents.filter((e) => e.status === 'queued' && e.megaPhase === 'staged-ready');
  assert.equal(stagedReadyEvents.length, 1);
});

test('Bug U9a: VoeUploader._getDeliveryNode collapses multiline HTML whitespace in non-JSON error message', async () => {
  const voe = new VoeUploader({ cookies: [['voe_session', 'sess-u9']] });
  voe._controlRetryDelaysMs = [1, 1, 1];
  const multilineHtml = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '  <head>',
    '    <title>503 Service Temporarily Unavailable</title>',
    '  </head>',
    '  <body>',
    '    <h1>503 Service Unavailable</h1>\r',
    '    <p>Backend maintenance in progress.</p>',
    '  </body>',
    '</html>'
  ].join('\n');

  voe._fetch = async () => makeHtmlRes(503, multilineHtml);

  await assert.rejects(
    () => voe._getDeliveryNode('csrf-u9'),
    (err) => {
      assert.equal(err.httpStatus, 503);
      assert.equal(err.transientNetwork, true);
      assert.equal(err.hosterTransient, true);
      assert.equal(/[\r\n]/.test(err.message), false, `error message must be single-line: ${JSON.stringify(err.message)}`);
      assert.match(err.message, /VOE: Upload-Server Antwort war kein JSON \(HTTP 503\): <!DOCTYPE html> <html lang="en">/);
      const prefix = 'VOE: Upload-Server Antwort war kein JSON (HTTP 503): ';
      assert.ok(err.message.slice(prefix.length).length <= 200);
      return true;
    }
  );
});
