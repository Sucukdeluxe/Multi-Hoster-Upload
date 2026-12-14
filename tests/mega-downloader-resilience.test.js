'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { request: undiciRequest } = require('undici');

const { MegaSmartProxyManager } = require('../lib/mega-smart-proxy');
const {
  isHttpParserError,
  isContentLengthMismatchError,
  isLenientHttpHost,
  clearLenientHttpHosts,
} = require('../lib/http-error-utils');

const {
  DEFAULT_PROXY_CHUNK_SIZE_BYTES,
  DEFAULT_PROXY_MAX_PARALLEL_SLOTS,
  WRITE_COALESCE_BYTES,
  PROGRESS_MIN_INTERVAL_MS,
  GLOBAL_DIRECT_SOCKET_CAP,
  GLOBAL_DISK_WRITE_LIMIT,
  normalizeDownloadMode,
  resolveCdnUrlForProxy,
  createByteRangeDispenser,
  createCommittedRangeGuard,
  computeDirectRetryDelayMs,
  createDirectSocketGovernor,
  getGlobalDirectSocketGovernor,
  unwrapErrorInfo,
  ivForOffset,
  fetchDirectChunkBuffered,
  drainReadableToBuffers,
  openPartFile,
  teardownCryptoWorkerPool,
  teardownSparseWorker,
  decryptMegaChunk,
  decryptMegaChunkAsync,
  downloadMegaFileToPath,
} = require('../lib/mega-downloader');

function createEncryptedFixture(totalBytes, seed = 1) {
  const fileKey16 = Buffer.alloc(16);
  const nonce8 = Buffer.alloc(8);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = (seed * 31 + i * 7 + 5) & 0xff;
  }
  for (let i = 0; i < 8; i += 1) {
    nonce8[i] = (seed * 19 + i * 11 + 3) & 0xff;
  }
  const plain = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 1) {
    plain[i] = (seed * 13 + i * 29 + (i >> 8)) & 0xff;
  }
  const cipher = crypto.createCipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, 0));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const meta = {
    nodeId: `NODE${String(seed).padStart(4, '0')}`,
    fileName: `fixture_${seed}.bin`,
    fileSize: totalBytes,
    sourceKind: 'file',
    fileKey16,
    nonce8,
  };
  return { meta, plain, encrypted, fileKey16, nonce8 };
}

function parseRangeFromChunkUrl(url) {
  const match = /\/(\d+)-(\d+)$/.exec(String(url));
  assert.ok(match, `expected range suffix in ${url}`);
  const start = Number(match[1]);
  const end = Number(match[2]);
  return { start, end };
}

function makeNestedSocketResetError(code = 'ECONNRESET', message = 'other side closed') {
  const inner = new Error(message);
  inner.code = code;
  const outer = new TypeError('terminated');
  outer.cause = inner;
  return outer;
}

function createAsyncBody(parts, errorAfter) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        yield part;
      }
      if (errorAfter) {
        throw errorAfter;
      }
    },
    destroy() {},
  };
}

test('constants and decryptMegaChunk match overhaul requirements', () => {
  assert.equal(DEFAULT_PROXY_CHUNK_SIZE_BYTES, 512 * 1024);
  assert.equal(WRITE_COALESCE_BYTES, 4 * 1024 * 1024);
  assert.equal(PROGRESS_MIN_INTERVAL_MS, 250);
  assert.equal(GLOBAL_DIRECT_SOCKET_CAP, 24);
  assert.equal(GLOBAL_DISK_WRITE_LIMIT, 20);

  const fixture = createEncryptedFixture(65536, 7);
  const decrypted = decryptMegaChunk(fixture.encrypted, fixture.fileKey16, fixture.nonce8, 0);
  assert.deepEqual(decrypted, fixture.plain);

  const sliceOffset = 4096;
  const sliceDecrypted = decryptMegaChunk(
    fixture.encrypted.subarray(sliceOffset, sliceOffset + 8192),
    fixture.fileKey16,
    fixture.nonce8,
    sliceOffset
  );
  assert.deepEqual(sliceDecrypted, fixture.plain.subarray(sliceOffset, sliceOffset + 8192));

  const errInfo = unwrapErrorInfo(makeNestedSocketResetError('UND_ERR_SOCKET', 'other side closed'));
  assert.equal(errInfo.code, 'UND_ERR_SOCKET');
  assert.ok(errInfo.combinedMessage.includes('terminated'));
  assert.ok(errInfo.combinedMessage.includes('other side closed'));

  for (let i = 0; i < 30; i += 1) {
    const d1 = computeDirectRetryDelayMs(1);
    assert.ok(d1 >= 187 && d1 <= 313, `fail 1 delay out of bounds: ${d1}`);
    const d6 = computeDirectRetryDelayMs(6);
    assert.ok(d6 >= 6000 && d6 <= 10000, `fail 6 delay out of bounds: ${d6}`);
    const d9 = computeDirectRetryDelayMs(9);
    assert.ok(d9 >= 6000 && d9 <= 10000, `capped delay out of bounds: ${d9}`);
  }
});

