'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CloudDropBridgeClient,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  redactBridgeSecrets
} = require('../lib/clouddrop-bridge');
const {
  resolveMegaMetadata
} = require('../lib/mega-metadata');

const TOKEN_A = `cdmhu_${'a1b2c3d4'.repeat(8)}`;
const TOKEN_B = `cdmhu_${'f0e1d2c3'.repeat(8)}`;

function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 15) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Condition timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req) : null;
      await handler(req, res, url, body);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    })
  };
}

function makeFileKey(seed) {
  const rawKey32 = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    rawKey32[i] = (seed * 31 + i * 17 + 11) & 0xff;
  }
  const fileKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = rawKey32[i] ^ rawKey32[i + 16];
  }
  return {
    rawKey32,
    fileKey16,
    b64: rawKey32.toString('base64url')
  };
}

function makeFolderKey(seed) {
  const folderKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    folderKey16[i] = (seed * 41 + i * 19 + 5) & 0xff;
  }
  return {
    folderKey16,
    b64: folderKey16.toString('base64url')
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
    }
  };
}

function assertNoSecretLeaks(serialized, secrets) {
  for (const secret of secrets) {
    assert.equal(
      serialized.includes(secret),
      false,
      `Detected leaked secret fragment (${secret.slice(0, 8)}...)`
    );
  }
}

