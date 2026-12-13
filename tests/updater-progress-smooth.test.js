const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');

function loadUpdaterWithMockedElectron(tempDir) {
  const updaterPath = require.resolve('../lib/updater');
  const originalLoad = Module._load;
  delete require.cache[updaterPath];
  Module._load = function mockedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getVersion: () => '2.11.2',
          getPath: () => tempDir
        }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(updaterPath);
  } finally {
    Module._load = originalLoad;
  }
}

function buildFakeInstallerPayload(size) {
  const payload = Buffer.alloc(size);
  payload[0] = 0x4d;
  payload[1] = 0x5a;
  for (let i = 2; i < size; i += 1) {
    payload[i] = (i * 31) & 0xff;
  }
  const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
  return { payload, sha512 };
}

function buildLatestYml({ version, assetName, size, sha512 }) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${assetName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${assetName}`,
    `sha512: ${sha512}`,
    ''
  ].join('\n');
}

test('prepareUpdate emits smooth monotonic progress, suppresses sub-500ms burst ETA, reports retrying stage, and keeps verifying at 100%', async () => {
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mhu-updater-smooth-'));
  const totalBytes = 180_000;
  const { payload, sha512 } = buildFakeInstallerPayload(totalBytes);
  const assetName = 'Multi-Hoster-Upload-Setup-2.11.3.exe';
  const latestYml = buildLatestYml({ version: '2.11.3', assetName, size: totalBytes, sha512 });

  let downloadRequests = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/latest.yml') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(latestYml);
      return;
    }

    if (req.url === `/${assetName}`) {
      downloadRequests += 1;
      const currentRequest = downloadRequests;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(totalBytes)
      });

      if (currentRequest === 1) {
        let offset = 0;
        const failAtBytes = 42_000;
        while (offset < failAtBytes && !res.destroyed) {
          const end = Math.min(failAtBytes, offset + 7_000);
          res.write(payload.subarray(offset, end));
          offset = end;
          await delay(55);
        }
        res.destroy();
        return;
      }

      const burstBytes = 42_000;
      res.write(payload.subarray(0, burstBytes));
      let offset = burstBytes;
      while (offset < totalBytes && !res.destroyed) {
        await delay(60);
        const end = Math.min(totalBytes, offset + 7_500);
        res.write(payload.subarray(offset, end));
        offset = end;
      }
      if (!res.destroyed) res.end();
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const updater = loadUpdaterWithMockedElectron(tempRoot);

  const events = [];
  const attemptStartTimes = new Map();

  try {
    const prepared = await updater.prepareUpdate(
      (progress) => {
        const timestamp = Date.now();
        if (progress.stage === 'downloading' && !attemptStartTimes.has(progress.attempt)) {
          attemptStartTimes.set(progress.attempt, timestamp);
        }
        events.push({ ...progress, observedAt: timestamp });
      },
      {
        tempDir: tempRoot,
        retryDelayMs: 40,
        checkResult: {
          available: true,
          remoteVersion: '2.11.3',
          transportTag: 'v2.11.3',
          assetName,
          assetSize: totalBytes,
          assetUrl: `${baseUrl}/${assetName}`,
          latestYmlUrl: `${baseUrl}/latest.yml`
        }
      }
    );

    assert.equal(downloadRequests, 2);
    assert.equal(prepared.size, totalBytes);
    assert.equal(prepared.sha512, sha512);
    assert.equal(prepared.sha512Verified, true);

    const retryIndex = events.findIndex(item => item.stage === 'retrying');
    assert.ok(retryIndex > 0, 'retrying stage must be emitted');
    const retryEvent = events[retryIndex];
    assert.equal(retryEvent.attempt, 2);
    assert.equal(retryEvent.maxAttempts, 3);
    assert.equal(retryEvent.percent, 0);
    assert.equal(retryEvent.downloadedBytes, 0);
    assert.equal(retryEvent.totalBytes, totalBytes);
    assert.equal(retryEvent.bytesDownloaded, 0);
    assert.equal(retryEvent.bytesTotal, totalBytes);

    const attempt1Downloads = events.filter(item => item.stage === 'downloading' && item.attempt === 1);
    const attempt2Downloads = events.filter(item => item.stage === 'downloading' && item.attempt === 2);
    assert.ok(attempt1Downloads.length >= 2);
    assert.ok(attempt2Downloads.length >= 6);

    const firstAttempt2Index = events.findIndex(item => item.stage === 'downloading' && item.attempt === 2);
    assert.ok(retryIndex < firstAttempt2Index, 'retrying must precede attempt 2 download start');
    assert.equal(attempt1Downloads[0].percent, 0);
    assert.equal(attempt2Downloads[0].percent, 0);
    assert.equal(attempt2Downloads[attempt2Downloads.length - 1].percent, 100);
    assert.equal(attempt2Downloads[attempt2Downloads.length - 1].downloadedBytes, totalBytes);

    for (const attemptList of [attempt1Downloads, attempt2Downloads]) {
      for (let i = 1; i < attemptList.length; i += 1) {
        assert.ok(
          attemptList[i].percent >= attemptList[i - 1].percent,
          `progress must be monotonically non-decreasing (${attemptList[i - 1].percent} -> ${attemptList[i].percent})`
        );
      }
    }

    const hasFractionalPercent = attempt2Downloads.some(
      item => item.percent > 0 && item.percent < 100 && !Number.isInteger(item.percent)
    );
    assert.ok(hasFractionalPercent, 'expected fractional float progress values during chunked download');

    const attempt2Start = attemptStartTimes.get(2);
    const earlyAttempt2 = attempt2Downloads.filter(item => (item.observedAt - attempt2Start) < 450);
    assert.ok(earlyAttempt2.length >= 2, 'expected sub-500ms progress events in attempt 2');
    for (const item of earlyAttempt2) {
      assert.equal(item.etaSeconds, null, `expected null ETA before 500ms, got ${item.etaSeconds}`);
    }

    const lateAttempt2 = attempt2Downloads.filter(
      item => (item.observedAt - attempt2Start) >= 550 && item.downloadedBytes < totalBytes
    );
    assert.ok(lateAttempt2.length >= 2, 'expected post-500ms progress events in attempt 2');
    for (const item of lateAttempt2) {
      assert.ok(item.bytesPerSecond > 0 && item.bytesPerSecond < 500_000, `unexpected speed spike: ${item.bytesPerSecond}`);
      assert.ok(Number.isInteger(item.etaSeconds) && item.etaSeconds >= 1 && item.etaSeconds <= 10, `unstable ETA: ${item.etaSeconds}`);
    }

    const verifyingIndex = events.findIndex(item => item.stage === 'verifying');
    const preparedIndex = events.findIndex(item => item.stage === 'prepared');
    assert.ok(verifyingIndex > firstAttempt2Index);
    assert.ok(preparedIndex > verifyingIndex);

    const verifyingEvent = events[verifyingIndex];
    assert.equal(verifyingEvent.percent, 100);
    assert.equal(verifyingEvent.downloadedBytes, totalBytes);
    assert.equal(verifyingEvent.totalBytes, totalBytes);
    assert.equal(verifyingEvent.bytesDownloaded, totalBytes);
    assert.equal(verifyingEvent.bytesTotal, totalBytes);

    const preparedEvent = events[preparedIndex];
    assert.equal(preparedEvent.percent, 100);
    assert.equal(preparedEvent.downloadedBytes, totalBytes);
    assert.equal(preparedEvent.totalBytes, totalBytes);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
});

test('prepareUpdate throttles emissions to >=50ms, ignores initial 250ms burst in EMA speed, and guarantees 100% completion emit', async () => {
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mhu-updater-clock-'));
  const totalBytes = 250_000;
  const { payload, sha512 } = buildFakeInstallerPayload(totalBytes);
  const assetName = 'Multi-Hoster-Upload-Setup-2.11.4.exe';
  const latestYml = buildLatestYml({ version: '2.11.4', assetName, size: totalBytes, sha512 });

  const schedule = [
    { deltaMs: 5, size: 100_000 },
    { deltaMs: 10, size: 5_000 },
    { deltaMs: 15, size: 5_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 50, size: 10_000 },
    { deltaMs: 10, size: 10_000 }
  ];

  let fakeNow = 10_000;
  const mockFetch = async (url) => {
    if (url.endsWith('/latest.yml')) {
      return { ok: true, status: 200, text: async () => latestYml };
    }
    let idx = 0;
    let offset = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (idx >= schedule.length) return { done: true, value: undefined };
              const step = schedule[idx];
              idx += 1;
              fakeNow += step.deltaMs;
              const chunk = payload.subarray(offset, offset + step.size);
              offset += step.size;
              return { done: false, value: chunk };
            },
            releaseLock() {}
          };
        }
      }
    };
  };

  const updater = loadUpdaterWithMockedElectron(tempRoot);
  const events = [];

  try {
    await updater.prepareUpdate(
      (progress) => {
        events.push({ ...progress, clock: fakeNow });
      },
      {
        tempDir: tempRoot,
        fetchImpl: mockFetch,
        now: () => fakeNow,
        checkResult: {
          available: true,
          remoteVersion: '2.11.4',
          transportTag: 'v2.11.4',
          assetName,
          assetSize: totalBytes,
          assetUrl: `https://example.invalid/${assetName}`,
          latestYmlUrl: 'https://example.invalid/latest.yml'
        }
      }
    );

    const downloads = events.filter(item => item.stage === 'downloading');
    assert.equal(downloads[0].percent, 0);
    assert.equal(downloads[downloads.length - 1].percent, 100);

    for (let i = 1; i < downloads.length - 1; i += 1) {
      const gap = downloads[i].clock - downloads[i - 1].clock;
      assert.ok(gap >= 50, `expected >=50ms throttle gap, got ${gap}ms`);
    }

    const sub500 = downloads.filter(item => (item.clock - 10_000) < 500);
    assert.ok(sub500.length >= 2);
    for (const item of sub500) {
      assert.equal(item.etaSeconds, null);
    }

    const post500 = downloads.filter(item => (item.clock - 10_000) >= 500 && item.downloadedBytes < totalBytes);
    assert.ok(post500.length >= 2);
    for (const item of post500) {
      assert.ok(
        item.bytesPerSecond >= 160_000 && item.bytesPerSecond <= 260_000,
        `expected steady ~200KB/s without burst inflation, got ${item.bytesPerSecond}`
      );
      assert.ok(Number.isInteger(item.etaSeconds) && item.etaSeconds >= 1 && item.etaSeconds <= 2);
    }

    assert.equal(downloads[downloads.length - 1].clock - downloads[downloads.length - 2].clock, 10);
    assert.equal(downloads[downloads.length - 1].etaSeconds, 0);
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
});