test('transient ECONNRESET retries with backoff and mid-buffer preservation recover cleanly', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-retry-'));
  const destPath = path.join(tempDir, 'recovered.bin');
  const fixture = createEncryptedFixture(256 * 1024, 11);
  const requestedRanges = [];
  const attemptTimestamps = [];
  let attempt = 0;

  try {
    const fetchImpl = async (url) => {
      const { start, end } = parseRangeFromChunkUrl(url);
      requestedRanges.push({ start, end });
      attemptTimestamps.push(Date.now());
      attempt += 1;

      if (attempt === 1) {
        throw makeNestedSocketResetError('ECONNRESET', 'read ECONNRESET');
      }
      if (attempt === 2) {
        throw makeNestedSocketResetError('UND_ERR_SOCKET', 'other side closed');
      }
      if (attempt === 3) {
        const partial = fixture.encrypted.subarray(start, start + 65541);
        return {
          status: 206,
          headers: new Map(),
          body: createAsyncBody([partial], makeNestedSocketResetError('ECONNRESET', 'socket hang up')),
        };
      }
      if (attempt === 4) {
        throw makeNestedSocketResetError('EPIPE', 'broken pipe');
      }
      if (attempt === 5) {
        return {
          status: 503,
          headers: new Map(),
          body: createAsyncBody([]),
        };
      }
      const slice = fixture.encrypted.subarray(start, end + 1);
      return {
        status: 206,
        headers: new Map(),
        body: createAsyncBody([slice]),
      };
    };

    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'direct-only',
      directConcurrency: 1,
      directChunkSizeBytes: fixture.plain.length,
      directRetryBaseDelayMs: 25,
      directRetryMaxDelayMs: 120,
      minUrlRefreshIntervalMs: 0,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-a.test/dl/file11',
        size: fixture.plain.length,
      }),
      fetchImpl,
    });

    assert.equal(result.stage, 'direct');
    assert.equal(result.fileSize, fixture.plain.length);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
    assert.equal(attempt, 6);
    assert.equal(requestedRanges[3].start, 65536);
    assert.ok(attemptTimestamps[1] - attemptTimestamps[0] >= 15);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('refreshDownloadUrl triggers after 2 consecutive socket resets and recovers on new URL', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-refresh-'));
  const destPath = path.join(tempDir, 'refreshed.bin');
  const fixture = createEncryptedFixture(128 * 1024, 21);
  let urlIssueCount = 0;
  const seenUrls = [];

  try {
    const requestDownloadUrlImpl = async () => {
      urlIssueCount += 1;
      return {
        downloadUrl: `http://cdn-${urlIssueCount}.test/dl/file21`,
        size: fixture.plain.length,
      };
    };

    const fetchImpl = async (url) => {
      seenUrls.push(url);
      if (url.startsWith('http://cdn-1.test/')) {
        throw makeNestedSocketResetError('ECONNRESET', 'read ECONNRESET');
      }
      const { start, end } = parseRangeFromChunkUrl(url);
      return {
        status: 206,
        headers: new Map(),
        body: createAsyncBody([fixture.encrypted.subarray(start, end + 1)]),
      };
    };

    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'direct-only',
      directConcurrency: 1,
      directChunkSizeBytes: fixture.plain.length,
      directRetryBaseDelayMs: 10,
      directRetryMaxDelayMs: 40,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl,
      fetchImpl,
    });

    assert.equal(result.stage, 'direct');
    assert.equal(urlIssueCount, 2);
    assert.equal(seenUrls.filter((u) => u.startsWith('http://cdn-1.test/')).length, 2);
    assert.equal(seenUrls.filter((u) => u.startsWith('http://cdn-2.test/')).length, 1);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('auto mode hands off to SmartProxy after direct exhausts retries on network errors', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-fallback-'));
  const destPath = path.join(tempDir, 'fallback.bin');
  const fixture = createEncryptedFixture(1024 * 1024, 31);
  let directCalls = 0;
  let waitHealthyCalled = 0;
  const proxyChunkSizes = [];
  const proxyTimeoutOpts = [];

  const proxyEntry = { key: 'http://198.51.100.10:8080', host: '198.51.100.10', port: 8080, protocol: 'http' };
  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies(opts) {
      waitHealthyCalled += 1;
      assert.equal(opts.minReady, 4);
      assert.equal(opts.maxWaitMs, 3000);
    },
    acquireProxy() {
      return proxyEntry;
    },
    async fetchChunkViaProxy(url, _proxy, opts) {
      proxyTimeoutOpts.push({
        connectTimeoutMs: opts.connectTimeoutMs,
        idleTimeoutMs: opts.idleTimeoutMs,
        totalTimeoutMs: opts.totalTimeoutMs,
      });
      const { start, end } = parseRangeFromChunkUrl(url);
      const body = fixture.encrypted.subarray(start, end + 1);
      proxyChunkSizes.push(body.length);
      return { status: 206, headers: {}, body };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 11207, healthy: 11207, verifiedHealthy: 7, blocked: 12 };
    },
  };

  const progressEvents = [];

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'auto',
      smartProxyEnabled: true,
      proxyManager,
      directConcurrency: 1,
      proxyConcurrency: 2,
      directChunkSizeBytes: fixture.plain.length,
      directRetryBaseDelayMs: 5,
      directRetryMaxDelayMs: 10,
      minUrlRefreshIntervalMs: 0,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-broken.test/dl/file31',
        size: fixture.plain.length,
      }),
      fetchImpl: async () => {
        directCalls += 1;
        throw makeNestedSocketResetError('ECONNRESET', 'read ECONNRESET');
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(directCalls, 6);
    assert.equal(waitHealthyCalled, 1);
    assert.equal(result.stage, 'smart-proxy');
    assert.deepEqual(result.stagesUsed, ['direct', 'smart-proxy']);
    assert.deepEqual(proxyChunkSizes, [512 * 1024, 512 * 1024]);
    assert.deepEqual(proxyTimeoutOpts[0], {
      connectTimeoutMs: 2500,
      idleTimeoutMs: 8000,
      totalTimeoutMs: 30000,
    });
    const proxyProgress = progressEvents.filter((ev) => ev.stage === 'smart-proxy');
    assert.ok(proxyProgress.length > 0);
    for (const ev of proxyProgress) {
      assert.equal(ev.activeProxies, 7);
    }
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('emitProgress enforces strict 250ms throttle without 512 KiB bypass', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-progress-'));
  const destPath = path.join(tempDir, 'throttled.bin');
  const totalBytes = 8 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 41);
  const progressEvents = [];

  try {
    const fetchImpl = async (url) => {
      const { start, end } = parseRangeFromChunkUrl(url);
      const slice = fixture.encrypted.subarray(start, end + 1);
      const partSize = 64 * 1024;
      const parts = [];
      for (let offset = 0; offset < slice.length; offset += partSize) {
        parts.push(slice.subarray(offset, Math.min(slice.length, offset + partSize)));
      }
      return {
        status: 206,
        headers: new Map(),
        body: createAsyncBody(parts),
      };
    };

    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'direct-only',
      directConcurrency: 4,
      directChunkSizeBytes: 1024 * 1024,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-fast.test/dl/file41',
        size: totalBytes,
      }),
      fetchImpl,
      onProgress: (ev) => {
        progressEvents.push({ ...ev, ts: Date.now() });
      },
    });

    assert.equal(result.fileSize, totalBytes);
    assert.ok(progressEvents.length >= 1);
    assert.ok(progressEvents.length <= 4, `expected strict 250ms throttling, got ${progressEvents.length} emits`);
    const last = progressEvents[progressEvents.length - 1];
    assert.equal(last.downloadedBytes, totalBytes);
    const nonFinal = progressEvents.filter((ev) => ev.downloadedBytes < totalBytes);
    for (let i = 1; i < nonFinal.length; i += 1) {
      assert.ok(
        nonFinal[i].ts - nonFinal[i - 1].ts >= PROGRESS_MIN_INTERVAL_MS - 5,
        `progress interval too short: ${nonFinal[i].ts - nonFinal[i - 1].ts}ms`
      );
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('global 16-socket cap, suggestedDirectConcurrency, and AIMD step-down and ramp-up', async () => {
  const gov = createDirectSocketGovernor({
    maxLimit: 16,
    minLimit: 2,
    resetWindowMs: 5000,
    holdMs: 15000,
    cleanStepChunks: 6,
  });

  const t0 = 100000;
  gov.recordReset(t0);
  assert.equal(gov.getState().currentLimit, 16);
  gov.recordReset(t0 + 1000);
  assert.equal(gov.getState().currentLimit, 14);

  for (let i = 0; i < 12; i += 1) {
    gov.recordCleanChunk(t0 + 5000);
  }
  assert.equal(gov.getState().currentLimit, 14);

  for (let i = 0; i < 6; i += 1) {
    gov.recordCleanChunk(t0 + 16000 + i);
  }
  assert.equal(gov.getState().currentLimit, 15);

  for (let step = 0; step < 20; step += 1) {
    gov.recordReset(t0 + 20000 + step * 10);
  }
  assert.equal(gov.getState().currentLimit, 2);

  getGlobalDirectSocketGovernor().reset();
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-globalcap-'));
  let activeSockets = 0;
  let maxObservedSockets = 0;

  try {
    const downloads = Array.from({ length: 4 }, (_, idx) => {
      const fixture = createEncryptedFixture(8 * 65536, 50 + idx);
      const destPath = path.join(tempDir, `file_${idx}.bin`);
      return downloadMegaFileToPath(fixture.meta, destPath, {
        stageMode: 'direct-only',
        directConcurrency: 8,
        directChunkSizeBytes: 65536,
        requestDownloadUrlImpl: async () => ({
          downloadUrl: `http://cdn-cap.test/dl/file${idx}`,
          size: fixture.plain.length,
        }),
        fetchImpl: async (url) => {
          activeSockets += 1;
          if (activeSockets > maxObservedSockets) {
            maxObservedSockets = activeSockets;
          }
          try {
            await new Promise((r) => setTimeout(r, 25));
            const { start, end } = parseRangeFromChunkUrl(url);
            return {
              status: 206,
              headers: new Map(),
              body: createAsyncBody([fixture.encrypted.subarray(start, end + 1)]),
            };
          } finally {
            activeSockets -= 1;
          }
        },
      });
    });

    const results = await Promise.all(downloads);
    assert.equal(results.length, 4);
    assert.ok(maxObservedSockets <= 24, `expected <= 24 concurrent sockets, got ${maxObservedSockets}`);
    assert.ok(maxObservedSockets >= 16, `expected concurrent saturation near cap, got ${maxObservedSockets}`);

    let suggestedActive = 0;
    let maxSuggestedActive = 0;
    const suggestedFixture = createEncryptedFixture(6 * 65536, 61);
    const suggestedPath = path.join(tempDir, 'suggested.bin');
    await downloadMegaFileToPath(suggestedFixture.meta, suggestedPath, {
      stageMode: 'direct-only',
      directConcurrency: 8,
      suggestedDirectConcurrency: 3,
      directChunkSizeBytes: 65536,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-sug.test/dl/sug',
        size: suggestedFixture.plain.length,
      }),
      fetchImpl: async (url) => {
        suggestedActive += 1;
        if (suggestedActive > maxSuggestedActive) {
          maxSuggestedActive = suggestedActive;
        }
        try {
          await new Promise((r) => setTimeout(r, 20));
          const { start, end } = parseRangeFromChunkUrl(url);
          return {
            status: 206,
            headers: new Map(),
            body: createAsyncBody([suggestedFixture.encrypted.subarray(start, end + 1)]),
          };
        } finally {
          suggestedActive -= 1;
        }
      },
    });
    assert.ok(maxSuggestedActive <= 3, `expected suggestedDirectConcurrency <= 3, got ${maxSuggestedActive}`);
  } finally {
    getGlobalDirectSocketGovernor().reset();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('SmartProxy error classification soft-excludes on 1st socket reset, evicts agent, and reports verifiedHealthy', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-proxyerr-'));
  const destPath = path.join(tempDir, 'proxy_resilient.bin');
  const fixture = createEncryptedFixture(512 * 1024, 71);

  const softExcluded = [];
  const blocked = [];
  const destroyedAgents = [];
  const agentCache = new Map([
    ['http://198.51.100.1:8080', { destroy: async () => { destroyedAgents.push('http://198.51.100.1:8080'); } }],
    ['http://198.51.100.2:8080', { destroy: async () => { destroyedAgents.push('http://198.51.100.2:8080'); } }],
  ]);
  const proxies = [
    { key: 'http://198.51.100.1:8080' },
    { key: 'http://198.51.100.2:8080' },
    { key: 'http://198.51.100.3:8080' },
    { key: 'http://198.51.100.4:8080' },
  ];
  const callsPerProxy = new Map();
  let acquireIdx = 0;

  const proxyManager = {
    agentCache,
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const candidate = proxies[(acquireIdx + i) % proxies.length];
        if (excludeSet && excludeSet.has(candidate.key)) {
          continue;
        }
        acquireIdx = (acquireIdx + i + 1) % proxies.length;
        return candidate;
      }
      return null;
    },
    async fetchChunkViaProxy(url, proxy) {
      const n = (callsPerProxy.get(proxy.key) || 0) + 1;
      callsPerProxy.set(proxy.key, n);

      if (proxy.key === 'http://198.51.100.1:8080') {
        throw makeNestedSocketResetError('UND_ERR_SOCKET', 'other side closed');
      }
      if (proxy.key === 'http://198.51.100.2:8080') {
        throw makeNestedSocketResetError('ECONNREFUSED', 'connect ECONNREFUSED');
      }
      if (proxy.key === 'http://198.51.100.3:8080') {
        return { status: 206, headers: {}, body: Buffer.alloc(128) };
      }
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    softExclude(key, durationMs) {
      softExcluded.push({ key, durationMs });
    },
    blockProxy(key, reason) {
      blocked.push({ key, reason });
    },
    markSuccess() {},
    getStats() {
      return { total: 11207, healthy: 11207, verifiedHealthy: 0, blocked: blocked.length };
    },
  };

  const progressEvents = [];

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'proxy-only',
      proxyManager,
      proxyConcurrency: 1,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-proxy.test/dl/file71',
        size: fixture.plain.length,
      }),
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(result.stage, 'smart-proxy');
    assert.deepEqual(softExcluded, [{ key: 'http://198.51.100.1:8080', durationMs: 10000 }]);
    assert.deepEqual(destroyedAgents, ['http://198.51.100.1:8080']);
    assert.deepEqual(blocked, [
      { key: 'http://198.51.100.2:8080', reason: 'ECONNREFUSED' },
      { key: 'http://198.51.100.3:8080', reason: 'corrupt_payload' },
    ]);
    assert.ok(progressEvents.length > 0);
    for (const ev of progressEvents) {
      assert.equal(ev.activeProxies, 0);
    }
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);

    const fixture2 = createEncryptedFixture(1024 * 1024, 72);
    const destPath2 = path.join(tempDir, 'proxy_second_fail.bin');
    const soft2 = [];
    const blocked2 = [];
    let flakyCalls = 0;
    const manager2 = {
      async ensureLoaded() {},
      async prewarm() {},
      async waitForHealthyProxies() {},
      acquireProxy(excludeSet) {
        if (!excludeSet || !excludeSet.has('http://198.51.100.9:8080')) {
          if (blocked2.length === 0) {
            return { key: 'http://198.51.100.9:8080' };
          }
        }
        return { key: 'http://198.51.100.10:8080' };
      },
      async fetchChunkViaProxy(url, proxy) {
        if (proxy.key === 'http://198.51.100.9:8080') {
          flakyCalls += 1;
          throw makeNestedSocketResetError('ECONNRESET', 'read ECONNRESET');
        }
        const { start, end } = parseRangeFromChunkUrl(url);
        return { status: 206, headers: {}, body: fixture2.encrypted.subarray(start, end + 1) };
      },
      softExclude(key, durationMs) {
        soft2.push({ key, durationMs });
      },
      blockProxy(key, reason) {
        blocked2.push({ key, reason });
      },
      markSuccess() {},
      getStats() {
        return { total: 2, healthy: 2, activeHealthy: 1, blocked: blocked2.length };
      },
    };
    const res2 = await downloadMegaFileToPath(fixture2.meta, destPath2, {
      stageMode: 'proxy-only',
      proxyManager: manager2,
      proxyConcurrency: 1,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-proxy.test/dl/file72',
        size: fixture2.plain.length,
      }),
    });
    assert.equal(res2.stage, 'smart-proxy');
    assert.equal(flakyCalls, 2);
    assert.deepEqual(soft2, [{ key: 'http://198.51.100.9:8080', durationMs: 10000 }]);
    assert.deepEqual(blocked2, [{ key: 'http://198.51.100.9:8080', reason: 'ECONNRESET' }]);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('single-interval idle timeout aborts stalled direct stream and recovers on retry', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-idle-'));
  const destPath = path.join(tempDir, 'idle_recover.bin');
  const fixture = createEncryptedFixture(65536, 81);
  let calls = 0;

  try {
    const fetchImpl = (url, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || new Error('Aborted'));
          }, { once: true });
        });
      }
      const { start, end } = parseRangeFromChunkUrl(url);
      return Promise.resolve({
        status: 206,
        headers: new Map(),
        body: createAsyncBody([fixture.encrypted.subarray(start, end + 1)]),
      });
    };

    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      stageMode: 'direct-only',
      directConcurrency: 1,
      directTimeoutMs: 120,
      directRetryBaseDelayMs: 10,
      directRetryMaxDelayMs: 20,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-idle.test/dl/file81',
        size: fixture.plain.length,
      }),
      fetchImpl,
    });

    assert.equal(result.stage, 'direct');
    assert.equal(calls, 2);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('downloadMode helpers, ByteRangeDispenser, CommittedRangeGuard, CDN URL resolution, and async CTR decrypt', async () => {
  assert.equal(DEFAULT_PROXY_MAX_PARALLEL_SLOTS, 32);
  assert.equal(normalizeDownloadMode({ downloadMode: 'proxy-swarm' }), 'proxy-swarm');
  assert.equal(normalizeDownloadMode({ downloadMode: 'hybrid' }), 'hybrid');
  assert.equal(normalizeDownloadMode({ stageMode: 'proxy-only' }), 'proxy-swarm');
  assert.equal(normalizeDownloadMode({ stageMode: 'direct-only' }), 'direct-only');
  assert.equal(normalizeDownloadMode({ smartProxyEnabled: false }), 'direct-only');
  assert.equal(normalizeDownloadMode({}), 'auto');

  assert.equal(
    resolveCdnUrlForProxy('https://gfs208n100.userstorage.mega.co.nz/dl/abc', { protocol: 'http' }),
    'http://gfs208n100.userstorage.mega.co.nz/dl/abc'
  );
  assert.equal(
    resolveCdnUrlForProxy('https://gfs208n100.userstorage.mega.co.nz/dl/abc', { protocol: 'https' }),
    'https://gfs208n100.userstorage.mega.co.nz/dl/abc'
  );
  assert.equal(
    resolveCdnUrlForProxy('https://127.0.0.1:8443/dl/abc', { protocol: 'http' }),
    'https://127.0.0.1:8443/dl/abc'
  );

  const dispenser = createByteRangeDispenser(1024 * 1024 + 5);
  const c1 = dispenser.carve(512 * 1024);
  assert.equal(c1.start, 0);
  assert.equal(c1.size, 512 * 1024);
  assert.equal(c1.start % 16, 0);
  const c2 = dispenser.carve(512 * 1024);
  assert.equal(c2.start, 512 * 1024);
  assert.equal(c2.size, 512 * 1024);
  const c3 = dispenser.carve(512 * 1024);
  assert.equal(c3.size, 5);
  assert.equal(dispenser.isEmpty(), true);
  dispenser.pushBack(c2.start, c2.end);
  dispenser.pushBack(c1.start, c1.end);
  assert.equal(dispenser.getRemainingBytes(), 1024 * 1024);
  const coalesced = dispenser.carve(1024 * 1024);
  assert.equal(coalesced.start, 0);
  assert.equal(coalesced.size, 1024 * 1024);

  const guard = createCommittedRangeGuard();
  assert.deepEqual(guard.claimUncommittedSlices(0, 99), [{ start: 0, end: 99 }]);
  assert.deepEqual(guard.claimUncommittedSlices(0, 99), []);
  assert.deepEqual(guard.claimUncommittedSlices(50, 149), [{ start: 100, end: 149 }]);
  assert.equal(guard.getTotalCommitted(), 150);
  assert.equal(guard.getFirstUncommittedOffset(0, 199), 150);
  assert.equal(guard.isRangeCommitted(0, 149), true);
  assert.equal(guard.isRangeCommitted(0, 150), false);

  const bigFixture = createEncryptedFixture(3 * 1024 * 1024, 91);
  const offset = 512 * 1024;
  const sliceLen = 2 * 1024 * 1024 + 128 * 1024;
  const decryptedAsync = await decryptMegaChunkAsync(
    bigFixture.encrypted.subarray(offset, offset + sliceLen),
    bigFixture.fileKey16,
    bigFixture.nonce8,
    offset
  );
  assert.deepEqual(decryptedAsync, bigFixture.plain.subarray(offset, offset + sliceLen));
});

