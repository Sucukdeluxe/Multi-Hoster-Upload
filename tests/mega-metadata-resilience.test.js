'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const {
  parseMegaUrls,
  resolveMegaMetadata,
  callMegaApi,
} = require('../lib/mega-metadata');
const DoodstreamUploader = require('../lib/doodstream-upload');
const UploadManager = require('../lib/upload-manager');

function makeFileKey(seed) {
  const rawKey32 = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    rawKey32[i] = (seed * 17 + i * 13 + 7) & 0xff;
  }
  const fileKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = rawKey32[i] ^ rawKey32[i + 16];
  }
  return {
    rawKey32,
    fileKey16,
    b64: rawKey32.toString('base64url'),
  };
}

function makeFolderKey(seed) {
  const folderKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    folderKey16[i] = (seed * 29 + i * 11 + 3) & 0xff;
  }
  return {
    folderKey16,
    b64: folderKey16.toString('base64url'),
  };
}

function encryptMegaAttributes(obj, fileKey16) {
  const raw = Buffer.from(`MEGA${JSON.stringify(obj)}`, 'utf8');
  const paddedLen = Math.ceil(raw.length / 16) * 16;
  const padded = Buffer.alloc(paddedLen);
  raw.copy(padded);
  const cipher = crypto.createCipheriv('aes-128-cbc', fileKey16, Buffer.alloc(16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64url');
}

function encryptFolderNodeKey(nodeRawKey, folderKey16, prefix = 'root') {
  const cipher = crypto.createCipheriv('aes-128-ecb', folderKey16, null);
  cipher.setAutoPadding(false);
  const enc = Buffer.concat([cipher.update(nodeRawKey), cipher.final()]);
  return `${prefix}:${enc.toString('base64url')}`;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

test('callMegaApi timeout aborts hung Mega API socket cleanly', async () => {
  let abortEvents = 0;
  let calls = 0;
  const fetchImpl = (_url, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        abortEvents += 1;
        const err = new Error('Socket aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
  };

  const startedAt = Date.now();
  await assert.rejects(
    () => callMegaApi([{ a: 'g', p: 'FILE0001' }], {
      fetchImpl,
      timeoutMs: 45,
      retryDelaysMs: [10, 10],
      context: 'mega://file/FILE0001',
    }),
    (err) => {
      assert.equal(err.code, 'MEGA_API_TIMEOUT');
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.isTimeout, true);
      return true;
    }
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(calls, 3);
  assert.equal(abortEvents, 3);
  assert.ok(elapsedMs < 2000, `expected timeout completion under 2000ms, got ${elapsedMs}ms`);
});

test('callMegaApi respects caller AbortSignal without retrying', async () => {
  let calls = 0;
  const controller = new AbortController();
  const fetchImpl = (_url, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
  };

  setTimeout(() => controller.abort(), 25);

  await assert.rejects(
    () => callMegaApi([{ a: 'g', p: 'FILE0002' }], {
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 5000,
      retryDelaysMs: [10, 10],
    }),
    (err) => err.name === 'AbortError'
  );

  assert.equal(calls, 1);
});

test('callMegaApi retries transient -3, -4, and HTTP 503 and succeeds', async () => {
  const key = makeFileKey(11);
  const fileId = 'RETRY001';
  const entry = parseMegaUrls(`https://mega.nz/file/${fileId}#${key.b64}`)[0];
  const at = encryptMegaAttributes({ n: 'Episode.01.mkv' }, key.fileKey16);

  const scenarios = [
    {
      name: 'Mega -3 then -4 then success',
      responses: [
        () => jsonResponse([-3]),
        () => jsonResponse([-4]),
        () => jsonResponse([{ s: 123456, ts: 1700000000, at }]),
      ],
    },
    {
      name: 'HTTP 503 then Mega -18 then success',
      responses: [
        () => jsonResponse({ error: 'busy' }, 503),
        () => jsonResponse([-18]),
        () => jsonResponse([{ s: 654321, ts: 1700000001, at }]),
      ],
    },
    {
      name: 'HTTP 429 then network error then success',
      responses: [
        () => jsonResponse({ error: 'rate limit' }, 429),
        () => Promise.reject(new TypeError('fetch failed')),
        () => jsonResponse([{ s: 999999, ts: 1700000002, at }]),
      ],
    },
  ];

  for (const scenario of scenarios) {
    let attempt = 0;
    const fetchImpl = async () => {
      const handler = scenario.responses[attempt];
      attempt += 1;
      return handler();
    };
    const resolved = await resolveMegaMetadata([entry], {
      fetchImpl,
      retryDelaysMs: [5, 10],
    });
    assert.equal(attempt, 3, scenario.name);
    assert.equal(resolved.length, 1, scenario.name);
    assert.equal(resolved[0].fileName, 'Episode.01.mkv', scenario.name);
  }
});

test('folder-tree cache deduplicates 5 file links from the same folder to 1 Mega API call', async () => {
  const folderId = 'FOLD1234';
  const folderKey = makeFolderKey(21);
  const rootKey = makeFolderKey(22);
  const subKey = makeFolderKey(23);

  const rootNode = {
    h: 'ROOT0001',
    p: '',
    t: 1,
    k: encryptFolderNodeKey(rootKey.folderKey16, folderKey.folderKey16),
    a: encryptMegaAttributes({ n: 'Season1' }, rootKey.folderKey16),
  };
  const subNode = {
    h: 'SUBF0001',
    p: 'ROOT0001',
    t: 1,
    k: encryptFolderNodeKey(subKey.folderKey16, folderKey.folderKey16),
    a: encryptMegaAttributes({ n: 'Episodes' }, subKey.folderKey16),
  };

  const fileIds = ['NODE0005', 'NODE0002', 'NODE0004', 'NODE0001', 'NODE0003'];
  const fileNodes = fileIds.map((nodeId, idx) => {
    const fileKey = makeFileKey(30 + idx);
    return {
      h: nodeId,
      p: 'SUBF0001',
      t: 0,
      s: (idx + 1) * 1024,
      ts: 1700001000 + idx,
      k: encryptFolderNodeKey(fileKey.rawKey32, folderKey.folderKey16),
      a: encryptMegaAttributes({ n: `Clip_${idx + 1}.mkv` }, fileKey.fileKey16),
    };
  });

  const urls = fileIds.map((nodeId) => `https://mega.nz/folder/${folderId}#${folderKey.b64}/file/${nodeId}`);
  let apiCalls = 0;

  const fetchImpl = async (_url, init) => {
    apiCalls += 1;
    const payload = JSON.parse(init.body);
    assert.deepEqual(payload, [{ a: 'f', c: 1, r: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    return jsonResponse([{ f: [rootNode, subNode, ...fileNodes] }]);
  };

  const resolved = await resolveMegaMetadata(urls.join('\n'), {
    fetchImpl,
    concurrency: 5,
  });

  assert.equal(apiCalls, 1);
  assert.equal(resolved.length, 5);
  assert.deepEqual(
    resolved.map((item) => item.nodeId),
    fileIds
  );
  assert.deepEqual(
    resolved.map((item) => item.folderPath),
    ['Episodes', 'Episodes', 'Episodes', 'Episodes', 'Episodes']
  );
});

test('bounded concurrency resolves 10 links within limit and preserves input order', async () => {
  const specs = Array.from({ length: 10 }, (_, idx) => {
    const fileId = `CONC00${String(idx).padStart(2, '0')}`;
    const key = makeFileKey(50 + idx);
    return {
      fileId,
      key,
      fileName: `Video_${String(idx).padStart(2, '0')}.mkv`,
      delayMs: (10 - idx) * 8,
      url: `https://mega.nz/file/${fileId}#${key.b64}`,
    };
  });
  const byId = new Map(specs.map((spec) => [spec.fileId, spec]));

  let inFlight = 0;
  let maxInFlight = 0;

  const fetchImpl = async (_url, init) => {
    const [{ p: fileId }] = JSON.parse(init.body);
    const spec = byId.get(fileId);
    inFlight += 1;
    if (inFlight > maxInFlight) {
      maxInFlight = inFlight;
    }
    try {
      await new Promise((resolve) => setTimeout(resolve, spec.delayMs));
      const at = encryptMegaAttributes({ n: spec.fileName }, spec.key.fileKey16);
      return jsonResponse([{ s: 1000 + spec.delayMs, ts: 1700002000, at }]);
    } finally {
      inFlight -= 1;
    }
  };

  const resolved = await resolveMegaMetadata(
    specs.map((spec) => spec.url).join('\n'),
    {
      fetchImpl,
      concurrency: 3,
    }
  );

  assert.ok(maxInFlight <= 3, `expected maxInFlight <= 3, got ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `expected concurrent execution, got maxInFlight=${maxInFlight}`);
  assert.deepEqual(
    resolved.map((item) => item.nodeId),
    specs.map((spec) => spec.fileId)
  );
  assert.deepEqual(
    resolved.map((item) => item.fileName),
    specs.map((spec) => spec.fileName)
  );
});

test('bestEffort isolates 1 failed -9 link with redacted errors while preserving backwards-compatible default', async () => {
  const specs = Array.from({ length: 5 }, (_, idx) => {
    const fileId = `BEST000${idx + 1}`;
    const key = makeFileKey(80 + idx);
    return {
      fileId,
      key,
      fileName: `Part_${idx + 1}.mp4`,
      url: `https://mega.nz/file/${fileId}#${key.b64}`,
    };
  });
  const failedSpec = specs[2];
  const byId = new Map(specs.map((spec) => [spec.fileId, spec]));

  let failedCalls = 0;
  const fetchImpl = async (_url, init) => {
    const [{ p: fileId }] = JSON.parse(init.body);
    if (fileId === failedSpec.fileId) {
      failedCalls += 1;
      return jsonResponse([-9]);
    }
    const spec = byId.get(fileId);
    const at = encryptMegaAttributes({ n: spec.fileName }, spec.key.fileKey16);
    return jsonResponse([{ s: 2048, ts: 1700003000, at }]);
  };

  const rawText = specs.map((spec) => spec.url).join('\n');

  const bestEffortResult = await resolveMegaMetadata(rawText, {
    fetchImpl,
    bestEffort: true,
    concurrency: 4,
    retryDelaysMs: [5, 5],
  });

  assert.equal(failedCalls, 1);
  assert.equal(bestEffortResult.files.length, 4);
  assert.deepEqual(
    bestEffortResult.files.map((item) => item.nodeId),
    ['BEST0001', 'BEST0002', 'BEST0004', 'BEST0005']
  );
  assert.equal(bestEffortResult.errors.length, 1);
  const [firstError] = bestEffortResult.errors;
  assert.equal(firstError.rawUrl, `https://mega.nz/file/${failedSpec.fileId}#<redacted>`);
  assert.match(firstError.error, /MEGA_ENOENT/);
  assert.match(firstError.error, /-9/);
  const serializedErrors = JSON.stringify(bestEffortResult.errors);
  assert.equal(serializedErrors.includes(failedSpec.key.b64), false);
  assert.equal(serializedErrors.includes(`#${failedSpec.key.b64}`), false);

  await assert.rejects(
    () => resolveMegaMetadata(rawText, {
      fetchImpl,
      concurrency: 4,
      retryDelaysMs: [5, 5],
    }),
    (err) => err.megaErrorCode === -9
  );
});

test('UploadManager.addJobs plans byse.sx and voe.sx together regardless of task order', () => {
  const canonicalFileKey = 'mega://file/CHAIN001';
  const createTasks = (order) => {
    const megaMeta = {
      nodeId: 'CHAIN001',
      folderId: null,
      fileName: 'Movie.1080p.mkv',
      fileSize: 500000000,
      sourceKind: 'file',
      canonicalFileKey,
      rawUrl: 'https://mega.nz/file/CHAIN001#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      redactedUrl: 'https://mega.nz/file/CHAIN001#<redacted>',
    };
    const byseTask = {
      jobId: `job-byse-${order}`,
      hoster: 'byse.sx',
      file: canonicalFileKey,
      sourceType: 'mega',
      megaMeta,
    };
    const voeTask = {
      jobId: `job-voe-${order}`,
      hoster: 'voe.sx',
      file: canonicalFileKey,
      sourceType: 'mega',
      megaMeta,
    };
    return order === 'byse-first' ? [byseTask, voeTask] : [voeTask, byseTask];
  };

  for (const order of ['byse-first', 'voe-first']) {
    const registeredPlans = [];
    const stageCoordinator = {
      registerFilePlan(key, meta, hosters) {
        registeredPlans.push({ key, meta, hosters });
      },
    };
    const manager = new UploadManager(
      {},
      { mega: { preferVoeNative: true, byseViaVoeChain: true } },
      {},
      { megaStageCoordinator: stageCoordinator }
    );
    manager.running = true;
    manager._batchId = `batch-${order}`;
    manager._batchResults = new Map();
    manager._additionalPromises = [];
    manager._batchTaskCount = 0;

    let planCalls = 0;
    const origPlanMegaTasks = manager._planMegaTasks.bind(manager);
    manager._planMegaTasks = (tasks, batchId) => {
      planCalls += 1;
      return origPlanMegaTasks(tasks, batchId);
    };

    const runSnapshots = [];
    manager._runJob = async (task) => {
      runSnapshots.push({
        hoster: task.hoster,
        useByseChain: manager._shouldUseByseViaVoeChain(task),
        useVoeNative: manager._shouldUseVoeNativeRemote(task),
        hasChainEntry: manager._voeChainMap.has(canonicalFileKey),
      });
    };

    const addResult = manager.addJobs(createTasks(order));

    assert.equal(addResult.added, 2, order);
    assert.equal(planCalls, 1, order);
    assert.equal(registeredPlans.length, 0, order);
    assert.equal(manager._voeChainMap.has(canonicalFileKey), true, order);

    const byseSnapshot = runSnapshots.find((item) => item.hoster === 'byse.sx');
    const voeSnapshot = runSnapshots.find((item) => item.hoster === 'voe.sx');
    assert.ok(byseSnapshot, order);
    assert.ok(voeSnapshot, order);
    assert.equal(byseSnapshot.useByseChain, true, order);
    assert.equal(byseSnapshot.hasChainEntry, true, order);
    assert.equal(voeSnapshot.useVoeNative, true, order);
  }
});

test('DoodstreamUploader._getUploadServer marks plain-text server outage as hosterTransient', async () => {
  const manager = new UploadManager({}, {}, {});
  for (const body of ['Uploads are temporarily unavailable', 'No servers available for uploads']) {
    const requestedUrls = [];
    const uploader = new DoodstreamUploader('demo@example.invalid', 'secret');
    uploader._fetch = async (url) => {
      requestedUrls.push(url);
      return {
        status: 200,
        headers: { get: () => 'text/plain; charset=utf-8' },
        text: async () => body,
      };
    };

    let caught = null;
    try {
      await uploader._getUploadServer();
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof Error, body);
    assert.equal(caught.hosterTransient, true, body);
    assert.equal(manager._isHosterTransientError(caught), true, body);
    assert.doesNotMatch(caught.message, /Endpoint ge/i);
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /\?op=upload_get_srv$/);
  }
});