function holdPollRequest(req, res, delayMs = 300) {
  return new Promise(resolve => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      resolve();
    }, delayMs);
    req.on('close', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

test('stress 1: 100-file multi-season batch enforces bounded concurrency, keeps heartbeat alive, preserves order, and leaks 0 secrets', async () => {
  const folderSpecs = [
    { folderId: 'SEAS0001', seasonLabel: 'Staffel.01', seed: 101, count: 25 },
    { folderId: 'SEAS0002', seasonLabel: 'Staffel.02', seed: 202, count: 25 }
  ];

  const folderTrees = new Map();
  const folderApiCalls = new Map();
  const orderedInputs = [];
  const secretPool = [TOKEN_A];

  for (const spec of folderSpecs) {
    const folderKey = makeFolderKey(spec.seed);
    secretPool.push(folderKey.b64);
    const rootKey = makeFolderKey(spec.seed + 1);
    const seasonKey = makeFolderKey(spec.seed + 2);
    const rootNode = {
      h: `RT${spec.folderId.slice(-6)}`,
      p: '',
      t: 1,
      k: encryptFolderNodeKey(rootKey.folderKey16, folderKey.folderKey16),
      a: encryptMegaAttributes({ n: 'SerieX' }, rootKey.folderKey16)
    };
    const seasonNode = {
      h: `SN${spec.folderId.slice(-6)}`,
      p: rootNode.h,
      t: 1,
      k: encryptFolderNodeKey(seasonKey.folderKey16, folderKey.folderKey16),
      a: encryptMegaAttributes({ n: spec.seasonLabel }, seasonKey.folderKey16)
    };
    const fileNodes = [];
    for (let ep = 1; ep <= spec.count; ep += 1) {
      const nodeId = `S${spec.seed % 10}E${String(ep).padStart(5, '0')}`;
      const fileKey = makeFileKey(spec.seed * 10 + ep);
      const fileName = `SerieX.${spec.seasonLabel}.E${String(ep).padStart(2, '0')}.1080p.mkv`;
      fileNodes.push({
        h: nodeId,
        p: seasonNode.h,
        t: 0,
        s: 1200000000 + ep * 1000,
        ts: 1700100000 + ep,
        k: encryptFolderNodeKey(fileKey.rawKey32, folderKey.folderKey16),
        a: encryptMegaAttributes({ n: fileName }, fileKey.fileKey16)
      });
      orderedInputs.push({
        cloudFileId: `cf-${spec.folderId}-${ep}`,
        expectedNodeId: nodeId,
        expectedFileName: fileName,
        megaUrl: `https://mega.nz/folder/${spec.folderId}#${folderKey.b64}/file/${nodeId}`
      });
    }
    folderTrees.set(spec.folderId, [rootNode, seasonNode, ...fileNodes]);
    folderApiCalls.set(spec.folderId, 0);
  }

  const standaloneById = new Map();
  for (let i = 1; i <= 50; i += 1) {
    const seasonNum = i <= 25 ? 3 : 4;
    const epNum = i <= 25 ? i : i - 25;
    const fileId = `STND${String(i).padStart(4, '0')}`;
    const fileKey = makeFileKey(500 + i);
    secretPool.push(fileKey.b64);
    const fileName = `SerieX.Staffel.0${seasonNum}.E${String(epNum).padStart(2, '0')}.1080p.mkv`;
    const delayMs = ((51 - i) % 7) * 5 + 12;
    standaloneById.set(fileId, {
      fileId,
      fileName,
      fileKey,
      delayMs,
      size: 1400000000 + i * 2048
    });
    orderedInputs.push({
      cloudFileId: `cf-stnd-${i}`,
      expectedNodeId: fileId,
      expectedFileName: fileName,
      megaUrl: `https://mega.nz/file/${fileId}#${fileKey.b64}`
    });
  }

  assert.equal(orderedInputs.length, 100);

  let inFlightMega = 0;
  let maxInFlightMega = 0;
  let megaApiCalls = 0;

  const megaFetchImpl = async (urlString, init) => {
    const parsedUrl = new URL(urlString);
    const folderId = parsedUrl.searchParams.get('n');
    const [cmd] = JSON.parse(init.body);
    megaApiCalls += 1;
    inFlightMega += 1;
    if (inFlightMega > maxInFlightMega) maxInFlightMega = inFlightMega;
    try {
      if (cmd.a === 'f' && folderId) {
        folderApiCalls.set(folderId, (folderApiCalls.get(folderId) || 0) + 1);
        await sleep(30);
        return jsonResponse([{ f: folderTrees.get(folderId) }]);
      }
      if (cmd.a === 'g' && cmd.p) {
        const spec = standaloneById.get(cmd.p);
        assert.ok(spec, `Unknown fileId ${cmd.p}`);
        await sleep(spec.delayMs);
        const at = encryptMegaAttributes({ n: spec.fileName }, spec.fileKey.fileKey16);
        return jsonResponse([{ s: spec.size, ts: 1700200000, at }]);
      }
      return jsonResponse([-2]);
    } finally {
      inFlightMega -= 1;
    }
  };

  let heartbeatCount = 0;
  let heartbeatsDuringJob = 0;
  let jobRunning = false;
  let delivered = false;
  const ackedPayloads = [];
  const logs = [];

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatCount += 1;
      if (jobRunning) heartbeatsDuringJob += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'stress-cli-1', name: 'STRESS-NODE', accountUsername: 'MEGA', lastSeenAt: new Date().toISOString() },
        serverTime: new Date().toISOString()
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      if (!delivered) {
        delivered = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [{
            jobId: 'stress-100-batch',
            sourceLabel: 'SerieX S01-S04 (100 Dateien)',
            hosters: ['voe.sx', 'byse.sx'],
            autoStart: true,
            skipDuplicates: false,
            files: orderedInputs.map(item => ({
              cloudFileId: item.cloudFileId,
              filename: item.expectedFileName,
              megaUrl: item.megaUrl
            }))
          }]
        }));
        return;
      }
      await holdPollRequest(req, res, 250);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/stress-100-batch/ack') {
      ackedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const resolvedOrder = [];
  const client = new CloudDropBridgeClient({
    getSettings: () => ({
      enabled: true,
      baseUrl: server.baseUrl,
      token: TOKEN_A,
      clientName: 'STRESS-NODE',
      hosters: ['voe.sx', 'byse.sx']
    }),
    getRuntimeInfo: () => ({
      appVersion: '2.1.99',
      availableHosters: ['voe.sx', 'byse.sx', 'vidmoly.me'],
      defaultHosters: ['voe.sx', 'byse.sx']
    }),
    onJob: async job => {
      jobRunning = true;
      try {
        const rawText = job.files.map(f => f.megaUrl).join('\n');
        const { files, errors } = await resolveMegaMetadata(rawText, {
          bestEffort: true,
          concurrency: 6,
          timeoutMs: 5000,
          fetchImpl: megaFetchImpl
        });
        resolvedOrder.push(...files);
        return {
          status: errors.length > 0 ? 'partial' : 'completed',
          resolvedCount: files.length,
          queuedCount: files.length,
          duplicateCount: 0,
          skippedCount: errors.length,
          started: true,
          error: null,
          details: files.map(file => ({
            filename: file.fileName,
            outcome: 'queued',
            hosters: ['voe.sx', 'byse.sx']
          }))
        };
      } finally {
        jobRunning = false;
      }
    },
    logger: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg)
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 45,
    ackRetryDelaysMs: [10, 20],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => ackedPayloads.length === 1, 10000);
    await client.stop();

    assert.equal(resolvedOrder.length, 100);
    assert.deepEqual(
      resolvedOrder.map(item => item.nodeId),
      orderedInputs.map(item => item.expectedNodeId)
    );
    assert.deepEqual(
      resolvedOrder.map(item => item.fileName),
      orderedInputs.map(item => item.expectedFileName)
    );
    assert.ok(maxInFlightMega <= 6, `expected maxInFlightMega <= 6, got ${maxInFlightMega}`);
    assert.ok(maxInFlightMega >= 2, `expected concurrent Mega resolution, got ${maxInFlightMega}`);
    assert.equal(folderApiCalls.get('SEAS0001'), 1);
    assert.equal(folderApiCalls.get('SEAS0002'), 1);
    assert.equal(megaApiCalls, 52);
    assert.ok(heartbeatsDuringJob >= 2, `expected >= 2 heartbeats during 100-file resolve, got ${heartbeatsDuringJob}`);
    assert.ok(heartbeatCount >= 3, `expected >= 3 total heartbeats, got ${heartbeatCount}`);

    const ack = ackedPayloads[0];
    assert.equal(ack.status, 'completed');
    assert.equal(ack.resolvedCount, 100);
    assert.equal(ack.queuedCount, 100);
    assert.equal(ack.duplicateCount, 0);
    assert.equal(ack.skippedCount, 0);
    assert.equal(ack.started, true);
    assert.equal(ack.details.length, 100);
    assert.deepEqual(
      ack.details.map(item => item.filename),
      orderedInputs.map(item => item.expectedFileName)
    );

    const status = client.getStatus();
    assert.equal(status.lastJobSummary.jobId, 'stress-100-batch');
    assert.equal(status.lastJobSummary.queuedCount, 100);

    const surface = JSON.stringify({ ack, status, logs });
    assertNoSecretLeaks(surface, secretPool);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('stress 2: burst of 5 rapid sequential and overlapping sends delivers 5/5 ACKs with 0 dropped jobs and 0 double-executions', async () => {
  const buildFiles = (prefix, count, seedBase) => Array.from({ length: count }, (_, idx) => {
    const fileId = `${prefix}${String(idx + 1).padStart(4, '0')}`;
    const key = makeFileKey(seedBase + idx);
    return {
      cloudFileId: `cf-${fileId}`,
      filename: `${prefix}_Ep${String(idx + 1).padStart(2, '0')}.mkv`,
      megaUrl: `https://mega.nz/file/${fileId}#${key.b64}`
    };
  });

  const job1 = { jobId: 'burst-01', sourceLabel: 'Send 1 (1 Datei)', files: buildFiles('B1', 1, 10) };
  const job2 = { jobId: 'burst-02', sourceLabel: 'Send 2 (3 Dateien)', files: buildFiles('B2', 3, 20) };
  const job3 = { jobId: 'burst-03', sourceLabel: 'Send 3 (5 Dateien)', files: buildFiles('B3', 5, 30) };
  const job4 = { jobId: 'burst-04', sourceLabel: 'Send 4 (25 Dateien)', files: buildFiles('B4', 25, 40) };
  const job5 = { jobId: 'burst-05', sourceLabel: 'Send 5 (Re-Send 3 Dateien)', files: job2.files };

  const pollQueue = [
    [job1, job2],
    [job2, job3, job4],
    [job4, job5, job1]
  ];
  let pollIndex = 0;
  const acksByJobId = new Map();
  let totalAckRequests = 0;

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'burst-cli', name: 'BURST-PC', accountUsername: 'MEGA', lastSeenAt: new Date().toISOString() },
        serverTime: new Date().toISOString()
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      if (pollIndex < pollQueue.length) {
        const batch = pollQueue[pollIndex];
        pollIndex += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: batch }));
        return;
      }
      await holdPollRequest(req, res, 250);
      return;
    }
    const ackMatch = /^\/api\/cloud\/mhu-bridge\/jobs\/([^/]+)\/ack$/.exec(url.pathname);
    if (req.method === 'POST' && ackMatch) {
      const jobId = decodeURIComponent(ackMatch[1]);
      totalAckRequests += 1;
      acksByJobId.set(jobId, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const executionCounts = new Map();
  let concurrentOverlapAttempted = false;
  let clientRef = null;

  const client = new CloudDropBridgeClient({
    getSettings: () => ({
      enabled: true,
      baseUrl: server.baseUrl,
      token: TOKEN_A,
      clientName: 'BURST-PC'
    }),
    onJob: async job => {
      executionCounts.set(job.jobId, (executionCounts.get(job.jobId) || 0) + 1);
      if (job.jobId === 'burst-04' && !concurrentOverlapAttempted) {
        concurrentOverlapAttempted = true;
        const overlapPromise = clientRef._handleJob(
          clientRef._generation,
          { baseUrl: server.baseUrl, token: TOKEN_A },
          job,
          clientRef._stopEpoch
        );
        await sleep(35);
        await overlapPromise;
      } else {
        await sleep(10);
      }
      return {
        status: 'completed',
        resolvedCount: job.files.length,
        queuedCount: job.files.length,
        duplicateCount: 0,
        skippedCount: 0,
        started: true,
        error: null,
        details: job.files.map(file => ({
          filename: file.filename,
          outcome: 'queued',
          hosters: ['voe.sx']
        }))
      };
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 500,
    ackRetryDelaysMs: [10, 20],
    jitterRatio: 0
  });
  clientRef = client;

  try {
    client.start();
    await waitForCondition(() => acksByJobId.size === 5 && pollIndex === 3, 6000);
    await sleep(80);
    await client.stop();

    assert.equal(concurrentOverlapAttempted, true);
    assert.equal(acksByJobId.size, 5);
    assert.equal(totalAckRequests, 5);
    const expectedCounts = {
      'burst-01': 1,
      'burst-02': 3,
      'burst-03': 5,
      'burst-04': 25,
      'burst-05': 3
    };
    for (const [jobId, expectedFiles] of Object.entries(expectedCounts)) {
      assert.equal(executionCounts.get(jobId), 1, `expected ${jobId} to run exactly once`);
      const ack = acksByJobId.get(jobId);
      assert.ok(ack, `missing ack for ${jobId}`);
      assert.equal(ack.status, 'completed');
      assert.equal(ack.queuedCount, expectedFiles);
      assert.equal(ack.resolvedCount, expectedFiles);
      assert.equal(client._processedJobIds.has(jobId), true);
    }
    assert.equal(client._inFlightJobIds.size, 0);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('stress 3: mixed valid + dead (-9) + transient (-3 and 503) Mega links recover retries, isolate dead links as partial, and leak 0 #keys', async () => {
  const specs = [
    { id: 'MIXVAL01', name: 'Ep01.Valid.mkv', mode: 'valid', seed: 301 },
    { id: 'MIXTRN02', name: 'Ep02.RetryMinus3.mkv', mode: 'transient-3', seed: 302 },
    { id: 'MIXDED03', name: 'Ep03.Dead.mkv', mode: 'dead-9', seed: 303 },
    { id: 'MIX50304', name: 'Ep04.Retry503.mkv', mode: 'transient-503', seed: 304 },
    { id: 'MIXVAL05', name: 'Ep05.Valid.mkv', mode: 'valid', seed: 305 },
    { id: 'MIXDED06', name: 'Ep06.Dead2.mkv', mode: 'dead-9', seed: 306 }
  ].map(item => {
    const key = makeFileKey(item.seed);
    return {
      ...item,
      key,
      megaUrl: `https://mega.nz/file/${item.id}#${key.b64}`
    };
  });

  const byId = new Map(specs.map(s => [s.id, s]));
  const attemptsById = new Map();
  const secrets = [TOKEN_A, ...specs.map(s => s.key.b64)];

  const megaFetchImpl = async (_url, init) => {
    const [{ p: fileId }] = JSON.parse(init.body);
    const spec = byId.get(fileId);
    const attempt = (attemptsById.get(fileId) || 0) + 1;
    attemptsById.set(fileId, attempt);

    if (spec.mode === 'dead-9') {
      return jsonResponse([-9]);
    }
    if (spec.mode === 'transient-3' && attempt <= 2) {
      return jsonResponse([-3]);
    }
    if (spec.mode === 'transient-503' && attempt <= 2) {
      return jsonResponse({ error: 'Upstream busy' }, 503);
    }
    const at = encryptMegaAttributes({ n: spec.name }, spec.key.fileKey16);
    return jsonResponse([{ s: 900000000, ts: 1700300000, at }]);
  };

  let delivered = false;
  const acked = [];
  const logs = [];

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, client: { id: 'mix-cli', name: 'MIX-PC', accountUsername: 'MEGA' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      if (!delivered) {
        delivered = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [{
            jobId: 'chaos-mixed-1',
            sourceLabel: 'Mixed Batch (6 Dateien)',
            files: specs.map(s => ({ cloudFileId: s.id, filename: s.name, megaUrl: s.megaUrl }))
          }]
        }));
        return;
      }
      await holdPollRequest(req, res, 250);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/chaos-mixed-1/ack') {
      acked.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let capturedResolveResult = null;
  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: TOKEN_A, clientName: 'MIX-PC' }),
    onJob: async job => {
      const rawText = job.files.map(f => f.megaUrl).join('\n');
      const result = await resolveMegaMetadata(rawText, {
        bestEffort: true,
        concurrency: 4,
        retryDelaysMs: [10, 20],
        timeoutMs: 3000,
        fetchImpl: megaFetchImpl
      });
      capturedResolveResult = result;
      const details = [
        ...result.files.map(file => ({
          filename: file.fileName,
          outcome: 'queued',
          hosters: ['voe.sx']
        })),
        ...result.errors.map(err => ({
          filename: redactBridgeSecrets(err.rawUrl),
          outcome: 'error',
          hosters: [],
          reason: redactBridgeSecrets(err.error)
        }))
      ];
      return {
        status: result.errors.length > 0 && result.files.length > 0 ? 'partial' : 'completed',
        resolvedCount: result.files.length,
        queuedCount: result.files.length,
        duplicateCount: 0,
        skippedCount: result.errors.length,
        started: result.files.length > 0,
        error: result.errors.length > 0 ? result.errors[0].error : null,
        details
      };
    },
    logger: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg)
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 500,
    ackRetryDelaysMs: [10, 20],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => acked.length === 1, 6000);
    await client.stop();

    assert.equal(attemptsById.get('MIXTRN02'), 3);
    assert.equal(attemptsById.get('MIX50304'), 3);
    assert.equal(attemptsById.get('MIXDED03'), 1);
    assert.equal(attemptsById.get('MIXDED06'), 1);

    assert.equal(capturedResolveResult.files.length, 4);
    assert.deepEqual(
      capturedResolveResult.files.map(f => f.nodeId),
      ['MIXVAL01', 'MIXTRN02', 'MIX50304', 'MIXVAL05']
    );
    assert.equal(capturedResolveResult.errors.length, 2);
    assert.deepEqual(
      capturedResolveResult.errors.map(e => e.entry.id),
      ['MIXDED03', 'MIXDED06']
    );

    const ack = acked[0];
    assert.equal(ack.status, 'partial');
    assert.equal(ack.resolvedCount, 4);
    assert.equal(ack.queuedCount, 4);
    assert.equal(ack.skippedCount, 2);
    assert.equal(ack.started, true);
    assert.match(ack.error, /MEGA_ENOENT/);
    assert.equal(ack.details.filter(d => d.outcome === 'queued').length, 4);
    assert.equal(ack.details.filter(d => d.outcome === 'error').length, 2);

    const status = client.getStatus();
    assert.equal(status.lastJobSummary.status, 'partial');
    assert.equal(status.lastJobSummary.queuedCount, 4);
    assert.equal(status.lastJobSummary.skippedCount, 2);

    const surface = JSON.stringify({ capturedResolveResultErrors: capturedResolveResult.errors, ack, status, logs });
    assertNoSecretLeaks(surface, secrets);
    assert.equal(capturedResolveResult.errors[0].rawUrl.includes('#<redacted>'), true);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('stress 4: mid-job token reconfigure() aborts old-token ACK and clears lastJobSummary while new token survives 503 ACK storm', async () => {
  let currentSettings = {
    enabled: true,
    baseUrl: '',
    token: TOKEN_A,
    clientName: 'NODE-ALPHA'
  };

  let ackAttempts = 0;
  const ackTokensSeen = [];
  const ackedPayloads = [];
  const heartbeatTokens = [];
  let tokenAPollCount = 0;
  let tokenBPollCount = 0;
  let releaseJob = null;
  const jobStartedPromise = new Promise(resolve => {
    releaseJob = { notifyStarted: resolve, release: null };
  });
  const jobGate = new Promise(resolve => {
    releaseJob.release = resolve;
  });

  const jobPayload = {
    jobId: 'reconf-ack-storm-1',
    sourceLabel: 'Staffel.Reconf (4 Dateien)',
    files: [
      { cloudFileId: 'r1', filename: 'R1.mkv', megaUrl: `https://mega.nz/file/RECONF01#${makeFileKey(401).b64}` }
    ]
  };

  const tokenBJobPayload = {
    jobId: 'reconf-ack-storm-2',
    sourceLabel: 'Staffel.Reconf.B (1 Datei)',
    files: [
      { cloudFileId: 'r2', filename: 'R2.mkv', megaUrl: `https://mega.nz/file/RECONF02#${makeFileKey(402).b64}` }
    ]
  };
  let releaseSecondPoll = false;

  const server = await startMockServer(async (req, res, url, body) => {
    const auth = req.headers.authorization;
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatTokens.push(auth);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: {
          id: auth === `Bearer ${TOKEN_B}` ? 'cli-beta' : 'cli-alpha',
          name: auth === `Bearer ${TOKEN_B}` ? 'NODE-BETA' : 'NODE-ALPHA',
          accountUsername: 'MEGA',
          lastSeenAt: new Date().toISOString()
        },
        serverTime: new Date().toISOString()
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      const bearerHeader = String(auth || '');
      if (bearerHeader.endsWith(TOKEN_A)) {
        tokenAPollCount += 1;
        if (tokenAPollCount === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, jobs: [jobPayload] }));
          return;
        }
      } else if (bearerHeader.endsWith(TOKEN_B)) {
        tokenBPollCount += 1;
        if (tokenBPollCount === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, jobs: [jobPayload] }));
          return;
        }
        if (releaseSecondPoll) {
          releaseSecondPoll = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, jobs: [tokenBJobPayload] }));
          return;
        }
      }
      await holdPollRequest(req, res, 100);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/reconf-ack-storm-1/ack') {
      ackAttempts += 1;
      ackTokensSeen.push(auth);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/reconf-ack-storm-2/ack') {
      ackAttempts += 1;
      ackTokensSeen.push(auth);
      if (ackAttempts <= 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `CloudDrop restart #${ackAttempts}` }));
        return;
      }
      ackedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  let onJobExecutions = 0;

  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    onJob: async job => {
      onJobExecutions += 1;
      if (job.jobId === 'reconf-ack-storm-1') {
        releaseJob.notifyStarted();
        await jobGate;
      }
      return {
        status: 'completed',
        resolvedCount: 1,
        queuedCount: 1,
        duplicateCount: 0,
        skippedCount: 0,
        started: true,
        error: null,
        details: [{ filename: job.files[0].filename, outcome: 'queued', hosters: ['voe.sx'] }]
      };
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 500,
    ackRetryDelaysMs: [15, 25, 35, 45],
    jitterRatio: 0
  });

  try {
    client.start();
    await jobStartedPromise;

    const genBeforeNoop = client._generation;
    client.reconfigure();
    assert.equal(client._generation, genBeforeNoop);

    currentSettings = {
      enabled: true,
      baseUrl: server.baseUrl,
      token: TOKEN_B,
      clientName: 'NODE-BETA'
    };
    client.reconfigure();
    assert.ok(client._generation > genBeforeNoop);

    await waitForCondition(() => tokenBPollCount >= 1, 5000);
    await sleep(40);
    assert.equal(onJobExecutions, 1);

    releaseJob.release();
    await waitForCondition(() => !client._inFlightJobIds.has('reconf-ack-storm-1'), 4000);
    await sleep(50);

    assert.equal(ackAttempts, 0);
    assert.deepEqual(ackTokensSeen, []);
    const statusAfterTokenSwitch = client.getStatus();
    assert.equal(statusAfterTokenSwitch.state, 'connected');
    assert.equal(statusAfterTokenSwitch.clientId, 'cli-beta');
    assert.equal(statusAfterTokenSwitch.lastJobSummary, null);
    assert.equal(statusAfterTokenSwitch.lastJobAt, null);

    releaseSecondPoll = true;
    await waitForCondition(() => ackedPayloads.length === 1, 6000);

    assert.equal(onJobExecutions, 2);
    assert.equal(ackAttempts, 4);
    assert.deepEqual(ackTokensSeen, [
      `Bearer ${TOKEN_B}`,
      `Bearer ${TOKEN_B}`,
      `Bearer ${TOKEN_B}`,
      `Bearer ${TOKEN_B}`
    ]);
    assert.equal(ackedPayloads[0].status, 'completed');
    assert.equal(ackedPayloads[0].queuedCount, 1);

    const status = client.getStatus();
    assert.equal(status.lastJobSummary.jobId, 'reconf-ack-storm-2');
    assert.equal(status.lastJobSummary.status, 'completed');
    assert.equal(status.lastJobSummary.queuedCount, 1);
    assert.ok(status.lastJobAt);
    assert.equal(heartbeatTokens.includes(`Bearer ${TOKEN_A}`), true);
    assert.equal(heartbeatTokens.includes(`Bearer ${TOKEN_B}`), true);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('stress 5: explicit re-upload (skipDuplicates: false default) vs opt-in duplicate filter (skipDuplicates: true, excluding clouddrop.cc, per-target-hoster)', async () => {
  assert.equal(DEFAULT_CLOUDDROP_BRIDGE_SETTINGS.skipDuplicates, false);

  const originalLoad = Module._load;
  const secretStorePath = require.resolve('../lib/secret-store');
  const configStorePath = require.resolve('../lib/config-store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-bridge-stress-dup-'));

  const fakeSafeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`dpapi:${value}`, 'utf8'),
    decryptStringAsync: async buf => {
      const raw = Buffer.from(buf).toString('utf8');
      if (!raw.startsWith('dpapi:')) throw new Error('bad ciphertext');
      return { result: raw.slice('dpapi:'.length), shouldReEncrypt: false };
    }
  };

  let client = null;
  let server = null;

  try {
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
    Module._load = function mockedLoad(request) {
      if (request === 'electron') {
        return { safeStorage: fakeSafeStorage };
      }
      return originalLoad.apply(this, arguments);
    };

    const secretStore = require('../lib/secret-store');
    const ConfigStore = require('../lib/config-store');

    const mockApp = {
      isPackaged: true,
      getPath: () => tmpDir,
      commandLine: { hasSwitch: () => false }
    };
    const store = new ConfigStore(mockApp);
    await store.init();

    await store.saveMegaSettings({
      cloudDropBridge: {
        enabled: true,
        baseUrl: 'https://clouddrop.cc',
        token: TOKEN_A,
        clientName: 'DUP-TEST-PC',
        hosters: ['voe.sx', 'byse.sx', 'clouddrop.cc']
      }
    });

    const rawConfigOnDisk = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawConfigOnDisk.includes(TOKEN_A), false);
    const parsedOnDisk = JSON.parse(rawConfigOnDisk);
    assert.equal(secretStore.isEncrypted(parsedOnDisk.globalSettings.mega.cloudDropBridge.token), true);

    const savedBridge = store.load().globalSettings.mega.cloudDropBridge;
    assert.equal(savedBridge.skipDuplicates, false);
    assert.deepEqual(savedBridge.hosters, ['voe.sx', 'byse.sx']);

    await store.appendHistory({
      id: 'hist-1',
      timestamp: '2026-12-12T20:00:00.000Z',
      files: [
        {
          name: 'Show.S01E01.mkv',
          results: [
            { hoster: 'clouddrop.cc', status: 'done', url: 'https://clouddrop.cc/f/1' },
            { hoster: 'voe.sx', status: 'done', url: 'https://voe.sx/e/1' }
          ]
        },
        {
          name: 'Show.S01E02.mkv',
          results: [
            { hoster: 'voe.sx', status: 'done', url: 'https://voe.sx/e/2' },
            { hoster: 'byse.sx', status: 'done', url: 'https://byse.sx/e/2' }
          ]
        },
        {
          name: 'Show.S01E03.mkv',
          results: [
            { hoster: 'clouddrop.cc', status: 'done', url: 'https://clouddrop.cc/f/3' }
          ]
        }
      ]
    });

    const fileSpecs = [
      { id: 'DUPFIL01', name: 'Show.S01E01.mkv', seed: 601 },
      { id: 'DUPFIL02', name: 'Show.S01E02.mkv', seed: 602 },
      { id: 'DUPFIL03', name: 'Show.S01E03.mkv', seed: 603 }
    ].map(item => {
      const key = makeFileKey(item.seed);
      return { ...item, key, megaUrl: `https://mega.nz/file/${item.id}#${key.b64}` };
    });
    const byId = new Map(fileSpecs.map(s => [s.id, s]));

    const megaFetchImpl = async (_url, init) => {
      const [{ p: fileId }] = JSON.parse(init.body);
      const spec = byId.get(fileId);
      const at = encryptMegaAttributes({ n: spec.name }, spec.key.fileKey16);
      return jsonResponse([{ s: 750000000, ts: 1700400000, at }]);
    };

    const loadDuplicateMapExcludingCloudDrop = async () => {
      const dupMap = new Map();
      const history = await store.loadHistory();
      for (const batch of Array.isArray(history) ? history : []) {
        for (const file of Array.isArray(batch?.files) ? batch.files : []) {
          const nameKey = String(file?.name || '').trim().toLowerCase();
          if (!nameKey) continue;
          for (const res of Array.isArray(file?.results) ? file.results : []) {
            if (res?.status !== 'done' || !res.hoster) continue;
            const hoster = String(res.hoster).trim().toLowerCase();
            if (!hoster || hoster === 'clouddrop.cc') continue;
            if (!dupMap.has(nameKey)) dupMap.set(nameKey, new Set());
            dupMap.get(nameKey).add(hoster);
          }
        }
      }
      return dupMap;
    };

    const jobsToDeliver = [
      {
        jobId: 'dup-default-false',
        sourceLabel: 'Manual Send Default',
        hosters: null,
        skipDuplicates: null,
        files: fileSpecs.map(s => ({ cloudFileId: s.id, filename: s.name, megaUrl: s.megaUrl }))
      },
      {
        jobId: 'dup-opt-in-true',
        sourceLabel: 'Opt-In Dedup Send',
        hosters: null,
        skipDuplicates: true,
        files: fileSpecs.map(s => ({ cloudFileId: s.id, filename: s.name, megaUrl: s.megaUrl }))
      },
      {
        jobId: 'dup-explicit-override-false',
        sourceLabel: 'Explicit Re-Upload Override',
        hosters: null,
        skipDuplicates: false,
        files: fileSpecs.map(s => ({ cloudFileId: s.id, filename: s.name, megaUrl: s.megaUrl }))
      }
    ];

    let pollStep = 0;
    const acksByJobId = new Map();
    const enqueuedByJobId = new Map();

    server = await startMockServer(async (req, res, url, body) => {
      if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, client: { id: 'dup-cli', name: 'DUP-TEST-PC', accountUsername: 'MEGA' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
        if (pollStep < jobsToDeliver.length) {
          const nextJob = jobsToDeliver[pollStep];
          pollStep += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, jobs: [nextJob] }));
          return;
        }
        await holdPollRequest(req, res, 250);
        return;
      }
      const match = /^\/api\/cloud\/mhu-bridge\/jobs\/([^/]+)\/ack$/.exec(url.pathname);
      if (req.method === 'POST' && match) {
        acksByJobId.set(decodeURIComponent(match[1]), body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await store.saveMegaSettings({
      cloudDropBridge: {
        baseUrl: server.baseUrl
      }
    });
    assert.equal(store.load().globalSettings.mega.cloudDropBridge.token, '');

    await store.saveMegaSettings({
      cloudDropBridge: {
        baseUrl: server.baseUrl,
        token: TOKEN_A
      }
    });
    assert.equal(store.load().globalSettings.mega.cloudDropBridge.token, TOKEN_A);

    client = new CloudDropBridgeClient({
      getSettings: () => store.load().globalSettings.mega.cloudDropBridge,
      onJob: async job => {
        if (job.jobId === 'dup-explicit-override-false') {
          await store.saveMegaSettings({ cloudDropBridge: { skipDuplicates: true } });
        }
        const bridgeSettings = store.load().globalSettings.mega.cloudDropBridge;
        const effectiveSkipDuplicates = typeof job.skipDuplicates === 'boolean'
          ? job.skipDuplicates
          : (bridgeSettings.skipDuplicates === true);
        const effectiveTargetHosters = bridgeSettings.hosters.filter(h => h !== 'clouddrop.cc');
        const { files } = await resolveMegaMetadata(job.files.map(f => f.megaUrl).join('\n'), {
          bestEffort: true,
          concurrency: 4,
          fetchImpl: megaFetchImpl
        });
        const dupMap = effectiveSkipDuplicates ? await loadDuplicateMapExcludingCloudDrop() : new Map();

        const queued = [];
        const details = [];
        let duplicateCount = 0;

        for (const file of files) {
          if (effectiveSkipDuplicates) {
            const existingHosters = dupMap.get(file.fileName.toLowerCase()) || new Set();
            const remainingHosters = effectiveTargetHosters.filter(h => !existingHosters.has(h));
            const matchedHosters = effectiveTargetHosters.filter(h => existingHosters.has(h));
            if (remainingHosters.length === 0) {
              duplicateCount += 1;
              details.push({
                filename: file.fileName,
                outcome: 'duplicate',
                hosters: matchedHosters,
                reason: 'Bereits auf allen Ziel-Hostern hochgeladen'
              });
              continue;
            }
            queued.push({ fileName: file.fileName, bridgeHosters: remainingHosters });
            details.push({ filename: file.fileName, outcome: 'queued', hosters: remainingHosters });
          } else {
            queued.push({ fileName: file.fileName, bridgeHosters: [...effectiveTargetHosters] });
            details.push({ filename: file.fileName, outcome: 'queued', hosters: [...effectiveTargetHosters] });
          }
        }

        enqueuedByJobId.set(job.jobId, queued);
        return {
          status: 'completed',
          resolvedCount: files.length,
          queuedCount: queued.length,
          duplicateCount,
          skippedCount: duplicateCount,
          started: queued.length > 0,
          error: null,
          details
        };
      },
      pollTimeoutSeconds: 1,
      heartbeatIntervalMs: 500,
      ackRetryDelaysMs: [10, 20],
      jitterRatio: 0
    });

    client.start();
    await waitForCondition(() => acksByJobId.size === 3, 6000);
    await client.stop();

    const defaultAck = acksByJobId.get('dup-default-false');
    assert.equal(defaultAck.queuedCount, 3);
    assert.equal(defaultAck.duplicateCount, 0);
    assert.deepEqual(enqueuedByJobId.get('dup-default-false'), [
      { fileName: 'Show.S01E01.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] },
      { fileName: 'Show.S01E02.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] },
      { fileName: 'Show.S01E03.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] }
    ]);

    const optInAck = acksByJobId.get('dup-opt-in-true');
    assert.equal(optInAck.queuedCount, 2);
    assert.equal(optInAck.duplicateCount, 1);
    assert.equal(optInAck.skippedCount, 1);
    assert.deepEqual(enqueuedByJobId.get('dup-opt-in-true'), [
      { fileName: 'Show.S01E01.mkv', bridgeHosters: ['byse.sx'] },
      { fileName: 'Show.S01E03.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] }
    ]);
    const dupDetail = optInAck.details.find(d => d.filename === 'Show.S01E02.mkv');
    assert.equal(dupDetail.outcome, 'duplicate');
    assert.deepEqual(dupDetail.hosters, ['voe.sx', 'byse.sx']);

    const overrideAck = acksByJobId.get('dup-explicit-override-false');
    assert.equal(overrideAck.queuedCount, 3);
    assert.equal(overrideAck.duplicateCount, 0);
    assert.deepEqual(enqueuedByJobId.get('dup-explicit-override-false'), [
      { fileName: 'Show.S01E01.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] },
      { fileName: 'Show.S01E02.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] },
      { fileName: 'Show.S01E03.mkv', bridgeHosters: ['voe.sx', 'byse.sx'] }
    ]);
  } finally {
    if (client) await client.stop();
    if (server) await server.close();
    Module._load = originalLoad;
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stress 6: token revoke (401) mid-session stops immediately with state unauthorized and 0 extra poll or heartbeat requests', async () => {
  let revoked = false;
  let pollRequests = 0;
  let pollRequestsAfterRevoke = 0;
  let heartbeatRequestsAfterRevoke = 0;
  let ackedCount = 0;
  const logs = [];

  const server = await startMockServer(async (req, res, url) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      if (revoked) {
        heartbeatRequestsAfterRevoke += 1;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Revoked token ${TOKEN_A}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'rev-cli', name: 'REVOKE-PC', accountUsername: 'MEGA', lastSeenAt: new Date().toISOString() },
        serverTime: new Date().toISOString()
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollRequests += 1;
      if (pollRequests === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [{
            jobId: 'pre-revoke-job',
            sourceLabel: 'Pre-Revoke',
            files: [{ cloudFileId: 'p1', filename: 'Pre.mkv', megaUrl: `https://mega.nz/file/PREREV01#${makeFileKey(701).b64}` }]
          }]
        }));
        return;
      }
      if (!revoked) {
        revoked = true;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Token widerrufen für ${TOKEN_A}` }));
        return;
      }
      pollRequestsAfterRevoke += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Still revoked' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/pre-revoke-job/ack') {
      ackedCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: TOKEN_A, clientName: 'REVOKE-PC' }),
    onJob: async () => ({
      status: 'completed',
      resolvedCount: 1,
      queuedCount: 1,
      duplicateCount: 0,
      skippedCount: 0,
      started: true,
      error: null,
      details: [{ filename: 'Pre.mkv', outcome: 'queued', hosters: ['voe.sx'] }]
    }),
    logger: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg)
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 40,
    backoffDelaysMs: [15, 25],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'unauthorized', 5000);
    const pollCountAt401 = pollRequests;
    const hbAfterAt401 = heartbeatRequestsAfterRevoke;

    await sleep(260);

    assert.equal(ackedCount, 1);
    assert.equal(pollCountAt401, 2);
    assert.equal(pollRequests, 2);
    assert.equal(pollRequestsAfterRevoke, 0);
    assert.equal(heartbeatRequestsAfterRevoke, hbAfterAt401);
    assert.equal(client._heartbeatTimer, null);

    const status = client.getStatus();
    assert.equal(status.state, 'unauthorized');
    assert.match(status.lastError, /widerrufen/);
    assertNoSecretLeaks(JSON.stringify({ status, logs }), [TOKEN_A]);
  } finally {
    await client.stop();
    await server.close();
  }
});