test('proxy-swarm mode bundles parallel proxies from byte 0, uses plain HTTP CDN URL, and emits rich telemetry', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-swarm-'));
  const destPath = path.join(tempDir, 'swarm.bin');
  const fixture = createEncryptedFixture(4 * 1024 * 1024, 101);
  let directCalls = 0;
  const seenUrls = [];
  const proxies = Array.from({ length: 8 }, (_, idx) => ({
    key: `http://198.51.100.${idx + 1}:3129`,
    host: `198.51.100.${idx + 1}`,
    port: 3129,
    protocol: 'http',
    tier: 'private',
  }));
  let cursor = 0;
  const usedProxyKeys = new Set();
  const progressEvents = [];

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) {
          continue;
        }
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async openProxyChunkStream(url, proxy) {
      seenUrls.push(url);
      usedProxyKeys.add(proxy.key);
      const { start, end } = parseRangeFromChunkUrl(url);
      const slice = fixture.encrypted.subarray(start, end + 1);
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: 200,
        headers: { 'content-length': String(slice.length) },
        body: createAsyncBody([slice.subarray(0, slice.length >> 1), slice.subarray(slice.length >> 1)]),
        destroyPool() {},
        release() {},
      };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 8, verifiedHealthy: 8, blocked: 0, banned509: 0, topLaneCount: 8, authErrorDetected: false };
    },
  };

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 8,
      proxyManager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'https://gfs208n100.userstorage.mega.co.nz/dl/file101',
        size: fixture.plain.length,
      }),
      fetchImpl: async () => {
        directCalls += 1;
        throw new Error('Direct must not be called in proxy-swarm mode');
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(directCalls, 0);
    assert.equal(result.stage, 'smart-proxy');
    assert.equal(result.mode, 'proxy-swarm');
    assert.deepEqual(result.stagesUsed, ['smart-proxy']);
    assert.ok(usedProxyKeys.size >= 6, `expected >= 6 distinct proxies, got ${usedProxyKeys.size}`);
    assert.ok(seenUrls.every((u) => u.startsWith('http://gfs208n100.userstorage.mega.co.nz/dl/file101/')));
    const lastEv = progressEvents[progressEvents.length - 1];
    assert.equal(lastEv.mode, 'proxy-swarm');
    assert.equal(lastEv.bytesDownloaded, fixture.plain.length);
    assert.equal(lastEv.percent, 100);
    assert.equal(lastEv.activeProxies, 8);
    assert.equal(lastEv.topLaneCount, 8);
    assert.equal(lastEv.banned509, 0);
    assert.equal(lastEv.authErrorDetected, false);
    assert.ok(Number.isFinite(lastEv.speedBytesPerSec));
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('hybrid mode runs Direct and Proxy-Swarm simultaneously and smoothly drops Direct on HTTP 509', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-hybrid-'));
  const destPath = path.join(tempDir, 'hybrid.bin');
  const fixture = createEncryptedFixture(4 * 1024 * 1024, 102);
  let directHits = 0;
  const proxies = Array.from({ length: 6 }, (_, idx) => ({
    key: `http://198.51.101.${idx + 1}:3129`,
    host: `198.51.101.${idx + 1}`,
    port: 3129,
    protocol: 'http',
    tier: 'private',
  }));
  let cursor = 0;

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) {
          continue;
        }
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      await new Promise((r) => setTimeout(r, 20));
      const { start, end } = parseRangeFromChunkUrl(url);
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 6, privateTotal: 6, verifiedHealthy: 6, blocked: 0, banned509: 0, topLaneCount: 6 };
    },
  };

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'hybrid',
      directConcurrency: 2,
      proxyMaxParallelSlots: 4,
      proxyManager,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-hybrid.test/dl/file102',
        size: fixture.plain.length,
      }),
      fetchImpl: async (url) => {
        directHits += 1;
        if (directHits >= 2) {
          return { status: 509, headers: new Map(), body: createAsyncBody([]) };
        }
        const { start, end } = parseRangeFromChunkUrl(url);
        return {
          status: 206,
          headers: new Map(),
          body: createAsyncBody([fixture.encrypted.subarray(start, end + 1)]),
        };
      },
    });

    assert.equal(result.stage, 'smart-proxy');
    assert.equal(result.mode, 'proxy-swarm');
    assert.deepEqual(result.stagesUsed, ['direct', 'smart-proxy']);
    assert.ok(result.stats.directBytes > 0, 'expected direct lane to contribute bytes before 509');
    assert.ok(result.stats.proxyBytes > 0, 'expected proxy lane to contribute bytes');
    assert.equal(result.stats.directBytes + result.stats.proxyBytes, fixture.plain.length);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('multi-gUrl token pool caps concurrent requests per token <= 7 across 24 proxy slots with zero 429', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-tokens-'));
  const destPath = path.join(tempDir, 'tokens.bin');
  const fixture = createEncryptedFixture(12 * 1024 * 1024, 103);
  let issuedTokens = 0;
  const activePerToken = new Map();
  const peakPerToken = new Map();
  let count429 = 0;

  const proxies = Array.from({ length: 24 }, (_, idx) => ({
    key: `http://198.51.102.${idx + 1}:3129`,
    host: `198.51.102.${idx + 1}`,
    port: 3129,
    protocol: 'http',
    tier: 'private',
  }));
  let cursor = 0;

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) {
          continue;
        }
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      const tokenMatch = /\/dl\/(tok-\d+)\//.exec(url);
      assert.ok(tokenMatch);
      const tokenId = tokenMatch[1];
      const nextActive = (activePerToken.get(tokenId) || 0) + 1;
      activePerToken.set(tokenId, nextActive);
      if (nextActive > (peakPerToken.get(tokenId) || 0)) {
        peakPerToken.set(tokenId, nextActive);
      }
      try {
        await new Promise((r) => setTimeout(r, 25));
        if (nextActive > 8) {
          count429 += 1;
          return { status: 429, headers: {}, body: Buffer.alloc(0) };
        }
        const { start, end } = parseRangeFromChunkUrl(url);
        return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
      } finally {
        activePerToken.set(tokenId, Math.max(0, (activePerToken.get(tokenId) || 1) - 1));
      }
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 24, privateTotal: 24, verifiedHealthy: 24, blocked: 0, banned509: 0, topLaneCount: 24 };
    },
  };

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 24,
      proxyManager,
      requestDownloadUrlImpl: async () => {
        issuedTokens += 1;
        return {
          downloadUrl: `http://cdn-multi.test/dl/tok-${issuedTokens}`,
          size: fixture.plain.length,
        };
      },
    });

    assert.equal(count429, 0);
    assert.equal(result.stats.gUrlTokens, 4);
    for (const [tokenId, peak] of peakPerToken.entries()) {
      assert.ok(peak <= 7, `expected token ${tokenId} peak <= 7, got ${peak}`);
    }
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('hedged speculative tail retry and trickle eviction beat slow trickle proxy with zero duplicate commits', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-hedge-'));
  const destPath = path.join(tempDir, 'hedged.bin');
  const fixture = createEncryptedFixture(4 * 1024 * 1024, 104);
  const slowProxyKey = 'http://198.51.103.1:3129';
  const proxies = [
    { key: slowProxyKey, host: '198.51.103.1', port: 3129, protocol: 'http', tier: 'private' },
    { key: 'http://198.51.103.2:3129', host: '198.51.103.2', port: 3129, protocol: 'http', tier: 'private' },
    { key: 'http://198.51.103.3:3129', host: '198.51.103.3', port: 3129, protocol: 'http', tier: 'private' },
    { key: 'http://198.51.103.4:3129', host: '198.51.103.4', port: 3129, protocol: 'http', tier: 'private' },
    { key: 'http://198.51.103.5:3129', host: '198.51.103.5', port: 3129, protocol: 'http', tier: 'private' },
  ];
  let cursor = 0;
  let slowDestroyed = 0;
  const softExcluded = [];

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet, opts) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (excludeSet && excludeSet.has(p.key)) {
          continue;
        }
        if (opts && opts.verifiedOnly && p.key === slowProxyKey) {
          continue;
        }
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    evictPool(key) {
      if (key === slowProxyKey) {
        slowDestroyed += 1;
      }
    },
    async openProxyChunkStream(url, proxy, opts) {
      const { start, end } = parseRangeFromChunkUrl(url);
      const slice = fixture.encrypted.subarray(start, end + 1);
      if (proxy.key === slowProxyKey) {
        let aborted = false;
        const body = {
          on() {},
          destroy() {
            aborted = true;
          },
          async *[Symbol.asyncIterator]() {
            const isAborted = () => aborted || Boolean(opts.signal && opts.signal.aborted);
            let pos = 0;
            while (pos < slice.length && !isAborted()) {
              const partEnd = Math.min(slice.length, pos + 4096);
              yield slice.subarray(pos, partEnd);
              pos = partEnd;
              await new Promise((r) => setTimeout(r, 120));
            }
            if (isAborted()) {
              const err = new Error('aborted');
              err.name = 'AbortError';
              throw err;
            }
          },
        };
        return {
          status: 200,
          headers: { 'content-length': String(slice.length) },
          body,
          destroyPool() {
            slowDestroyed += 1;
          },
          release() {},
        };
      }
      await new Promise((r) => setTimeout(r, 8));
      return {
        status: 200,
        headers: { 'content-length': String(slice.length) },
        body: createAsyncBody([slice]),
        destroyPool() {},
        release() {},
      };
    },
    markSuccess() {},
    softExclude(key, ms) {
      softExcluded.push({ key, ms });
    },
    blockProxy() {},
    getStats() {
      return { total: 5, privateTotal: 5, verifiedHealthy: 4, blocked: 0, banned509: 0, topLaneCount: 4 };
    },
  };

  try {
    const t0 = Date.now();
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 5,
      trickleMinElapsedMs: 350,
      hedgeMinAgeMs: 300,
      hedgeTailMinAgeMs: 120,
      proxyManager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-hedge.test/dl/file104',
        size: fixture.plain.length,
      }),
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 2500, `expected fast hedged/evicted completion < 2500ms, got ${elapsedMs}ms`);
    assert.ok(
      result.stats.hedgedWins >= 1 || result.stats.trickleEvictions >= 1,
      `expected hedge win or trickle eviction, got ${JSON.stringify(result.stats)}`
    );
    assert.ok(slowDestroyed >= 1, 'expected slow proxy socket/pool destruction');
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('proxy 407 auth failure fails fast with MEGA_PROXY_AUTH_REQUIRED and /cs -17 rotates via postMegaApiViaProxy', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-auth-cs-'));
  const destPathAuth = path.join(tempDir, 'auth_fail.bin');
  const destPathCs = path.join(tempDir, 'cs_fallback.bin');
  const fixture = createEncryptedFixture(512 * 1024, 105);

  const authProgressEvents = [];
  let authAttempts = 0;
  const authProxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 1; i <= 50; i += 1) {
        const key = `http://198.51.104.${i}:3129`;
        if (!excludeSet || !excludeSet.has(key)) {
          return { key, host: `198.51.104.${i}`, port: 3129, protocol: 'http' };
        }
      }
      return null;
    },
    releaseProxy() {},
    async fetchChunkViaProxy() {
      authAttempts += 1;
      return { status: 407, headers: { 'proxy-authenticate': 'Basic' }, body: Buffer.alloc(0) };
    },
    recordAuthFailure() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 50, verifiedHealthy: 0, blocked: authAttempts, authErrorDetected: authAttempts >= 8 };
    },
  };

  try {
    await assert.rejects(
      () =>
        downloadMegaFileToPath(fixture.meta, destPathAuth, {
          downloadMode: 'proxy-swarm',
          proxyMaxParallelSlots: 4,
          proxyManager: authProxyManager,
          requestDownloadUrlImpl: async () => ({
            downloadUrl: 'http://cdn-auth.test/dl/file105',
            size: fixture.plain.length,
          }),
          onProgress: (ev) => authProgressEvents.push(ev),
        }),
      (err) => err && err.code === 'MEGA_PROXY_AUTH_REQUIRED' && err.authErrorDetected === true
    );
    assert.ok(authAttempts <= 12, `expected fast-fail <= 12 attempts, got ${authAttempts}`);
    assert.ok(authProgressEvents.some((ev) => ev.authErrorDetected === true));

    let postMegaCalls = 0;
    const csProxyManager = {
      async ensureLoaded() {},
      async prewarm() {},
      async waitForHealthyProxies() {},
      acquireProxy() {
        return { key: 'http://198.51.105.1:3129', host: '198.51.105.1', port: 3129, protocol: 'http' };
      },
      releaseProxy() {},
      async postMegaApiViaProxy(_url, body) {
        postMegaCalls += 1;
        const parsed = JSON.parse(body);
        assert.equal(parsed[0].a, 'g');
        assert.equal(parsed[0].g, 1);
        return {
          status: 200,
          json: [{ g: 'http://cdn-via-proxy.test/dl/file105', s: fixture.plain.length }],
        };
      },
      async fetchChunkViaProxy(url) {
        const { start, end } = parseRangeFromChunkUrl(url);
        return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
      },
      markSuccess() {},
      softExclude() {},
      blockProxy() {},
      getStats() {
        return { total: 1, verifiedHealthy: 1, blocked: 0 };
      },
    };

    const resCs = await downloadMegaFileToPath(fixture.meta, destPathCs, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 4,
      proxyManager: csProxyManager,
      requestDownloadUrlImpl: async () => {
        const err = new Error('MEGA_EOVERQUOTA (-17)');
        err.code = 'MEGA_EOVERQUOTA';
        err.megaErrorCode = -17;
        throw err;
      },
    });
    assert.equal(postMegaCalls, 1);
    assert.equal(resCs.fileSize, fixture.plain.length);
    const actual = await fsp.readFile(destPathCs);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('auto mode mid-file HTTP 509 failover preserves aligned bytes with zero lost bytes', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-509-mid-'));
  const destPath = path.join(tempDir, 'mid509.bin');
  const fixture = createEncryptedFixture(2 * 1024 * 1024, 106);
  const proxyRequestedRanges = [];

  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy() {
      return { key: 'http://198.51.106.1:3129', host: '198.51.106.1', port: 3129, protocol: 'http', tier: 'private' };
    },
    releaseProxy() {},
    async fetchChunkViaProxy(url) {
      const { start, end } = parseRangeFromChunkUrl(url);
      proxyRequestedRanges.push({ start, end });
      return { status: 206, headers: {}, body: fixture.encrypted.subarray(start, end + 1) };
    },
    markSuccess() {},
    softExclude() {},
    blockProxy() {},
    getStats() {
      return { total: 1, verifiedHealthy: 1, blocked: 0, banned509: 0 };
    },
  };

  try {
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'auto',
      directConcurrency: 1,
      directChunkSizeBytes: fixture.plain.length,
      proxyConcurrency: 2,
      proxyManager,
      directSocketGovernor: createDirectSocketGovernor({ maxLimit: 16 }),
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-509mid.test/dl/file106',
        size: fixture.plain.length,
      }),
      fetchImpl: async () => {
        const partial = fixture.encrypted.subarray(0, 512 * 1024 + 19);
        const err509 = new Error('HTTP 509');
        err509.status = 509;
        return {
          status: 206,
          headers: new Map(),
          body: createAsyncBody([partial], err509),
        };
      },
    });

    assert.equal(result.stage, 'smart-proxy');
    assert.equal(result.mode, 'proxy-swarm');
    assert.deepEqual(result.stagesUsed, ['direct', 'smart-proxy']);
    assert.equal(result.stats.directBytes, 512 * 1024 + 16);
    assert.equal(result.stats.proxyBytes, fixture.plain.length - (512 * 1024 + 16));
    assert.equal(proxyRequestedRanges[0].start, 512 * 1024 + 16);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('real MegaSmartProxyManager recovers cleanly from mid-chunk TCP crash and mid-chunk silent freeze without hanging', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-realsock-'));
  const destPath = path.join(tempDir, 'realsock.bin');
  const fixture = createEncryptedFixture(2 * 1024 * 1024, 107);
  const servers = [];

  const startLocalProxy = (behavior) =>
    new Promise((resolve, reject) => {
      const sockets = new Set();
      const server = http.createServer((req, res) => {
        const { start, end } = parseRangeFromChunkUrl(req.url);
        const slice = fixture.encrypted.subarray(start, end + 1);
        if (behavior === 'crash' && slice.length > 131072) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice.length),
          });
          res.write(slice.subarray(0, 131072), () => {
            if (req.socket && !req.socket.destroyed) {
              req.socket.destroy();
            }
          });
          return;
        }
        if (behavior === 'freeze' && slice.length > 131072) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice.length),
          });
          res.write(slice.subarray(0, 131072));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(slice.length),
        });
        res.end(slice);
      });
      server.on('connection', (sock) => {
        sockets.add(sock);
        sock.once('close', () => sockets.delete(sock));
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        servers.push({
          server,
          destroyAll: () =>
            new Promise((done) => {
              for (const sock of sockets) {
                sock.destroy();
              }
              sockets.clear();
              server.close(() => done());
            }),
        });
        resolve(port);
      });
    });

  let manager = null;
  try {
    const crashPort = await startLocalProxy('crash');
    const freezePort = await startLocalProxy('freeze');
    const healthyPort1 = await startLocalProxy('healthy');
    const healthyPort2 = await startLocalProxy('healthy');

    const proxyLines = [
      `http://u1:p1@127.0.0.1:${crashPort}`,
      `http://u2:p2@127.0.0.1:${freezePort}`,
      `http://u3:p3@127.0.0.1:${healthyPort1}`,
      `http://u4:p4@127.0.0.1:${healthyPort2}`,
    ].join('\n');

    manager = new MegaSmartProxyManager({
      customProxies: proxyLines,
      usePublicProxyFallback: false,
      maxPortsPerIp: 8,
      connectTimeoutMs: 1000,
      idleTimeoutMs: 400,
      totalTimeoutMs: 5000,
    });

    const t0 = Date.now();
    const result = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 4,
      proxyConnectTimeoutMs: 1000,
      proxyIdleTimeoutMs: 400,
      proxyTotalTimeoutMs: 5000,
      hedgeTailMinAgeMs: 150,
      proxyManager: manager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-realsock.test/dl/file107',
        size: fixture.plain.length,
      }),
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(result.fileSize, fixture.plain.length);
    assert.ok(elapsedMs < 3000, `expected fast recovery < 3000ms, got ${elapsedMs}ms`);
    const actual = await fsp.readFile(destPath);
    assert.deepEqual(actual, fixture.plain);
  } finally {
    if (manager) {
      await manager.close();
    }
    await Promise.all(servers.map((s) => s.destroyAll()));
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

function createRawTcpServer(onSocket) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    onSocket(sock);
  });
  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const sock of sockets) {
          sock.destroy();
        }
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}

