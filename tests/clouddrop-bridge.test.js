'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Response } = globalThis;

const {
  CloudDropBridgeClient,
  CLOUDDROP_BRIDGE_HOSTER_LABELS,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  DEFAULT_POLL_TIMEOUT_SECONDS,
  DEFAULT_BACKOFF_DELAYS_MS,
  resolveBridgeSelectedHosters,
  buildBridgeHosterLabels,
  normalizeCloudDropBridgeSettings,
  validateCloudDropBridgeToken,
  validateCloudDropBridgeBaseUrl,
  redactBridgeSecrets
} = require('../lib/clouddrop-bridge');
const { createPortableSettingsSnapshot, prepareImportedSettings } = require('../lib/settings-backup');

const VALID_TOKEN = `cdmhu_${'a1b2c3d4'.repeat(8)}`;
const OTHER_TOKEN = `cdmhu_${'98765432'.repeat(8)}`;

function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 15) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error('Condition timed out'));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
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
      } catch (error) {
        reject(error);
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

test('settings defaults, token/url validation and normalization', () => {
  assert.deepEqual(DEFAULT_CLOUDDROP_BRIDGE_SETTINGS, {
    enabled: false,
    baseUrl: 'https://clouddrop.cc',
    token: '',
    clientName: '',
    autoStart: true,
    skipDuplicates: false,
    hosters: [],
    hostersUpdatedAt: null
  });
  assert.equal(DEFAULT_POLL_TIMEOUT_SECONDS, 20);
  assert.deepEqual(DEFAULT_BACKOFF_DELAYS_MS, [1000, 2000, 5000, 15000, 30000]);

  assert.equal(normalizeCloudDropBridgeSettings({}).skipDuplicates, false);
  assert.equal(normalizeCloudDropBridgeSettings({ skipDuplicates: true }).skipDuplicates, true);
  assert.equal(
    normalizeCloudDropBridgeSettings({ enabled: true }, { skipDuplicates: true }).skipDuplicates,
    true
  );
  assert.equal(
    normalizeCloudDropBridgeSettings({ skipDuplicates: false }, { skipDuplicates: true }).skipDuplicates,
    false
  );

  assert.equal(validateCloudDropBridgeToken(VALID_TOKEN), true);
  assert.equal(validateCloudDropBridgeToken(`  ${VALID_TOKEN}  `), true);
  assert.equal(validateCloudDropBridgeToken(VALID_TOKEN.toUpperCase()), false);
  assert.equal(validateCloudDropBridgeToken('cd_0123456789abcdef0123456789abcdef'), false);
  assert.equal(validateCloudDropBridgeToken('cdmhu_1234'), false);
  assert.equal(validateCloudDropBridgeToken(''), false);
  assert.equal(validateCloudDropBridgeToken(null), false);

  assert.equal(validateCloudDropBridgeBaseUrl(undefined), 'https://clouddrop.cc');
  assert.equal(validateCloudDropBridgeBaseUrl(''), 'https://clouddrop.cc');
  assert.equal(validateCloudDropBridgeBaseUrl('https://clouddrop.cc///'), 'https://clouddrop.cc');
  assert.equal(validateCloudDropBridgeBaseUrl('http://127.0.0.1:4567/'), 'http://127.0.0.1:4567');
  assert.equal(validateCloudDropBridgeBaseUrl('http://localhost:8080/sub/'), 'http://localhost:8080/sub');
  assert.equal(validateCloudDropBridgeBaseUrl('http://clouddrop.cc'), null);
  assert.equal(validateCloudDropBridgeBaseUrl('https://user:pass@clouddrop.cc'), null);
  assert.equal(validateCloudDropBridgeBaseUrl('https://clouddrop.cc?a=1'), null);
  assert.equal(validateCloudDropBridgeBaseUrl('ftp://clouddrop.cc'), null);
  assert.equal(validateCloudDropBridgeBaseUrl('not-a-url'), null);

  const existing = normalizeCloudDropBridgeSettings({
    enabled: true,
    baseUrl: 'https://clouddrop.cc/',
    token: VALID_TOKEN,
    clientName: '  VODSERVER-202  ',
    autoStart: false,
    skipDuplicates: true,
    hosters: ['VOE.SX', 'clouddrop.cc', 'byse.sx', 'voe.sx']
  });
  assert.deepEqual(existing, {
    enabled: true,
    baseUrl: 'https://clouddrop.cc',
    token: VALID_TOKEN,
    clientName: 'VODSERVER-202',
    autoStart: false,
    skipDuplicates: true,
    hosters: ['voe.sx', 'byse.sx'],
    hostersUpdatedAt: null
  });

  const preserved = normalizeCloudDropBridgeSettings({ enabled: true, token: '' }, existing);
  assert.equal(preserved.token, VALID_TOKEN);

  const clearedByFlag = normalizeCloudDropBridgeSettings({ clearToken: true }, existing);
  assert.equal(clearedByFlag.token, '');

  const clearedByAltFlag = normalizeCloudDropBridgeSettings({ clearCloudDropBridgeToken: true }, existing);
  assert.equal(clearedByAltFlag.token, '');
});

test('redactBridgeSecrets scrubs cdmhu tokens, Bearer headers, and MEGA key fragments', () => {
  const megaFile = 'https://mega.nz/file/AbCdEf12#SecretFileKey0123456789ABCDEF';
  const megaFolderFile = 'https://mega.nz/folder/Fold1234#SecretFolderKey0123456789/file/SubFile1';
  const megaShort = 'https://mega.nz/file/xxxx#yyyy';
  const megaLegacy = 'https://mega.nz/#!AbCdEf12!LegacySecretKey123456';
  const raw = `Auth failed for Bearer ${VALID_TOKEN} token=${OTHER_TOKEN} urls: ${megaFile}, ${megaFolderFile}, ${megaShort}, ${megaLegacy}`;

  const redacted = redactBridgeSecrets(raw);
  assert.equal(redacted.includes(VALID_TOKEN), false);
  assert.equal(redacted.includes(OTHER_TOKEN), false);
  assert.equal(redacted.includes('SecretFileKey0123456789ABCDEF'), false);
  assert.equal(redacted.includes('SecretFolderKey0123456789'), false);
  assert.equal(redacted.includes('#yyyy'), false);
  assert.equal(redacted.includes('LegacySecretKey123456'), false);
  assert.equal(redacted.includes('https://mega.nz/file/AbCdEf12#<redacted>'), true);
  assert.equal(redacted.includes('https://mega.nz/folder/Fold1234#<redacted>/file/SubFile1'), true);
  assert.equal(redacted.includes('cdmhu_<redacted>'), true);

  const fromError = redactBridgeSecrets(new Error(`Crash with ${VALID_TOKEN} on ${megaFile}`));
  assert.equal(fromError.includes(VALID_TOKEN), false);
  assert.equal(fromError.includes('SecretFileKey0123456789ABCDEF'), false);
});

test('testConnection sends heartbeat contract payload and handles 200, 401 and invalid inputs', async () => {
  const receivedHeartbeats = [];
  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      receivedHeartbeats.push({ auth: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${VALID_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Ungültiger oder widerrufener Bridge-Token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: {
          id: 'client-123',
          name: body.clientName,
          accountUsername: 'MEGA',
          lastSeenAt: '2026-12-13T00:25:00.000Z'
        },
        serverTime: '2026-12-13T00:25:00.000Z'
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new CloudDropBridgeClient({
      getSettings: () => ({
        enabled: true,
        baseUrl: server.baseUrl,
        token: VALID_TOKEN,
        clientName: 'VODSERVER-202',
        hosters: ['voe.sx', 'byse.sx']
      }),
      getRuntimeInfo: () => ({
        appVersion: '2.1.99',
        availableHosters: ['voe.sx', 'byse.sx', 'vidmoly.me', 'clouddrop.cc'],
        defaultHosters: ['voe.sx', 'byse.sx', 'vidmoly.me']
      })
    });

    const okResult = await client.testConnection();
    assert.equal(okResult.ok, true);
    assert.equal(okResult.statusCode, 200);
    assert.equal(okResult.client.id, 'client-123');
    assert.equal(okResult.client.accountUsername, 'MEGA');
    assert.equal(okResult.serverTime, '2026-12-13T00:25:00.000Z');
    assert.equal(okResult.error, null);

    assert.equal(receivedHeartbeats.length, 1);
    assert.equal(receivedHeartbeats[0].auth, `Bearer ${VALID_TOKEN}`);
    assert.deepEqual(receivedHeartbeats[0].body, {
      clientName: 'VODSERVER-202',
      appVersion: '2.1.99',
      availableHosters: ['voe.sx', 'byse.sx', 'vidmoly.me'],
      defaultHosters: ['voe.sx', 'byse.sx'],
      activeHosters: ['voe.sx', 'byse.sx', 'vidmoly.me'],
      selectedHosters: ['voe.sx', 'byse.sx'],
      hosterLabels: {
        'voe.sx': 'VOE',
        'byse.sx': 'BYSE',
        'vidmoly.me': 'Vidmoly'
      },
      ackedHostersRev: 0,
      knownHostersRev: 0,
      hostersRev: 0,
      hostersUpdatedAt: null
    });

    const unauthResult = await client.testConnection({ token: OTHER_TOKEN });
    assert.equal(unauthResult.ok, false);
    assert.equal(unauthResult.statusCode, 401);
    assert.match(unauthResult.error, /Bridge-Token/);

    const badTokenResult = await client.testConnection({ token: 'invalid-token' });
    assert.equal(badTokenResult.ok, false);
    assert.equal(badTokenResult.statusCode, 0);

    const badUrlResult = await client.testConnection({ baseUrl: 'http://evil.example.com' });
    assert.equal(badUrlResult.ok, false);
    assert.equal(badUrlResult.statusCode, 0);
  } finally {
    await server.close();
  }
});

test('long-poll claims job, executes onJob, retries transient ack failure, and deduplicates repeat jobId', async () => {
  let heartbeatCount = 0;
  let pollCount = 0;
  let ackAttempts = 0;
  const ackedPayloads = [];
  const sampleJob = {
    jobId: 'job-001',
    createdAt: '2026-12-13T00:25:01.000Z',
    sourceLabel: 'Beispiel.S01 (2 Dateien)',
    hosters: null,
    autoStart: true,
    skipDuplicates: true,
    files: [
      {
        cloudFileId: 'cf-1',
        filename: 'Episode.S01E01.mkv',
        size: 1438000000,
        fromFolder: 'Beispiel.S01',
        megaUrl: 'https://mega.nz/file/AbCdEf12#SecretFileKey0123456789ABCDEF'
      }
    ],
    warnings: []
  };

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-1', name: 'worker-1', accountUsername: 'UserA', lastSeenAt: '2026-12-13T00:25:00.000Z' },
        serverTime: '2026-12-13T00:25:00.000Z'
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollCount += 1;
      if (pollCount === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [sampleJob] }));
        return;
      }
      if (pollCount === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [sampleJob] }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 400);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/job-001/ack') {
      ackAttempts += 1;
      if (ackAttempts < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Temporarily unavailable' }));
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

  const handledJobs = [];
  const emittedStates = [];
  const client = new CloudDropBridgeClient({
    getSettings: () => ({
      enabled: true,
      baseUrl: server.baseUrl,
      token: VALID_TOKEN,
      clientName: 'worker-1'
    }),
    getRuntimeInfo: () => ({
      appVersion: '2.1.99',
      availableHosters: ['voe.sx'],
      defaultHosters: ['voe.sx']
    }),
    onJob: async job => {
      handledJobs.push(job);
      return {
        status: 'completed',
        resolvedCount: 1,
        queuedCount: 1,
        duplicateCount: 0,
        skippedCount: 0,
        started: true,
        error: null,
        details: [{ filename: 'Episode.S01E01.mkv', outcome: 'queued', hosters: ['voe.sx'] }]
      };
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 120,
    ackRetryDelaysMs: [10, 10],
    backoffDelaysMs: [20, 40],
    jitterRatio: 0
  });
  client.on('status', st => emittedStates.push(st.state));

  try {
    client.start();
    await waitForCondition(() => ackedPayloads.length === 1 && pollCount >= 3 && heartbeatCount >= 2);
    await client.stop();

    assert.equal(handledJobs.length, 1);
    assert.equal(ackAttempts, 3);
    assert.equal(ackedPayloads.length, 1);
    assert.deepEqual(ackedPayloads[0], {
      status: 'completed',
      resolvedCount: 1,
      queuedCount: 1,
      duplicateCount: 0,
      skippedCount: 0,
      started: true,
      error: null,
      details: [{ filename: 'Episode.S01E01.mkv', outcome: 'queued', hosters: ['voe.sx'] }]
    });
    assert.equal(emittedStates.includes('connecting'), true);
    assert.equal(emittedStates.includes('connected'), true);
    const finalStatus = client.getStatus();
    assert.equal(finalStatus.state, 'disabled');
    assert.equal(finalStatus.clientId, 'cli-1');
    assert.equal(finalStatus.accountUsername, 'UserA');
    assert.equal(finalStatus.lastJobSummary.jobId, 'job-001');
    assert.equal(finalStatus.lastJobSummary.queuedCount, 1);
    assert.ok(finalStatus.lastJobAt);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('HTTP 401 stops polling immediately without retry storm', async () => {
  let heartbeatRequests = 0;
  let pollRequests = 0;
  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatRequests += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Token widerrufen' }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollRequests += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Token widerrufen' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN }),
    backoffDelaysMs: [10, 10],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'unauthorized');
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(heartbeatRequests, 1);
    assert.equal(pollRequests, 0);
    assert.equal(client.getStatus().state, 'unauthorized');
    assert.match(client.getStatus().lastError, /widerrufen/);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('HTTP 401 during poll stops polling immediately without retry storm', async () => {
  let pollRequests = 0;
  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, client: { id: 'c1', name: 'n1', accountUsername: 'u1' } }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollRequests += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Revoked on poll' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN }),
    backoffDelaysMs: [10, 10],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'unauthorized');
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(pollRequests, 1);
    assert.equal(client.getStatus().state, 'unauthorized');
  } finally {
    await client.stop();
    await server.close();
  }
});