function createDualModeProxyServer() {
  const sockets = new Set();
  const server = http.createServer((req, _res) => {
    const target = new URL(req.url);
    const upstream = net.connect(Number(target.port || 80), target.hostname);
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    const reqPath = `${target.pathname || '/'}${target.search || ''}`;
    upstream.once('connect', () => {
      upstream.write(`GET ${reqPath} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
    });
    const clientSock = req.socket;
    upstream.pipe(clientSock);
    upstream.on('error', () => {
      if (!clientSock.destroyed) clientSock.destroy();
    });
    clientSock.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  server.on('connect', (req, clientSock, head) => {
    const [host, rawPort] = String(req.url || '').split(':');
    const port = Number(rawPort || 80);
    const upstream = net.connect(port, host, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    upstream.on('error', () => {
      if (!clientSock.destroyed) clientSock.destroy();
    });
    clientSock.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const sock of sockets) {
          sock.destroy();
        }
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}

test('raw TCP bare-LF origin fails strict undici and recovers via lenient direct, HTTP forward proxy, and CONNECT proxy', async () => {
  clearLenientHttpHosts();
  const fixture = createEncryptedFixture(128 * 1024, 131);
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-bare-lf-'));

  const originServer = createRawTcpServer((sock) => {
    let raw = '';
    sock.on('data', (buf) => {
      raw += buf.toString('latin1');
      if (!raw.includes('\r\n\r\n')) return;
      const firstLine = raw.split('\r\n')[0] || '';
      const reqPath = firstLine.split(' ')[1] || '/';
      if (reqPath.startsWith('/no-cl-404')) {
        const header =
          'HTTP/1.1 404 Not Found\r\n' +
          'Access-Control-Allow-Origin: *\n' +
          'Cache-Control: no-store\n' +
          '\r\n';
        sock.end(header);
        return;
      }
      const match = /\/(\d+)-(\d+)$/.exec(reqPath);
      if (!match) {
        sock.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = fixture.encrypted.subarray(start, end + 1);
      const header =
        'HTTP/1.1 200 OK\r\n' +
        `Content-Length: ${slice.length}\r\n` +
        'Content-Type: application/octet-stream\r\n' +
        'Access-Control-Allow-Origin: *\n' +
        'Access-Control-Allow-Headers: MEGA-Chrome-AntileakAccess-Control-Max-Age: 86400\n' +
        'Cache-Control: no-store\n' +
        '\r\n';
      sock.write(header);
      sock.end(slice);
    });
  });

  const proxyServer = createDualModeProxyServer();
  let forwardMgr = null;
  let connectMgr = null;

  try {
    const originPort = await originServer.listen();
    const proxyPort = await proxyServer.listen();
    const baseGUrl = `http://127.0.0.1:${originPort}/dl/s01e08`;

    let parserErr = null;
    try {
      await undiciRequest(`http://127.0.0.1:${originPort}/no-cl-404`, { method: 'GET' });
    } catch (err) {
      parserErr = err;
    }
    assert.ok(parserErr);
    assert.equal(parserErr.code, undefined);
    assert.equal(isHttpParserError(parserErr), true);

    let clErr = null;
    try {
      await undiciRequest(`${baseGUrl}/0-1023`, { method: 'GET' });
    } catch (err) {
      clErr = err;
    }
    assert.ok(clErr);
    assert.equal(isContentLengthMismatchError(clErr), true);

    clearLenientHttpHosts();
    const directDest = path.join(tempDir, 'direct.bin');
    const directRes = await downloadMegaFileToPath(fixture.meta, directDest, {
      downloadMode: 'direct-only',
      directConcurrency: 2,
      directChunkSizeBytes: 32 * 1024,
      directRetryBaseDelayMs: 1,
      directRetryMaxDelayMs: 5,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: baseGUrl,
        size: fixture.plain.length,
      }),
    });
    assert.equal(directRes.fileSize, fixture.plain.length);
    assert.equal(isLenientHttpHost(baseGUrl), true);
    assert.deepEqual(await fsp.readFile(directDest), fixture.plain);

    clearLenientHttpHosts();
    forwardMgr = new MegaSmartProxyManager({
      customProxies: `http://127.0.0.1:${proxyPort}`,
      usePublicProxyFallback: false,
      connectTimeoutMs: 2000,
      idleTimeoutMs: 3000,
      totalTimeoutMs: 8000,
    });
    const forwardDest = path.join(tempDir, 'proxy-forward.bin');
    const forwardRes = await downloadMegaFileToPath(fixture.meta, forwardDest, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 2,
      proxyChunkSizeBytes: 32 * 1024,
      proxyManager: forwardMgr,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: baseGUrl,
        size: fixture.plain.length,
      }),
    });
    assert.equal(forwardRes.fileSize, fixture.plain.length);
    assert.equal(forwardMgr.getStats().blocked, 0);
    assert.equal(isLenientHttpHost(baseGUrl), true);
    assert.deepEqual(await fsp.readFile(forwardDest), fixture.plain);

    clearLenientHttpHosts();
    connectMgr = new MegaSmartProxyManager({
      customProxies: `http://127.0.0.1:${proxyPort}`,
      usePublicProxyFallback: false,
      connectTimeoutMs: 2000,
      idleTimeoutMs: 3000,
      totalTimeoutMs: 8000,
    });
    await connectMgr.ensureLoaded();
    for (const key of connectMgr.proxies.keys()) {
      connectMgr._forceConnectProxies.add(key);
    }
    const connectDest = path.join(tempDir, 'proxy-connect.bin');
    const connectRes = await downloadMegaFileToPath(fixture.meta, connectDest, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 2,
      proxyChunkSizeBytes: 32 * 1024,
      proxyManager: connectMgr,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: baseGUrl,
        size: fixture.plain.length,
      }),
    });
    assert.equal(connectRes.fileSize, fixture.plain.length);
    assert.equal(connectMgr.getStats().blocked, 0);
    assert.equal(isLenientHttpHost(baseGUrl), true);
    assert.deepEqual(await fsp.readFile(connectDest), fixture.plain);
  } finally {
    clearLenientHttpHosts();
    if (forwardMgr) await forwardMgr.close();
    if (connectMgr) await connectMgr.close();
    await proxyServer.close();
    await originServer.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('premature EOF triggers UND_ERR_RES_CONTENT_LENGTH_MISMATCH and direct lane recovers cleanly', async () => {
  clearLenientHttpHosts();
  const fixture = createEncryptedFixture(64 * 1024, 132);
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-eof-cl-'));
  const destPath = path.join(tempDir, 'eof.bin');
  const seenRanges = new Map();

  const server = createRawTcpServer((sock) => {
    let raw = '';
    sock.on('data', (buf) => {
      raw += buf.toString('latin1');
      if (!raw.includes('\r\n\r\n')) return;
      const firstLine = raw.split('\r\n')[0] || '';
      const reqPath = firstLine.split(' ')[1] || '/';
      const match = /\/(\d+)-(\d+)$/.exec(reqPath);
      if (!match) {
        sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = fixture.encrypted.subarray(start, end + 1);
      const count = (seenRanges.get(reqPath) || 0) + 1;
      seenRanges.set(reqPath, count);
      const header =
        'HTTP/1.1 200 OK\r\n' +
        `Content-Length: ${slice.length}\r\n` +
        'Connection: close\r\n\r\n';
      if (count === 1) {
        sock.write(header);
        sock.end(slice.subarray(0, Math.floor(slice.length / 2)));
        return;
      }
      sock.write(header);
      sock.end(slice);
    });
  });

  try {
    const port = await server.listen();
    const baseGUrl = `http://127.0.0.1:${port}/dl/eof`;

    const res = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'direct-only',
      directConcurrency: 1,
      directChunkSizeBytes: 32 * 1024,
      directRetryBaseDelayMs: 1,
      directRetryMaxDelayMs: 5,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: baseGUrl,
        size: fixture.plain.length,
      }),
    });

    assert.equal(res.fileSize, fixture.plain.length);
    assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
  } finally {
    clearLenientHttpHosts();
    await server.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('hybrid mode preserves proxy pool on origin HTTPParserError, rotates gUrl, and exposes structured slot/pool fields', async () => {
  clearLenientHttpHosts();
  const fixture = createEncryptedFixture(256 * 1024, 133);
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-hybrid-preserve-'));
  const destPath = path.join(tempDir, 'hybrid.bin');

  let gUrlCalls = 0;
  const badUrl = 'https://gfs208n223.userstorage.mega.co.nz/dl/bad-node';
  const goodUrl = 'https://gfs206n477.userstorage.mega.co.nz/dl/good-node';
  const badHttpUrl = 'http://gfs208n223.userstorage.mega.co.nz/dl/bad-node';

  const makeUndiciParserErr = () => {
    const err = new Error('Response does not match the HTTP/1.1 protocol (Missing expected CR after header value)');
    err.name = 'HTTPParserError';
    err[Symbol.for('undici.error.UND_ERR_HTTP_PARSER')] = true;
    return err;
  };

  const blockedProxies = new Map();
  const softExcluded = new Map();
  const proxies = Array.from({ length: 12 }, (_, idx) => ({
    key: `http://10.0.0.${idx + 1}:8080`,
    url: `http://10.0.0.${idx + 1}:8080`,
    protocol: 'http',
    host: `10.0.0.${idx + 1}`,
    port: 8080,
    tier: 'private',
  }));
  let cursor = 0;
  const mockProxyManager = {
    proxies: new Map(proxies.map((p) => [p.key, p])),
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy(excludeSet) {
      for (let i = 0; i < proxies.length; i += 1) {
        const p = proxies[(cursor + i) % proxies.length];
        if (blockedProxies.has(p.key)) continue;
        if (excludeSet && excludeSet.has(p.key)) continue;
        cursor = (cursor + i + 1) % proxies.length;
        return p;
      }
      return null;
    },
    releaseProxy() {},
    markSuccess() {},
    softExclude(key) {
      softExcluded.set(key, (softExcluded.get(key) || 0) + 1);
    },
    blockProxy(key, reason) {
      blockedProxies.set(key, reason);
    },
    evictPool() {},
    getStats() {
      const healthy = proxies.length - blockedProxies.size;
      return {
        total: proxies.length,
        blocked: blockedProxies.size,
        verifiedHealthy: healthy,
        activeHealthy: healthy,
        softExcluded: softExcluded.size,
        banned509: 0,
        privateTotal: proxies.length,
      };
    },
    async fetchChunkViaProxy(chunkUrl) {
      if (chunkUrl.startsWith(badUrl) || chunkUrl.startsWith(badHttpUrl)) {
        throw makeUndiciParserErr();
      }
      const { start, end } = parseRangeFromChunkUrl(chunkUrl);
      const body = fixture.encrypted.subarray(start, end + 1);
      return { status: 200, headers: { 'content-length': String(body.length) }, body };
    },
  };

  const progressEvents = [];
  try {
    const res = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'hybrid',
      directConcurrency: 2,
      directChunkSizeBytes: 64 * 1024,
      proxyMaxParallelSlots: 4,
      proxyChunkSizeBytes: 64 * 1024,
      directRetryBaseDelayMs: 1,
      directRetryMaxDelayMs: 5,
      minUrlRefreshIntervalMs: 0,
      proxyManager: mockProxyManager,
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (chunkUrl) => {
        if (chunkUrl.startsWith(badUrl) || chunkUrl.startsWith(badHttpUrl)) {
          throw makeUndiciParserErr();
        }
        const { start, end } = parseRangeFromChunkUrl(chunkUrl);
        const body = fixture.encrypted.subarray(start, end + 1);
        return {
          status: 200,
          headers: new globalThis.Headers({ 'content-length': String(body.length) }),
          body: createAsyncBody([body]),
        };
      },
      requestDownloadUrlImpl: async () => {
        gUrlCalls += 1;
        return {
          downloadUrl: gUrlCalls === 1 ? badUrl : goodUrl,
          size: fixture.plain.length,
        };
      },
    });

    assert.equal(res.fileSize, fixture.plain.length);
    assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
    assert.equal(blockedProxies.size, 0);
    assert.ok(gUrlCalls >= 2);
    assert.ok(progressEvents.length > 0);
    const lastEv = progressEvents[progressEvents.length - 1];
    assert.equal(lastEv.activeProxies, 12);
    assert.equal(lastEv.poolHealthy, 12);
    assert.equal(typeof lastEv.activeProxySlots, 'number');
    assert.equal(typeof lastEv.directSlots, 'number');
  } finally {
    clearLenientHttpHosts();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('consumeEncryptedStream backpressure bounds off-heap ArrayBuffer growth under slow disk writes without false timeout', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-bp-'));
  const destPath = path.join(tempDir, 'backpressure.bin');
  const totalBytes = 8 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 141);

  let peakArrayBuffersDelta = 0;
  const baselineArrayBuffers = process.memoryUsage().arrayBuffers;
  const sampleMem = () => {
    const delta = process.memoryUsage().arrayBuffers - baselineArrayBuffers;
    if (delta > peakArrayBuffersDelta) {
      peakArrayBuffersDelta = delta;
    }
  };

  const server = http.createServer((req, res) => {
    const match = /\/(\d+)-(\d+)$/.exec(req.url || '');
    if (!match) {
      res.writeHead(400);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = fixture.encrypted.subarray(start, end + 1);
    res.writeHead(200, { 'Content-Length': String(slice.length) });
    res.end(slice);
  });

  const origOpen = fs.promises.open;
  let slowWrites = 0;
  fs.promises.open = async function wrappedOpen(filePath, flags, mode) {
    const handle = await origOpen.call(this, filePath, flags, mode);
    if (String(filePath) === `${destPath}.part`) {
      const origWrite = handle.write.bind(handle);
      handle.write = async (...args) => {
        slowWrites += 1;
        sampleMem();
        await new Promise((r) => setTimeout(r, 15));
        sampleMem();
        return origWrite(...args);
      };
    }
    return handle;
  };

  try {
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });

    const res = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'direct-only',
      directConcurrency: 2,
      directChunkSizeBytes: 4 * 1024 * 1024,
      directTimeoutMs: 350,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: `http://127.0.0.1:${port}/dl/bp`,
        size: fixture.plain.length,
      }),
    });

    assert.equal(res.fileSize, totalBytes);
    assert.ok(slowWrites >= 8);
    assert.ok(
      peakArrayBuffersDelta < 18 * 1024 * 1024,
      `expected bounded off-heap growth < 18 MiB, got ${Math.round(peakArrayBuffersDelta / (1024 * 1024))} MiB`
    );
    assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
    assert.equal(typeof teardownCryptoWorkerPool, 'function');
    assert.equal(typeof teardownSparseWorker, 'function');
  } finally {
    fs.promises.open = origOpen;
    await new Promise((resolve) => server.close(() => resolve()));
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('fetchDirectChunkBuffered recovers body-phase UND_ERR_RES_CONTENT_LENGTH_MISMATCH via lenient fallback', async () => {
  clearLenientHttpHosts();
  const payload = Buffer.alloc(4096, 0x5c);
  let requestCount = 0;
  const originServer = createRawTcpServer((sock) => {
    let raw = '';
    sock.on('data', (buf) => {
      raw += buf.toString('latin1');
      if (!raw.includes('\r\n\r\n')) return;
      requestCount += 1;
      if (requestCount === 1) {
        const header =
          'HTTP/1.1 200 OK\r\n' +
          `Content-Length: ${payload.length}\r\n` +
          'Connection: close\r\n' +
          '\r\n';
        sock.write(header);
        sock.end(payload.subarray(0, 1024));
        return;
      }
      const header =
        'HTTP/1.1 200 OK\r\n' +
        `Content-Length: ${payload.length}\r\n` +
        'Connection: close\r\n' +
        '\r\n';
      sock.write(header);
      sock.end(payload);
    });
  });

  try {
    const port = await originServer.listen();
    const url = `http://127.0.0.1:${port}/dl/cl-body-mismatch/0-4095`;
    const res = await fetchDirectChunkBuffered(url, { timeoutMs: 3000 });
    assert.equal(requestCount, 2);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, payload);
    assert.equal(isLenientHttpHost(url), true);
  } finally {
    clearLenientHttpHosts();
    await originServer.close();
  }
});

test('proxy port containing 407 does not trigger false MEGA_PROXY_AUTH_REQUIRED fast-fail', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-port407-'));
  const destPath = path.join(tempDir, 'port407.bin');
  const fixture = createEncryptedFixture(64 * 1024, 142);

  const blocked = new Set();
  const proxy = { key: 'http://127.0.0.1:40799', host: '127.0.0.1', port: 40799, protocol: 'http', tier: 'private' };
  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    acquireProxy() {
      return blocked.has(proxy.key) ? null : proxy;
    },
    releaseProxy() {},
    async fetchChunkViaProxy() {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:40799');
      err.code = 'ECONNREFUSED';
      throw err;
    },
    markSuccess() {},
    softExclude() {},
    blockProxy(key) {
      blocked.add(key);
    },
    getStats() {
      return {
        total: 1,
        privateTotal: 1,
        blocked: blocked.size,
        verifiedHealthy: 0,
        activeInFlight: 0,
        softExcluded: 0,
        banned509: 0,
      };
    },
  };

  try {
    await assert.rejects(
      () => downloadMegaFileToPath(fixture.meta, destPath, {
        downloadMode: 'proxy-swarm',
        proxyMaxParallelSlots: 4,
        proxyManager,
        requestDownloadUrlImpl: async () => ({
          downloadUrl: 'http://cdn-port407.test/dl/file',
          size: fixture.plain.length,
        }),
      }),
      (err) => err && err.code === 'MEGA_NO_HEALTHY_PROXIES'
    );
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('direct-only mode with Real-Debrid key uses RD on HTTP 509, and hung RD times out into SmartProxy while cancelling error body', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-rd-509-'));
  const fixture = createEncryptedFixture(64 * 1024, 143);
  const metaWithUrl = { ...fixture.meta, sourceKind: 'file', rawUrl: 'https://mega.nz/file/RDTEST01#key' };

  try {
    let rdUnrestrictCalls = 0;
    const directOnlyDest = path.join(tempDir, 'rd-direct-only.bin');
    const rdRes = await downloadMegaFileToPath(metaWithUrl, directOnlyDest, {
      downloadMode: 'direct-only',
      stageMode: 'auto',
      realDebridApiKey: 'demo-rd-token',
      realDebridApiBaseUrl: 'https://rd.test/rest/1.0',
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'https://cdn-509.test/dl/file',
        size: fixture.plain.length,
      }),
      fetchImpl: async (url) => {
        if (url.includes('rd.test/rest/1.0/unrestrict/link')) {
          rdUnrestrictCalls += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return { download: 'https://rd-dl.test/plain.bin', filesize: fixture.plain.length };
            },
          };
        }
        if (url === 'https://rd-dl.test/plain.bin') {
          return {
            ok: true,
            status: 200,
            body: createAsyncBody([fixture.plain]),
          };
        }
        return {
          ok: false,
          status: 509,
          headers: new globalThis.Headers({ 'x-mega-error': '509' }),
          body: createAsyncBody([]),
        };
      },
    });
    assert.equal(rdUnrestrictCalls, 1);
    assert.equal(rdRes.stage, 'real-debrid');
    assert.deepEqual(await fsp.readFile(directOnlyDest), fixture.plain);

    let rdAbortedByTimeout = false;
    let proxyFallbackUsed = 0;
    const fallbackDest = path.join(tempDir, 'rd-timeout-proxy.bin');
    const mockProxy = { key: 'http://10.77.0.1:8080', host: '10.77.0.1', port: 8080, protocol: 'http', tier: 'private' };
    const proxyManager = {
      async ensureLoaded() {},
      async prewarm() {},
      async waitForHealthyProxies() {},
      acquireProxy() {
        return mockProxy;
      },
      releaseProxy() {},
      async fetchChunkViaProxy(chunkUrl) {
        proxyFallbackUsed += 1;
        const { start, end } = parseRangeFromChunkUrl(chunkUrl);
        return {
          status: 206,
          headers: {},
          body: fixture.encrypted.subarray(start, end + 1),
        };
      },
      markSuccess() {},
      softExclude() {},
      blockProxy() {},
      getStats() {
        return { total: 1, privateTotal: 1, verifiedHealthy: 1, blocked: 0, banned509: 0, softExcluded: 0 };
      },
    };

    const t0 = Date.now();
    const fallbackRes = await downloadMegaFileToPath(metaWithUrl, fallbackDest, {
      downloadMode: 'auto',
      realDebridApiKey: 'demo-rd-token',
      realDebridApiBaseUrl: 'https://rd-hang.test/rest/1.0',
      rdUnrestrictTimeoutMs: 70,
      proxyManager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-509-fallback.test/dl/file',
        size: fixture.plain.length,
      }),
      fetchImpl: async (url, init) => {
        if (url.includes('rd-hang.test')) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              rdAbortedByTimeout = true;
              reject(init.signal.reason || new Error('aborted'));
            }, { once: true });
          });
        }
        return {
          ok: false,
          status: 509,
          headers: new globalThis.Headers({ 'x-mega-error': '509' }),
          body: createAsyncBody([]),
        };
      },
    });
    assert.equal(rdAbortedByTimeout, true);
    assert.ok(Date.now() - t0 < 2000);
    assert.ok(proxyFallbackUsed >= 1);
    assert.equal(fallbackRes.stage, 'smart-proxy');
    assert.deepEqual(await fsp.readFile(fallbackDest), fixture.plain);

    let cancelledErrorBody = false;
    const cancelDest = path.join(tempDir, 'rd-cancel-body.bin');
    const cancelRes = await downloadMegaFileToPath(metaWithUrl, cancelDest, {
      downloadMode: 'auto',
      realDebridApiKey: 'demo-rd-token',
      realDebridApiBaseUrl: 'https://rd-err.test/rest/1.0',
      proxyManager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-509-cancel.test/dl/file',
        size: fixture.plain.length,
      }),
      fetchImpl: async (url) => {
        if (url.includes('rd-err.test/rest/1.0/unrestrict/link')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { download: 'https://rd-err-dl.test/fail.bin', filesize: fixture.plain.length };
            },
          };
        }
        if (url === 'https://rd-err-dl.test/fail.bin') {
          return {
            ok: false,
            status: 503,
            body: {
              cancel() {
                cancelledErrorBody = true;
                return Promise.resolve();
              },
            },
          };
        }
        return {
          ok: false,
          status: 509,
          headers: new globalThis.Headers({ 'x-mega-error': '509' }),
          body: createAsyncBody([]),
        };
      },
    });
    assert.equal(cancelledErrorBody, true);
    assert.equal(cancelRes.stage, 'smart-proxy');
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('openPartFile retries transient EBUSY/EPERM/EACCES and drainReadableToBuffers guards pre-settled streams', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-open-retry-'));
  const partPath = path.join(tempDir, 'retry.part');
  const origOpen = fs.promises.open;
  let attempts = 0;

  fs.promises.open = async function flakyOpen(targetPath, flags, mode) {
    if (String(targetPath) === partPath && attempts < 2) {
      attempts += 1;
      const err = new Error('transient lock');
      err.code = attempts === 1 ? 'EBUSY' : 'EPERM';
      throw err;
    }
    return origOpen.call(this, targetPath, flags, mode);
  };

  try {
    const handle = await openPartFile(partPath, 1024, { sparse: false });
    assert.equal(attempts, 2);
    await handle.close();

    const endedStream = Readable.from([]);
    endedStream.resume();
    await new Promise((resolve) => endedStream.once('end', resolve));
    const endedChunks = await drainReadableToBuffers(endedStream);
    assert.deepEqual(endedChunks, []);

    const destroyedStream = new Readable({ read() {} });
    destroyedStream.destroy();
    await assert.rejects(
      () => drainReadableToBuffers(destroyedStream),
      (err) => err && err.code === 'ERR_STREAM_PREMATURE_CLOSE'
    );

    const erroredStream = new Readable({ read() {} });
    erroredStream.on('error', () => {});
    erroredStream.destroy(Object.assign(new Error('boom'), { code: 'E_PRE_ERR' }));
    await assert.rejects(
      () => drainReadableToBuffers(erroredStream),
      (err) => err && err.code === 'E_PRE_ERR'
    );
  } finally {
    fs.promises.open = origOpen;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('mid-download proxyManager.retire() allows active downloadMegaFileToPath to finish before closing manager', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-retire-dl-'));
  const destPath = path.join(tempDir, 'retire-ok.bin');
  const fixture = createEncryptedFixture(128 * 1024, 144);
  let retiredTriggered = false;
  let manager = null;

  const proxyServer = http.createServer((req, res) => {
    const match = /\/(\d+)-(\d+)$/.exec(req.url || '');
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : fixture.encrypted.length - 1;
    const slice = fixture.encrypted.subarray(start, end + 1);
    if (!retiredTriggered && manager) {
      retiredTriggered = true;
      manager.retire();
    }
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Length': String(slice.length) });
      res.end(slice);
    }, 30);
  });

  try {
    const port = await new Promise((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(0, '127.0.0.1', () => {
        proxyServer.off('error', reject);
        resolve(proxyServer.address().port);
      });
    });
    manager = new MegaSmartProxyManager({
      customProxies: `http://127.0.0.1:${port}`,
      usePublicProxyFallback: false,
      connectTimeoutMs: 2000,
      idleTimeoutMs: 2000,
      totalTimeoutMs: 5000,
    });
    const res = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 2,
      proxyChunkSizeBytes: 32 * 1024,
      proxyManager: manager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-retire.test/dl/file144',
        size: fixture.plain.length,
      }),
    });
    assert.equal(retiredTriggered, true);
    assert.equal(res.fileSize, fixture.plain.length);
    assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
    assert.equal(manager._retired, true);
    assert.equal(manager._closed, true);
  } finally {
    if (manager) await manager.close();
    await new Promise((resolve) => proxyServer.close(() => resolve()));
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('healthy slow proxy pool under 256 KiB/s completes without trickle self-ban', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mega-slow-pool-'));
  const destPath = path.join(tempDir, 'slow-pool.bin');
  const chunkBytes = 32 * 1024;
  const fixture = createEncryptedFixture(chunkBytes * 8, 145);

  const manager = new MegaSmartProxyManager({
    customProxies: [
      'http://10.88.0.1:8080',
      'http://10.88.0.2:8080',
      'http://10.88.0.3:8080',
      'http://10.88.0.4:8080',
    ].join('\n'),
    usePublicProxyFallback: false,
  });
  manager.prewarm = async () => ({ probed: 0, promoted: 0, blocked: 0, healthyCount: 4, skipped: true });
  manager.waitForHealthyProxies = async () => 4;

  manager.openProxyChunkStream = async (url, proxy) => {
    const { start, end } = parseRangeFromChunkUrl(url);
    const slice = fixture.encrypted.subarray(start, end + 1);
    const step = Math.floor(slice.length / 4);
    const body = {
      on() {},
      destroy() {},
      async *[Symbol.asyncIterator]() {
        for (let offset = 0; offset < slice.length; offset += step) {
          yield slice.subarray(offset, Math.min(slice.length, offset + step));
          if (offset + step < slice.length) {
            await new Promise((r) => setTimeout(r, 45));
          }
        }
      },
    };
    return {
      status: 200,
      headers: { 'content-length': String(slice.length) },
      body,
      touchActivity() {},
      setIdlePaused() {},
      destroyPool() {},
      release: () => manager.releaseProxy(proxy.key),
    };
  };

  try {
    const res = await downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 4,
      proxyChunkSizeBytes: chunkBytes,
      trickleMinElapsedMs: 250,
      trickleMinSamples: 2,
      proxyManager: manager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: 'http://cdn-slow-pool.test/dl/file145',
        size: fixture.plain.length,
      }),
    });
    assert.equal(res.fileSize, fixture.plain.length);
    assert.equal(res.stats.trickleEvictions, 0);
    assert.equal(manager.getStats().blocked, 0);
    assert.deepEqual(await fsp.readFile(destPath), fixture.plain);
  } finally {
    await manager.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