test('transient 503 errors back off and recover cleanly to connected', async () => {
  let heartbeatAttempts = 0;
  let pollAttempts = 0;
  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatAttempts += 1;
      if (heartbeatAttempts <= 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Service restarting' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-rec', name: 'rec', accountUsername: 'MEGA' },
        serverTime: '2026-12-13T00:30:00.000Z'
      }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollAttempts += 1;
      if (pollAttempts === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Poll blip' }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 300);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const states = [];
  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN }),
    backoffDelaysMs: [15, 25, 40],
    jitterRatio: 0,
    pollTimeoutSeconds: 1
  });
  client.on('status', st => states.push(st.state));

  try {
    client.start();
    await waitForCondition(() => pollAttempts >= 2 && client.getStatus().state === 'connected');
    assert.equal(states.includes('reconnecting'), true);
    assert.equal(states.includes('error'), false);
    assert.equal(client.getStatus().state, 'connected');
    assert.equal(client.getStatus().lastError, null);
    assert.ok(heartbeatAttempts >= 3);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('onJob exception posts failed ack with redacted token and MEGA key fragments', async () => {
  const ackPayloads = [];
  const logs = [];
  let delivered = false;
  const secretMegaUrl = 'https://mega.nz/file/ZyXwVu98#MegaSuperSecretKey1234567890';

  const server = await startMockServer(async (req, res, url, body) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, client: { id: 'cli-err', name: 'n', accountUsername: 'u' } }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      if (!delivered) {
        delivered = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [{
            jobId: 'job-fail-1',
            sourceLabel: 'Kaputt',
            files: [{ cloudFileId: '1', filename: 'bad.mkv', size: 100, megaUrl: secretMegaUrl }]
          }]
        }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 400);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/jobs/job-fail-1/ack') {
      ackPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN }),
    onJob: async () => {
      throw new Error(`Resolve error for ${secretMegaUrl} using Bearer ${VALID_TOKEN}`);
    },
    logger: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg)
    },
    pollTimeoutSeconds: 1,
    ackRetryDelaysMs: [10],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => ackPayloads.length === 1);
    const ack = ackPayloads[0];
    assert.equal(ack.status, 'failed');
    assert.equal(ack.queuedCount, 0);
    assert.equal(ack.skippedCount, 1);
    assert.equal(ack.started, false);
    assert.equal(ack.error.includes(VALID_TOKEN), false);
    assert.equal(ack.error.includes('MegaSuperSecretKey1234567890'), false);
    assert.equal(ack.error.includes('#<redacted>'), true);
    assert.equal(ack.error.includes('cdmhu_<redacted>'), true);

    const status = client.getStatus();
    assert.equal(status.lastJobSummary.status, 'failed');
    assert.equal(status.lastJobSummary.error.includes(VALID_TOKEN), false);
    assert.equal(status.lastJobSummary.error.includes('MegaSuperSecretKey1234567890'), false);

    const combinedLogs = logs.join('\n');
    assert.equal(combinedLogs.includes(VALID_TOKEN), false);
    assert.equal(combinedLogs.includes('MegaSuperSecretKey1234567890'), false);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('reconfigure aborts in-flight poll and switches cleanly to new settings', async () => {
  const seenTokens = [];
  let currentSettings = { enabled: true, baseUrl: '', token: VALID_TOKEN, clientName: 'node-a' };

  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      seenTokens.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, client: { id: 'c', name: currentSettings.clientName, accountUsername: 'u' } }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 1500);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    pollTimeoutSeconds: 2
  });

  try {
    client.start();
    await waitForCondition(() => seenTokens.includes(`Bearer ${VALID_TOKEN}`));

    currentSettings = { enabled: true, baseUrl: server.baseUrl, token: OTHER_TOKEN, clientName: 'node-b' };
    client.reconfigure();
    await waitForCondition(() => seenTokens.includes(`Bearer ${OTHER_TOKEN}`));

    currentSettings = { enabled: false, baseUrl: server.baseUrl, token: OTHER_TOKEN, clientName: 'node-b' };
    client.reconfigure();
    assert.equal(client.getStatus().state, 'disabled');
    assert.equal(client.getStatus().enabled, false);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('secret-store, config-store, and settings-backup roundtrip protects bridge token', async () => {
  const originalLoad = Module._load;
  const secretStorePath = require.resolve('../lib/secret-store');
  const configStorePath = require.resolve('../lib/config-store');

  const fakeSafeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`dpapi:${value}`, 'utf8'),
    decryptStringAsync: async buf => {
      const raw = Buffer.from(buf).toString('utf8');
      if (!raw.startsWith('dpapi:')) throw new Error('bad ciphertext');
      return { result: raw.slice('dpapi:'.length), shouldReEncrypt: false };
    }
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-bridge-test-'));

  try {
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
    Module._load = function mockedLoad(request, _parent, _isMain) {
      if (request === 'electron') {
        return { safeStorage: fakeSafeStorage };
      }
      return originalLoad.apply(this, arguments);
    };

    const secretStore = require('../lib/secret-store');
    const ConfigStore = require('../lib/config-store');

    const cfgObj = {
      hosters: {},
      globalSettings: {
        mega: {
          realDebridApiKey: 'rd-secret',
          cloudDropBridge: {
            enabled: true,
            baseUrl: 'https://clouddrop.cc',
            token: VALID_TOKEN,
            clientName: 'PC-1',
            autoStart: true,
            skipDuplicates: true,
            hosters: ['voe.sx']
          }
        }
      }
    };
    await secretStore.encryptCredentials(cfgObj);
    assert.equal(secretStore.isEncrypted(cfgObj.globalSettings.mega.cloudDropBridge.token), true);
    assert.equal(cfgObj.globalSettings.mega.cloudDropBridge.token.includes(VALID_TOKEN), false);
    assert.equal(secretStore.hasEncryptedCredentials(cfgObj), true);

    const decrypted = await secretStore.decryptCredentials(cfgObj);
    assert.equal(decrypted.config.globalSettings.mega.cloudDropBridge.token, VALID_TOKEN);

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
        baseUrl: 'https://clouddrop.cc/',
        token: VALID_TOKEN,
        clientName: 'VODSERVER-202',
        autoStart: true,
        skipDuplicates: false,
        hosters: ['voe.sx', 'byse.sx', 'clouddrop.cc']
      }
    });

    const rawOnDisk = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawOnDisk.includes(VALID_TOKEN), false);
    const parsedOnDisk = JSON.parse(rawOnDisk);
    assert.equal(secretStore.isEncrypted(parsedOnDisk.globalSettings.mega.cloudDropBridge.token), true);

    const reloadedStore = new ConfigStore(mockApp);
    await reloadedStore.init();
    const loaded = reloadedStore.load();
    assert.deepEqual(loaded.globalSettings.mega.cloudDropBridge, {
      enabled: true,
      baseUrl: 'https://clouddrop.cc',
      token: VALID_TOKEN,
      clientName: 'VODSERVER-202',
      autoStart: true,
      skipDuplicates: false,
      hosters: ['voe.sx', 'byse.sx'],
      hostersUpdatedAt: null
    });

    await reloadedStore.saveRendererGlobalSettings({
      ...loaded.globalSettings,
      mega: {
        ...loaded.globalSettings.mega,
        cloudDropBridge: {
          ...loaded.globalSettings.mega.cloudDropBridge,
          token: '',
          clientName: 'RENAMED-HOST'
        }
      }
    });
    const afterRendererSave = reloadedStore.load();
    assert.equal(afterRendererSave.globalSettings.mega.cloudDropBridge.token, VALID_TOKEN);
    assert.equal(afterRendererSave.globalSettings.mega.cloudDropBridge.clientName, 'RENAMED-HOST');

    const portable = createPortableSettingsSnapshot(afterRendererSave);
    assert.equal(portable.globalSettings.mega.cloudDropBridge.token, '');
    assert.equal(JSON.stringify(portable).includes(VALID_TOKEN), false);
    assert.equal(portable.globalSettings.mega.cloudDropBridge.clientName, 'RENAMED-HOST');

    const imported = prepareImportedSettings(portable, { pathExists: () => true });
    assert.equal(imported.globalSettings.mega.cloudDropBridge.token, '');

    await reloadedStore.saveRendererGlobalSettings({
      ...afterRendererSave.globalSettings,
      mega: {
        ...afterRendererSave.globalSettings.mega,
        cloudDropBridge: {
          ...afterRendererSave.globalSettings.mega.cloudDropBridge,
          token: '',
          clearToken: true
        }
      }
    });
    assert.equal(reloadedStore.load().globalSettings.mega.cloudDropBridge.token, '');

    await reloadedStore.saveMegaSettings({
      cloudDropBridge: { token: OTHER_TOKEN }
    });
    assert.equal(reloadedStore.load().globalSettings.mega.cloudDropBridge.token, OTHER_TOKEN);

    await reloadedStore.saveMegaSettings({
      clearCloudDropBridgeToken: true
    });
    assert.equal(reloadedStore.load().globalSettings.mega.cloudDropBridge.token, '');
  } finally {
    Module._load = originalLoad;
    delete require.cache[secretStorePath];
    delete require.cache[configStorePath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('processedJobIds stays bounded at 500 entries', () => {
  const client = new CloudDropBridgeClient();
  for (let i = 0; i < 550; i += 1) {
    client._rememberProcessedJob(`job-${i}`, { status: 'completed' }, true);
  }
  assert.equal(client._processedJobIds.size, 500);
  assert.equal(client._processedJobIds.has('job-0'), false);
  assert.equal(client._processedJobIds.has('job-49'), false);
  assert.equal(client._processedJobIds.has('job-50'), true);
  assert.equal(client._processedJobIds.has('job-549'), true);
});

test('reconfigure clears stale client identity on token rotation and preserves server-assigned client.name', async () => {
  let currentSettings = { enabled: true, baseUrl: '', token: VALID_TOKEN, clientName: 'Local-PC' };
  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      if (req.headers.authorization === `Bearer ${VALID_TOKEN}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          client: { id: 'client-a', name: 'CloudDrop-Server-A', accountUsername: 'AccountA', lastSeenAt: '2026-12-13T01:00:00.000Z' },
          serverTime: '2026-12-13T01:00:00.000Z'
        }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Token B ungültig' }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 1000);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    pollTimeoutSeconds: 1
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'connected');
    assert.equal(client.getStatus().clientId, 'client-a');
    assert.equal(client.getStatus().clientName, 'CloudDrop-Server-A');
    assert.equal(client.getStatus().accountUsername, 'AccountA');

    currentSettings = { enabled: true, baseUrl: server.baseUrl, token: OTHER_TOKEN, clientName: 'Local-PC' };
    client.reconfigure();
    await waitForCondition(() => client.getStatus().state === 'unauthorized');
    assert.equal(client.getStatus().clientId, null);
    assert.equal(client.getStatus().accountUsername, null);
    assert.equal(client.getStatus().lastSeenAt, null);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('unchanged reconfigure keeps active poll uninterrupted and hoster-only change sends lightweight heartbeat', async () => {
  const heartbeats = [];
  let pollStarts = 0;
  let pollAborts = 0;
  let releasePoll = null;
  let currentSettings = {
    enabled: true,
    baseUrl: '',
    token: VALID_TOKEN,
    clientName: 'node-stable',
    hosters: ['voe.sx']
  };
  let runtimeHosters = ['voe.sx', 'byse.sx'];

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeats.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-stable', name: body.clientName, accountUsername: 'MEGA' },
        serverTime: '2026-12-13T01:30:00.000Z'
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollStarts += 1;
      await new Promise(resolve => {
        const done = () => {
          releasePoll = null;
          resolve();
        };
        releasePoll = done;
        req.on('close', () => {
          if (!res.writableEnded) {
            pollAborts += 1;
          }
          done();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    getRuntimeInfo: () => ({
      appVersion: '2.1.99',
      availableHosters: runtimeHosters,
      defaultHosters: runtimeHosters
    }),
    pollTimeoutSeconds: 5,
    heartbeatIntervalMs: 30000
  });

  try {
    client.start();
    await waitForCondition(() => pollStarts === 1 && heartbeats.length === 1);

    client.reconfigure();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(pollStarts, 1);
    assert.equal(pollAborts, 0);
    assert.equal(heartbeats.length, 1);

    currentSettings = {
      ...currentSettings,
      hosters: ['voe.sx', 'vidmoly.me']
    };
    runtimeHosters = ['voe.sx', 'byse.sx', 'vidmoly.me'];
    client.reconfigure();

    await waitForCondition(() => heartbeats.length === 2);
    assert.equal(pollStarts, 1);
    assert.equal(pollAborts, 0);
    assert.deepEqual(heartbeats[1].availableHosters, ['voe.sx', 'byse.sx', 'vidmoly.me']);
    assert.deepEqual(heartbeats[1].defaultHosters, ['voe.sx', 'vidmoly.me']);
  } finally {
    if (releasePoll) releasePoll();
    await client.stop();
    await server.close();
  }
});

test('reconfigure mid-job delivers completed job ack and inFlightJobIds blocks duplicate execution', async () => {
  const acks = [];
  let pollCount = 0;
  let currentSettings = {
    enabled: true,
    baseUrl: '',
    token: VALID_TOKEN,
    clientName: 'node-a'
  };
  const midJob = {
    jobId: 'job-mid-1',
    sourceLabel: 'Staffel 1 (2 Dateien)',
    files: [
      { cloudFileId: 'f1', filename: 'E01.mkv', size: 100, megaUrl: 'https://mega.nz/file/AAAA1111#SecretKey111111' },
      { cloudFileId: 'f2', filename: 'E02.mkv', size: 200, megaUrl: 'https://mega.nz/file/BBBB2222#SecretKey222222' }
    ]
  };

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-mid', name: body.clientName, accountUsername: 'MEGA' },
        serverTime: '2026-12-13T01:35:00.000Z'
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollCount += 1;
      if (pollCount <= 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [midJob] }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 400);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/job-mid-1/ack') {
      acks.push({ auth: req.headers.authorization, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  let onJobCalls = 0;
  let finishJob = null;
  let jobStarted = false;

  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    onJob: async () => {
      onJobCalls += 1;
      jobStarted = true;
      await new Promise(resolve => {
        finishJob = resolve;
      });
      return {
        status: 'completed',
        resolvedCount: 2,
        queuedCount: 2,
        duplicateCount: 0,
        skippedCount: 0,
        started: true,
        error: null,
        details: []
      };
    },
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000,
    ackRetryDelaysMs: [10, 10]
  });

  try {
    client.start();
    await waitForCondition(() => jobStarted);
    assert.equal(client._inFlightJobIds.has('job-mid-1'), true);

    currentSettings = {
      enabled: true,
      baseUrl: server.baseUrl,
      token: VALID_TOKEN,
      clientName: 'node-b'
    };
    client.reconfigure();

    await waitForCondition(() => pollCount >= 3);
    assert.equal(onJobCalls, 1);

    finishJob();
    await waitForCondition(() => acks.length === 1);

    assert.equal(onJobCalls, 1);
    assert.equal(client._inFlightJobIds.has('job-mid-1'), false);
    assert.equal(acks[0].auth, `Bearer ${VALID_TOKEN}`);
    assert.equal(acks[0].body.status, 'completed');
    assert.equal(acks[0].body.queuedCount, 2);
    const status = client.getStatus();
    assert.equal(status.lastJobSummary.jobId, 'job-mid-1');
    assert.equal(status.lastJobSummary.queuedCount, 2);
    assert.ok(status.lastJobAt);
  } finally {
    if (finishJob) finishJob();
    await client.stop();
    await server.close();
  }
});

test('periodic heartbeat fires while slow onJob is running and stops on stop', async () => {
  let heartbeatCount = 0;
  let delivered = false;
  let acked = false;

  const server = await startMockServer(async (req, res, url) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeatCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-hb', name: 'hb-worker', accountUsername: 'MEGA' },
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
          jobs: [{ jobId: 'job-slow-hb', sourceLabel: 'Batch 50', files: [] }]
        }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 400);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/job-slow-hb/ack') {
      acked = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let heartbeatsBeforeJob = 0;
  let heartbeatsAtJobEnd = 0;

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN, clientName: 'hb-worker' }),
    onJob: async () => {
      heartbeatsBeforeJob = heartbeatCount;
      await waitForCondition(() => heartbeatCount >= heartbeatsBeforeJob + 2, 3000, 10);
      heartbeatsAtJobEnd = heartbeatCount;
      return { status: 'completed', resolvedCount: 0, queuedCount: 0, duplicateCount: 0, skippedCount: 0, started: false };
    },
    heartbeatIntervalMs: 50,
    pollTimeoutSeconds: 1,
    ackRetryDelaysMs: [10]
  });

  try {
    client.start();
    await waitForCondition(() => acked);
    assert.ok(heartbeatsAtJobEnd - heartbeatsBeforeJob >= 2);

    await client.stop();
    const afterStop = heartbeatCount;
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(heartbeatCount, afterStop);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('extended ack retry window defaults to 5 attempts and succeeds on attempt 4', async () => {
  const defaultClient = new CloudDropBridgeClient();
  assert.deepEqual(defaultClient._ackRetryDelaysMs, [500, 1500, 3000, 5000]);
  assert.equal(defaultClient._heartbeatIntervalMs, 35000);

  let delivered = false;
  let ackAttempts = 0;
  const ackedPayloads = [];
  const logs = [];

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-retry', name: 'retry-worker', accountUsername: 'MEGA' },
        serverTime: '2026-12-13T01:40:00.000Z'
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
            jobId: 'job-ack-4',
            sourceLabel: `Batch Bearer ${VALID_TOKEN}`,
            files: [{ cloudFileId: '1', filename: 'clip.mkv', size: 50, megaUrl: 'https://mega.nz/file/AbCd1234#SecretKey999999' }]
          }]
        }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 400);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [] }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/jobs/job-ack-4/ack') {
      ackAttempts += 1;
      if (ackAttempts < 4) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `CloudDrop restart with ${VALID_TOKEN}` }));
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

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN, clientName: 'retry-worker' }),
    onJob: async () => ({
      status: 'completed',
      resolvedCount: 1,
      queuedCount: 1,
      duplicateCount: 0,
      skippedCount: 0,
      started: true,
      error: null,
      details: []
    }),
    logger: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
      error: msg => logs.push(msg)
    },
    ackRetryDelaysMs: [10, 10, 10, 10],
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000
  });

  try {
    client.start();
    await waitForCondition(() => ackedPayloads.length === 1 && logs.some(line => line.includes('Ack für Job job-ack-4 bestätigt')));
    await client.stop();

    assert.equal(ackedPayloads.length, 1);
    assert.equal(ackAttempts, 4);
    assert.equal(ackedPayloads[0].status, 'completed');
    assert.equal(ackedPayloads[0].queuedCount, 1);

    const combined = logs.join('\n');
    assert.equal(combined.includes(VALID_TOKEN), false);
    assert.equal(combined.includes('SecretKey999999'), false);
    assert.match(combined, /Verbunden mit CloudDrop/);
    assert.match(combined, /Job job-ack-4 angenommen/);
    assert.match(combined, /Ack-Versuch 3\/5 für Job job-ack-4 fehlgeschlagen/);
    assert.match(combined, /Ack für Job job-ack-4 bestätigt/);
    assert.match(combined, /Verbindung zu CloudDrop getrennt/);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('transient 502 and ECONNRESET stay in reconnecting during grace window and escalate to error past threshold then recover', async () => {
  let pollCalls = 0;
  let heartbeatCalls = 0;
  const statusHistory = [];

  const mockFetch = async (url) => {
    if (String(url).includes('/heartbeat')) {
      heartbeatCalls += 1;
      if (heartbeatCalls === 1) {
        return new Response(JSON.stringify({
          ok: true,
          client: { id: 'cli-grace', name: 'grace-node', accountUsername: 'MEGA' },
          serverTime: '2026-12-13T17:00:00.000Z'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (heartbeatCalls === 2) {
        return new Response(JSON.stringify({ error: 'Bad Gateway' }), {
          status: 502,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (heartbeatCalls === 3) {
        const cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
        throw Object.assign(new TypeError('fetch failed'), { cause });
      }
      return new Response(JSON.stringify({
        ok: true,
        client: { id: 'cli-grace', name: 'grace-node', accountUsername: 'MEGA' },
        serverTime: '2026-12-13T17:00:10.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      pollCalls += 1;
      if (pollCalls === 1) {
        return new Response(JSON.stringify({ error: 'Bad Gateway' }), {
          status: 502,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (pollCalls === 2) {
        return new Response(JSON.stringify({ error: 'Service Unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' }
        });
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(JSON.stringify({
        ok: true,
        jobs: [],
        serverTime: '2026-12-13T17:00:11.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'grace-node' }),
    fetchImpl: mockFetch,
    backoffDelaysMs: [15, 20, 25],
    errorThreshold: 3,
    jitterRatio: 0,
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000
  });
  client.on('status', st => statusHistory.push({ state: st.state, lastError: st.lastError }));

  try {
    client.start();
    await waitForCondition(() => pollCalls >= 3 && client.getStatus().state === 'connected');
    const reconnectingEvents = statusHistory.filter(item => item.state === 'reconnecting');
    const errorEvents = statusHistory.filter(item => item.state === 'error');
    assert.ok(reconnectingEvents.length >= 1);
    assert.equal(reconnectingEvents.every(item => item.lastError === null), true);
    assert.ok(errorEvents.length >= 1);
    assert.equal(errorEvents.some(item => item.lastError === 'fetch failed'), false);
    assert.equal(
      errorEvents.some(item => String(item.lastError || '').includes('Bad Gateway') || String(item.lastError || '').includes('ECONNRESET')),
      true
    );
    assert.equal(client.getStatus().state, 'connected');
    assert.equal(client.getStatus().lastError, null);
  } finally {
    await client.stop();
  }
});

test('HTTP 403 immediately stops bridge as unauthorized without retrying', async () => {
  let requests = 0;
  const mockFetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ error: 'Token gesperrt' }), {
      status: 403,
      headers: { 'content-type': 'application/json' }
    });
  };
  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN }),
    fetchImpl: mockFetch,
    backoffDelaysMs: [10, 10],
    jitterRatio: 0
  });
  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'unauthorized');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(requests, 1);
    assert.equal(client.getStatus().state, 'unauthorized');
  } finally {
    await client.stop();
  }
});

test('server graceful draining response pauses briefly and keeps connected state with zero errors', async () => {
  let pollCount = 0;
  const pollTimestamps = [];
  const states = [];

  const server = await startMockServer(async (req, res, url) => {
    if (url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        client: { id: 'cli-drain', name: 'drain-node', accountUsername: 'MEGA' },
        serverTime: new Date().toISOString()
      }));
      return;
    }
    if (url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollCount += 1;
      pollTimestamps.push(Date.now());
      if (pollCount === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [],
          draining: true,
          retryAfterMs: 60,
          serverTime: new Date().toISOString()
        }));
        return;
      }
      await new Promise(resolve => {
        const t = setTimeout(resolve, 250);
        req.on('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [], serverTime: new Date().toISOString() }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: server.baseUrl, token: VALID_TOKEN, clientName: 'drain-node' }),
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000,
    backoffDelaysMs: [500, 1000],
    jitterRatio: 0
  });
  client.on('status', st => states.push(st.state));

  try {
    client.start();
    await waitForCondition(() => pollCount >= 2);
    assert.ok(pollTimestamps[1] - pollTimestamps[0] >= 45);
    assert.equal(states.includes('error'), false);
    assert.equal(states.includes('reconnecting'), false);
    assert.equal(client.getStatus().state, 'connected');
    assert.equal(client.getStatus().lastError, null);
  } finally {
    await client.stop();
    await server.close();
  }
});

test('stale keep-alive socket error on GET /poll performs 1 transparent retry without leaving connected', async () => {
  let pollAttempts = 0;
  const states = [];

  const mockFetch = async (url) => {
    if (String(url).includes('/heartbeat')) {
      return new Response(JSON.stringify({
        ok: true,
        client: { id: 'cli-ka', name: 'ka-node', accountUsername: 'MEGA' },
        serverTime: new Date().toISOString()
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      pollAttempts += 1;
      if (pollAttempts === 1) {
        const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
        throw Object.assign(new TypeError('fetch failed'), { cause });
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(JSON.stringify({
        ok: true,
        jobs: [],
        serverTime: new Date().toISOString()
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'ka-node' }),
    fetchImpl: mockFetch,
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000,
    backoffDelaysMs: [200, 400],
    jitterRatio: 0
  });
  client.on('status', st => states.push(st.state));

  try {
    client.start();
    await waitForCondition(() => pollAttempts >= 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(states.includes('error'), false);
    assert.equal(states.includes('reconnecting'), false);
    assert.equal(client.getStatus().state, 'connected');
    assert.equal(client.getStatus().lastError, null);
  } finally {
    await client.stop();
  }
});

test('testConnection wakes long backoff immediately and nudgeReconnect recovers cleanly after power resume', async () => {
  let failHeartbeats = true;
  let heartbeatCalls = 0;
  let pollCalls = 0;
  let pollAbortedCount = 0;
  const states = [];

  const mockFetch = async (url, init) => {
    if (String(url).includes('/heartbeat')) {
      heartbeatCalls += 1;
      if (failHeartbeats) {
        return new Response(JSON.stringify({ error: 'Upstream down' }), {
          status: 502,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        client: { id: 'cli-wake', name: 'wake-node', accountUsername: 'MEGA' },
        serverTime: new Date().toISOString()
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      pollCalls += 1;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        const onAbort = () => {
          clearTimeout(timer);
          pollAbortedCount += 1;
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'wake-node' }),
    fetchImpl: mockFetch,
    errorThreshold: 1,
    backoffDelaysMs: [30000],
    jitterRatio: 0,
    pollTimeoutSeconds: 5,
    heartbeatIntervalMs: 30000
  });
  client.on('status', st => states.push(st.state));

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'error' && heartbeatCalls === 1);

    failHeartbeats = false;
    const t0 = Date.now();
    const res = await client.testConnection();
    assert.equal(res.ok, true);
    assert.equal(client.getStatus().state, 'connected');
    await waitForCondition(() => pollCalls >= 1, 1500);
    assert.ok(Date.now() - t0 < 2000);

    const statesBeforeResume = states.length;
    client.nudgeReconnect({ abortInFlightPoll: true, reason: 'power-resume' });
    await waitForCondition(() => pollAbortedCount >= 1 && pollCalls >= 2 && client.getStatus().state === 'connected', 2000);
    const statesAfterResume = states.slice(statesBeforeResume);
    assert.equal(statesAfterResume.includes('reconnecting'), true);
    assert.equal(statesAfterResume.includes('error'), false);
    assert.equal(client.getStatus().state, 'connected');
  } finally {
    await client.stop();
  }
});

test('hoster resolution defaults to all active hosters, filters disabled accounts, debounces local toggles, and syncs incoming poll hostersSync without echo loop', async () => {
  const allFour = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
  assert.deepEqual(resolveBridgeSelectedHosters([], allFour), allFour);
  assert.deepEqual(resolveBridgeSelectedHosters(['voe.sx', 'vidmoly.me', 'clouddrop.cc'], ['voe.sx', 'byse.sx']), ['voe.sx']);
  assert.deepEqual(resolveBridgeSelectedHosters(['vidmoly.me'], ['voe.sx', 'byse.sx']), ['voe.sx', 'byse.sx']);
  assert.deepEqual(resolveBridgeSelectedHosters(['voe.sx'], []), []);
  assert.deepEqual(buildBridgeHosterLabels(allFour), CLOUDDROP_BRIDGE_HOSTER_LABELS);

  const heartbeats = [];
  const pollQueries = [];
  const pollTimes = [];
  const prefUpdates = [];
  let currentSettings = {
    enabled: true,
    baseUrl: '',
    token: VALID_TOKEN,
    clientName: 'sync-node',
    hosters: [],
    hostersUpdatedAt: null
  };
  let releaseSecondPoll = null;
  let pollCounter = 0;

  const server = await startMockServer(async (req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/api/cloud/mhu-bridge/heartbeat') {
      heartbeats.push(body);
      const rev = body.forceLocalHosters ? 6 : 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        hostersRev: rev,
        client: {
          id: 'cli-sync',
          name: body.clientName,
          accountUsername: 'MEGA',
          hostersRev: rev
        },
        serverTime: '2026-12-13T17:30:00.000Z'
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cloud/mhu-bridge/poll') {
      pollCounter += 1;
      pollQueries.push(url.searchParams.get('ackedHostersRev'));
      pollTimes.push(Date.now());
      if (pollCounter === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [],
          hostersSync: {
            rev: 5,
            defaultHosters: ['voe.sx', 'byse.sx'],
            selectedHosters: ['voe.sx', 'byse.sx'],
            availableHosters: allFour,
            updatedAt: '2026-12-13T17:30:05.000Z'
          },
          serverTime: '2026-12-13T17:30:05.000Z'
        }));
        return;
      }
      if (pollCounter === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          jobs: [],
          hostersSync: {
            rev: 5,
            defaultHosters: ['voe.sx', 'byse.sx'],
            selectedHosters: ['voe.sx', 'byse.sx'],
            updatedAt: '2026-12-13T17:30:05.000Z'
          },
          serverTime: '2026-12-13T17:30:06.000Z'
        }));
        return;
      }
      await new Promise(resolve => {
        releaseSecondPoll = resolve;
        const timer = setTimeout(resolve, 1500);
        req.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, jobs: [], serverTime: '2026-12-13T17:30:07.000Z' }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  currentSettings.baseUrl = server.baseUrl;
  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    getRuntimeInfo: () => ({
      appVersion: '2.1.109',
      availableHosters: allFour,
      defaultHosters: allFour
    }),
    onPreferencesUpdate: async (prefs) => {
      prefUpdates.push(prefs);
      currentSettings = {
        ...currentSettings,
        hosters: prefs.selectedHosters,
        hostersUpdatedAt: prefs.updatedAt
      };
      return {
        applied: true,
        selectedHosters: prefs.selectedHosters,
        activeHosters: allFour,
        hostersUpdatedAt: prefs.updatedAt,
        needsReconcileHeartbeat: false
      };
    },
    pollTimeoutSeconds: 5,
    heartbeatIntervalMs: 30000,
    hostersHeartbeatDebounceMs: 40,
    backoffDelaysMs: [500, 1000],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => pollQueries.length >= 2 && prefUpdates.length === 1);

    assert.deepEqual(heartbeats[0].availableHosters, allFour);
    assert.deepEqual(heartbeats[0].defaultHosters, allFour);
    assert.deepEqual(heartbeats[0].selectedHosters, allFour);
    assert.deepEqual(heartbeats[0].hosterLabels, CLOUDDROP_BRIDGE_HOSTER_LABELS);

    assert.equal(pollQueries[0], '1');
    assert.equal(pollQueries[1], '5');
    assert.ok(pollTimes[1] - pollTimes[0] < 300);

    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(prefUpdates.length, 1);
    assert.equal(heartbeats.length, 1);
    assert.equal(client.getStatus().hostersRev, 5);

    currentSettings = {
      ...currentSettings,
      hosters: ['voe.sx'],
      hostersUpdatedAt: '2026-12-13T17:31:00.000Z'
    };
    client.notifyHostersChanged();
    currentSettings = {
      ...currentSettings,
      hosters: ['voe.sx', 'doodstream.com'],
      hostersUpdatedAt: '2026-12-13T17:31:01.000Z'
    };
    client.notifyHostersChanged();

    await waitForCondition(() => heartbeats.length === 2);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(heartbeats.length, 2);
    assert.equal(heartbeats[1].forceLocalHosters, true);
    assert.deepEqual(heartbeats[1].defaultHosters, ['voe.sx', 'doodstream.com']);
    assert.deepEqual(heartbeats[1].selectedHosters, ['voe.sx', 'doodstream.com']);
    assert.equal(heartbeats[1].ackedHostersRev, 5);
    assert.equal(client.getStatus().hostersRev, 6);
  } finally {
    if (releaseSecondPoll) releaseSecondPoll();
    await client.stop();
    await server.close();
  }
});

test('startup heartbeat applies offline CloudDrop hostersSync update', async () => {
  const prefUpdates = [];
  const allFour = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
  const pollRevs = [];
  let currentSettings = {
    enabled: true,
    baseUrl: 'https://clouddrop.cc',
    token: VALID_TOKEN,
    clientName: 'offline-sync-node',
    hosters: allFour,
    hostersUpdatedAt: null
  };

  const mockFetch = async (url) => {
    if (String(url).includes('/heartbeat')) {
      return new Response(JSON.stringify({
        ok: true,
        hostersRev: 9,
        hostersSync: {
          rev: 9,
          hosters: ['byse.sx', 'doodstream.com'],
          availableHosters: allFour,
          updatedAt: '2026-12-13T17:40:00.000Z'
        },
        client: { id: 'cli-off', name: 'offline-sync-node', accountUsername: 'MEGA', hostersRev: 9 },
        serverTime: '2026-12-13T17:40:01.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      const parsed = new URL(url);
      pollRevs.push(parsed.searchParams.get('ackedHostersRev'));
      await new Promise(resolve => setTimeout(resolve, 200));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    getRuntimeInfo: () => ({
      appVersion: '2.1.109',
      availableHosters: allFour,
      defaultHosters: allFour
    }),
    onPreferencesUpdate: async (prefs) => {
      prefUpdates.push(prefs);
      currentSettings = { ...currentSettings, hosters: prefs.selectedHosters, hostersUpdatedAt: prefs.updatedAt };
      return {
        applied: true,
        selectedHosters: prefs.selectedHosters,
        activeHosters: allFour,
        hostersUpdatedAt: prefs.updatedAt
      };
    },
    fetchImpl: mockFetch,
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000
  });

  try {
    client.start();
    await waitForCondition(() => pollRevs.length >= 1 && prefUpdates.length === 1);
    assert.deepEqual(prefUpdates[0].selectedHosters, ['byse.sx', 'doodstream.com']);
    assert.equal(prefUpdates[0].rev, 9);
    assert.equal(pollRevs[0], '9');
    assert.equal(client.getStatus().hostersRev, 9);
  } finally {
    await client.stop();
  }
});

test('unchanged reconfigure wakes backoff, fatal loop error self-restarts, and default undici Agent is created and closed', async () => {
  let failOnce = true;
  let hbCount = 0;
  let pollCount = 0;

  const mockFetch = async (url) => {
    if (String(url).includes('/heartbeat')) {
      hbCount += 1;
      if (failOnce) {
        return new Response(JSON.stringify({ error: 'Down' }), {
          status: 502,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        client: { id: 'cli-selfheal', name: 'heal-node', accountUsername: 'MEGA' },
        serverTime: new Date().toISOString()
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      pollCount += 1;
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'heal-node' }),
    fetchImpl: mockFetch,
    errorThreshold: 1,
    backoffDelaysMs: [30000],
    jitterRatio: 0,
    pollTimeoutSeconds: 1
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'error' && hbCount === 1);

    failOnce = false;
    const t0 = Date.now();
    client.reconfigure();
    await waitForCondition(() => client.getStatus().state === 'connected' && pollCount >= 1, 1500);
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await client.stop();
  }

  let crashFirstPoll = true;
  let recoveredPolls = 0;
  const fatalClient = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'fatal-node' }),
    fetchImpl: async (url) => {
      if (String(url).includes('/heartbeat')) {
        return new Response(JSON.stringify({
          ok: true,
          client: { id: 'cli-fatal', name: 'fatal-node', accountUsername: 'MEGA' },
          serverTime: new Date().toISOString()
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      recoveredPolls += 1;
      await new Promise(resolve => setTimeout(resolve, 120));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    },
    backoffDelaysMs: [100],
    jitterRatio: 0,
    pollTimeoutSeconds: 1
  });
  const originalProcessSync = fatalClient._processIncomingHosterSync.bind(fatalClient);
  fatalClient._processIncomingHosterSync = async (data, source) => {
    if (source === 'poll' && crashFirstPoll) {
      crashFirstPoll = false;
      throw new Error('Unexpected loop crash');
    }
    return originalProcessSync(data, source);
  };

  try {
    fatalClient.start();
    await waitForCondition(() => recoveredPolls >= 2 && fatalClient.getStatus().state === 'connected', 2500);
    assert.equal(fatalClient.getStatus().state, 'connected');
    assert.equal(fatalClient.getStatus().lastError, null);
  } finally {
    await fatalClient.stop();
  }

  const defaultClient = new CloudDropBridgeClient();
  const agent = defaultClient._getDispatcher();
  assert.ok(agent);
  await defaultClient.stop();
  assert.equal(defaultClient._dispatcher, null);
});

test('normalizeCloudDropBridgeSettings clears token on cross-origin baseUrl change unless explicit new token is supplied', () => {
  const existing = normalizeCloudDropBridgeSettings({
    enabled: true,
    baseUrl: 'https://clouddrop.cc',
    token: VALID_TOKEN
  });
  const changedOriginBlankToken = normalizeCloudDropBridgeSettings({
    baseUrl: 'https://staging.example.com',
    token: ''
  }, existing);
  assert.equal(changedOriginBlankToken.baseUrl, 'https://staging.example.com');
  assert.equal(changedOriginBlankToken.token, '');

  const changedOriginOmittedToken = normalizeCloudDropBridgeSettings({
    baseUrl: 'http://127.0.0.1:4567'
  }, existing);
  assert.equal(changedOriginOmittedToken.baseUrl, 'http://127.0.0.1:4567');
  assert.equal(changedOriginOmittedToken.token, '');

  const changedOriginExplicitToken = normalizeCloudDropBridgeSettings({
    baseUrl: 'http://127.0.0.1:4567',
    token: OTHER_TOKEN
  }, existing);
  assert.equal(changedOriginExplicitToken.token, OTHER_TOKEN);

  const sameOriginPathChange = normalizeCloudDropBridgeSettings({
    baseUrl: 'https://clouddrop.cc/v2',
    token: ''
  }, existing);
  assert.equal(sameOriginPathChange.token, VALID_TOKEN);
});

test('testConnection guards post-await stop race, resets ackedHostersRev for foreign target, and restarts unauthorized bridge', async () => {
  const sentHeartbeats = [];
  let releaseTestHb = null;
  let blockTestHb = false;
  let allowToken = false;

  const mockFetch = async (url, init) => {
    if (String(url).includes('/heartbeat')) {
      const body = JSON.parse(init.body);
      sentHeartbeats.push({ auth: init.headers.Authorization, body });
      if (blockTestHb) {
        await new Promise(resolve => { releaseTestHb = resolve; });
      }
      if (!allowToken && init.headers.Authorization === `Bearer ${VALID_TOKEN}`) {
        return new Response(JSON.stringify({ error: 'Token gesperrt' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        hostersRev: 7,
        client: { id: 'cli-tc', name: 'tc-node', accountUsername: 'MEGA' },
        serverTime: '2026-12-13T18:00:00.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => ({ enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'tc-node' }),
    fetchImpl: mockFetch,
    backoffDelaysMs: [20],
    jitterRatio: 0,
    pollTimeoutSeconds: 1
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'unauthorized');

    allowToken = true;
    const recovered = await client.testConnection();
    assert.equal(recovered.ok, true);
    await waitForCondition(() => client.getStatus().state === 'connected');
    assert.equal(client.getStatus().hostersRev, 7);

    const foreignRes = await client.testConnection({ token: OTHER_TOKEN });
    assert.equal(foreignRes.ok, true);
    const foreignHb = sentHeartbeats.find(entry => entry.auth === `Bearer ${OTHER_TOKEN}`);
    assert.ok(foreignHb);
    assert.equal(foreignHb.body.ackedHostersRev, 0);
    assert.equal(foreignHb.body.hostersRev, 0);

    blockTestHb = true;
    const pendingTest = client.testConnection();
    await waitForCondition(() => typeof releaseTestHb === 'function');
    await client.stop();
    assert.equal(client.getStatus().state, 'disabled');
    releaseTestHb();
    const resAfterStop = await pendingTest;
    assert.equal(resAfterStop.ok, true);
    assert.equal(client.getStatus().state, 'disabled');
  } finally {
    if (releaseTestHb) releaseTestHb();
    await client.stop();
  }
});

test('reconfigure on token change aborts old ack, clears lastJobSummary/lastJobAt, and ack HTTP 403 marks unauthorized', async () => {
  let ackCount = 0;
  let releaseJob = null;
  let jobStarted = false;
  let deliveredJob = false;
  let return403OnAck = false;
  let currentSettings = { enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'acc-a' };

  const mockFetch = async (url, init) => {
    if (String(url).includes('/heartbeat')) {
      return new Response(JSON.stringify({
        ok: true,
        client: { id: init.headers.Authorization === `Bearer ${VALID_TOKEN}` ? 'cli-a' : 'cli-b', name: currentSettings.clientName, accountUsername: 'MEGA' },
        serverTime: '2026-12-13T18:10:00.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      if (!deliveredJob) {
        deliveredJob = true;
        return new Response(JSON.stringify({
          ok: true,
          jobs: [{ jobId: 'job-tok-switch', sourceLabel: 'SwitchTest', files: [] }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (String(url).includes('/ack')) {
      ackCount += 1;
      if (return403OnAck) {
        return new Response(JSON.stringify({ error: 'Forbidden on ack' }), {
          status: 403,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    fetchImpl: mockFetch,
    onJob: async () => {
      jobStarted = true;
      await new Promise(resolve => { releaseJob = resolve; });
      return { status: 'completed', resolvedCount: 1, queuedCount: 1, duplicateCount: 0, skippedCount: 0, started: true };
    },
    pollTimeoutSeconds: 1,
    ackRetryDelaysMs: [10],
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => jobStarted);
    currentSettings = { enabled: true, baseUrl: 'https://clouddrop.cc', token: OTHER_TOKEN, clientName: 'acc-b' };
    client.reconfigure();
    await waitForCondition(() => client.getStatus().state === 'connected' && client.getStatus().clientId === 'cli-b');
    releaseJob();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(ackCount, 0);
    assert.equal(client.getStatus().lastJobSummary, null);
    assert.equal(client.getStatus().lastJobAt, null);
  } finally {
    if (releaseJob) releaseJob();
    await client.stop();
  }

  deliveredJob = false;
  return403OnAck = true;
  currentSettings = { enabled: true, baseUrl: 'https://clouddrop.cc', token: VALID_TOKEN, clientName: 'acc-403' };
  const client403 = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    fetchImpl: mockFetch,
    onJob: async () => ({ status: 'completed', resolvedCount: 0, queuedCount: 0, duplicateCount: 0, skippedCount: 0, started: false }),
    pollTimeoutSeconds: 1,
    ackRetryDelaysMs: [10],
    jitterRatio: 0
  });
  try {
    client403.start();
    await waitForCondition(() => client403.getStatus().state === 'unauthorized');
    assert.equal(client403.getStatus().state, 'unauthorized');
  } finally {
    await client403.stop();
  }
});

test('simultaneous hosters_rev toggle race reconciles instead of advancing ackedHostersRev into split-brain', async () => {
  const allHosters = ['voe.sx', 'byse.sx'];
  let currentSettings = {
    enabled: true,
    baseUrl: 'https://clouddrop.cc',
    token: VALID_TOKEN,
    clientName: 'race-node',
    hosters: ['voe.sx', 'byse.sx'],
    hostersUpdatedAt: null
  };
  let serverHosters = ['voe.sx', 'byse.sx'];
  let serverRev = 1;
  let forceHbCount = 0;
  let releaseFirstForceHb = null;
  let deliveredRemoteRev2 = false;

  const mockFetch = async (url, init) => {
    if (String(url).includes('/heartbeat')) {
      const body = JSON.parse(init.body);
      if (body.forceLocalHosters === true) {
        forceHbCount += 1;
        if (forceHbCount === 1) {
          await new Promise(resolve => { releaseFirstForceHb = resolve; });
        }
        serverHosters = [...body.selectedHosters];
        serverRev += 1;
        return new Response(JSON.stringify({
          ok: true,
          hostersRev: serverRev,
          client: { id: 'cli-race', name: 'race-node', accountUsername: 'MEGA', hostersRev: serverRev },
          serverTime: '2026-12-13T18:20:00.000Z'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true,
        hostersRev: serverRev,
        client: { id: 'cli-race', name: 'race-node', accountUsername: 'MEGA', hostersRev: serverRev },
        serverTime: '2026-12-13T18:20:00.000Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/poll')) {
      if (forceHbCount === 1 && !deliveredRemoteRev2) {
        deliveredRemoteRev2 = true;
        serverHosters = ['byse.sx'];
        serverRev = 2;
        return new Response(JSON.stringify({
          ok: true,
          jobs: [],
          hostersSync: {
            rev: 2,
            selectedHosters: ['byse.sx'],
            availableHosters: allHosters,
            updatedAt: '2026-12-13T18:20:01.000Z'
          },
          serverTime: '2026-12-13T18:20:01.000Z'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      await new Promise(resolve => setTimeout(resolve, 60));
      return new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new CloudDropBridgeClient({
    getSettings: () => currentSettings,
    getRuntimeInfo: () => ({
      appVersion: '2.1.109',
      availableHosters: allHosters,
      defaultHosters: allHosters
    }),
    onPreferencesUpdate: async prefs => {
      currentSettings = {
        ...currentSettings,
        hosters: [...prefs.selectedHosters],
        hostersUpdatedAt: prefs.updatedAt
      };
      return {
        applied: true,
        selectedHosters: [...prefs.selectedHosters],
        activeHosters: allHosters,
        hostersUpdatedAt: prefs.updatedAt
      };
    },
    fetchImpl: mockFetch,
    hostersHeartbeatDebounceMs: 10,
    pollTimeoutSeconds: 1,
    heartbeatIntervalMs: 30000,
    jitterRatio: 0
  });

  try {
    client.start();
    await waitForCondition(() => client.getStatus().state === 'connected');

    currentSettings = { ...currentSettings, hosters: ['voe.sx'] };
    client.notifyHostersChanged({ delayMs: 0, forceLocalHosters: true });
    await waitForCondition(() => typeof releaseFirstForceHb === 'function');
    await waitForCondition(() => deliveredRemoteRev2 && currentSettings.hosters.join(',') === 'byse.sx');

    releaseFirstForceHb();
    await waitForCondition(() => forceHbCount >= 2 && serverHosters.join(',') === 'byse.sx', 3000);
    assert.deepEqual(currentSettings.hosters, ['byse.sx']);
    assert.deepEqual(serverHosters, ['byse.sx']);
    assert.equal(client.getStatus().hostersRev, serverRev);
  } finally {
    if (releaseFirstForceHb) releaseFirstForceHb();
    await client.stop();
  }
});
