'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');

const UploadManager = require('../lib/upload-manager');
const { UploadWorkerPool } = require('../lib/upload-worker-host');
const Throttle = require('../lib/throttle');
const {
  sha256,
  cleanUp,
  createDeferred,
  waitFor,
  createTempDir,
  writeRandomFile,
  startTlsServer,
  createLoopbackAgent,
  writeWorkerScript
} = require('./helpers/upload-loopback.cjs');

const API_KEY = 'cd_0123456789abcdef0123456789abcdef';
const CHUNK = 1024 * 1024;
const MODES = ['worker', 'inline'];

function loadUploaderWithPool(pool) {
  const uploaderPath = require.resolve('../lib/clouddrop-upload');
  const cached = require.cache[uploaderPath];
  const originalLoad = Module._load;
  delete require.cache[uploaderPath];
  Module._load = function mockedLoad(name, parent, isMain) {
    const actual = originalLoad.call(this, name, parent, isMain);
    if (name !== './upload-worker-host') return actual;
    return {
      ...actual,
      uploadStreamInWorker: options => pool.upload({ ...options, dispatcher: null }),
      createUploadWorkerSession: options => pool.createSession({ ...options, dispatcher: null })
    };
  };
  try {
    return require(uploaderPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[uploaderPath] = cached;
    else delete require.cache[uploaderPath];
  }
}

function loopbackWorkerPrelude(url) {
  return `
    const Module = require('node:module');
    const { Agent, buildConnector } = require(${JSON.stringify(require.resolve('undici'))});
    const connect = buildConnector({ rejectUnauthorized: false });
    class LoopbackAgent extends Agent {
      constructor(options) {
        super({ ...options, connect: (target, callback) => connect({ ...target, hostname: '127.0.0.1', port: ${new URL(url).port} }, callback) });
      }
    }
    const originalLoad = Module._load;
    Module._load = function mockedLoad(name, ...rest) {
      const actual = originalLoad.call(this, name, ...rest);
      return name === 'undici' ? { ...actual, Agent: LoopbackAgent } : actual;
    };
  `;
}

function fileFaultPrelude(faults) {
  return `
    const faults = ${JSON.stringify(faults)};
    const { promises } = require('node:fs');
    const originalOpen = promises.open;
    promises.open = async (file, ...rest) => {
      const fault = faults.find(entry => String(file).endsWith(entry.name));
      if (fault && fault.times > 0) {
        fault.times -= 1;
        throw Object.assign(new Error(fault.code + ': gesperrt, open ' + file), { code: fault.code, errno: -1, syscall: 'open', path: file });
      }
      return originalOpen(file, ...rest);
    };
  `;
}

async function createUploader(t, { url, dir, mode, prelude = '' }) {
  const state = { sleeps: 0, clock: 1000 };
  const options = {
    dispatcher: createLoopbackAgent(t, url),
    lease: false,
    now: () => state.clock,
    sleep: async ms => {
      state.sleeps += 1;
      state.clock += ms;
    }
  };
  if (mode === 'inline') {
    const ClouddropUploader = require('../lib/clouddrop-upload');
    return { uploader: new ClouddropUploader(API_KEY, options), state };
  }
  const workerPath = await writeWorkerScript(dir, loopbackWorkerPrelude(url) + prelude);
  const pool = new UploadWorkerPool({ maxWorkers: 1, workerPath, logger: () => {} });
  cleanUp(t, () => pool.shutdown());
  const ClouddropUploader = loadUploaderWithPool(pool);
  return { uploader: new ClouddropUploader(API_KEY, options), state, pool };
}

async function startCloud(t, { express = true, onChunk = null, onSimple = null } = {}) {
  const cloud = { inits: [], chunks: [], completed: [] };
  cloud.url = await startTlsServer(t, (req, res) => {
    const target = new URL(req.url, 'https://clouddrop.cc').pathname;
    const parts = [];
    let bytes = 0;
    const reply = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const chunkMatch = /\/upload\/(sess-\d+)\/chunk\/(\d+)$/.exec(target);
    const entry = chunkMatch
      ? {
        session: chunkMatch[1],
        index: Number(chunkMatch[2]),
        attempt: cloud.chunks.filter(item => item.session === chunkMatch[1] && item.index === Number(chunkMatch[2])).length + 1,
        announcedSha256: req.headers['x-chunk-sha256']
      }
      : { attempt: cloud.simple = (cloud.simple || 0) + 1 };
    if (chunkMatch) cloud.chunks.push(entry);
    const hook = chunkMatch ? onChunk : (target === '/api/cloud/upload' ? onSimple : null);
    req.on('error', () => {});
    req.on('data', part => {
      parts.push(part);
      bytes += part.length;
      if (hook) hook({ ...entry, phase: 'data', bytes, drop: () => req.socket.destroy() });
    });
    req.once('end', async () => {
      const body = Buffer.concat(parts);
      if (target === '/api/cloud/upload/init') {
        cloud.inits.push(JSON.parse(String(body)));
        const sessionId = `sess-${cloud.inits.length}`;
        reply(200, { sessionId, chunkSize: CHUNK, ...(express ? { uploadBaseUrl: 'https://express.clouddrop.cc', uploadTicket: 'ticket-1', jobId: `job-${cloud.inits.length}` } : {}) });
        return;
      }
      if (target.endsWith('/complete')) {
        cloud.completed.push(JSON.parse(String(body)));
        reply(200, { ok: true, fileId: 'datei-1' });
        return;
      }
      entry.body = body;
      const answer = hook ? await hook({ ...entry, phase: 'end', bytes, drop: () => req.socket.destroy() }) : null;
      if (answer === false) return;
      if (answer) {
        reply(answer.status, answer.payload);
        return;
      }
      reply(200, { ok: true, fileId: 'datei-1' });
    });
  });
  return cloud;
}

function sessionBody(cloud, session) {
  const stored = new Map();
  for (const chunk of cloud.chunks) {
    if (chunk.session === session && chunk.body) stored.set(chunk.index, chunk.body);
  }
  return Buffer.concat(Array.from(stored.keys()).sort((a, b) => a - b).map(index => stored.get(index)));
}

function runForModes(name, run) {
  for (const mode of MODES) test(`${name} (${mode})`, t => run(t, mode));
}

test.describe('Clouddrop sends files through the upload worker path', { concurrency: 4 }, () => {
  for (const kind of ['express', 'chunks', 'simple']) {
    runForModes(`Progress never goes back when a request is sent again, ${kind}`, async (t, mode) => {
      const dir = await createTempDir(t);
      const file = await writeRandomFile(dir, 'wiederholt.bin', 2 * CHUNK + 300_000);
      const progress = [];
      const highest = () => (progress.length > 0 ? progress.at(-1) : 0);
      let highestBeforeDrop = 0;
      let confirmedAt = 0;
      const total = kind === 'simple' ? 0 : CHUNK;
      const interrupt = async ({ attempt, index = 1, phase, bytes, drop }) => {
        if (index === 1 && attempt === 1 && phase === 'data' && bytes > 600_000 && highest() > total + 100_000) {
          highestBeforeDrop = Math.max(highestBeforeDrop, highest());
          drop();
        }
        const isLast = kind === 'simple' ? attempt === 2 : index === 2;
        if (phase === 'end' && isLast) {
          await waitFor(() => highest() === file.fileSize);
          confirmedAt = highest();
        }
        return null;
      };
      const cloud = await startCloud(t, { express: kind === 'express', onChunk: interrupt, onSimple: interrupt });
      const { uploader, state } = await createUploader(t, { url: cloud.url, dir, mode });
      const progressCb = (sent, size) => {
        assert.equal(size, file.fileSize);
        progress.push(sent);
      };
      const throttle = new Throttle(5_000_000);
      const result = kind === 'simple'
        ? await uploader._uploadSimple(file.filePath, 'wiederholt.bin', file.fileSize, progressCb, undefined, throttle)
        : await uploader._uploadChunked(file.filePath, 'wiederholt.bin', file.fileSize, progressCb, undefined, throttle);
      assert.ok(result);
      assert.equal(state.sleeps, 1);
      assert.ok(highestBeforeDrop > total);
      assert.equal(confirmedAt, file.fileSize);
      assert.equal(progress.at(-1), file.fileSize);
      const drops = progress.filter((sent, index) => index > 0 && sent < progress[index - 1]);
      assert.deepEqual(drops, []);
      if (kind !== 'simple') assert.equal(sha256(sessionBody(cloud, 'sess-1')), sha256(file.payload));
      if (kind === 'express') assert.equal(cloud.completed[0].clientSha256, sha256(file.payload));
    });
  }

  for (const kind of ['express', 'chunks', 'simple']) {
    test(`A file that cannot be opened fails at once with a readable message, ${kind}`, async (t) => {
      const dir = await createTempDir(t);
      const file = await writeRandomFile(dir, 'gesperrt.bin', CHUNK + 1000);
      const cloud = await startCloud(t, { express: kind === 'express' });
      const { uploader, state } = await createUploader(t, {
        url: cloud.url,
        dir,
        mode: 'worker',
        prelude: fileFaultPrelude([{ name: 'gesperrt.bin', code: 'EIO', times: 1000 }])
      });
      const upload = kind === 'simple'
        ? uploader._uploadSimple(file.filePath, 'gesperrt.bin', file.fileSize)
        : uploader._uploadChunked(file.filePath, 'gesperrt.bin', file.fileSize);
      await assert.rejects(upload, error => {
        assert.equal(error.code, 'EIO');
        assert.equal(error.message, 'Clouddrop: Datei nicht lesbar: gesperrt.bin (EIO)');
        assert.notEqual(error.transientNetwork, true);
        return true;
      });
      assert.equal(state.sleeps, 0);
    });
  }

  test('A file that is locked for a moment is opened again, a lasting lock ends the upload', async (t) => {
    const dir = await createTempDir(t);
    const brief = await writeRandomFile(dir, 'kurz.bin', CHUNK + 1000);
    const locked = await writeRandomFile(dir, 'dauerhaft.bin', CHUNK + 1000);
    const cloud = await startCloud(t);
    const { uploader, state } = await createUploader(t, {
      url: cloud.url,
      dir,
      mode: 'worker',
      prelude: fileFaultPrelude([{ name: 'kurz.bin', code: 'EBUSY', times: 2 }, { name: 'dauerhaft.bin', code: 'EACCES', times: 1000 }])
    });
    assert.equal((await uploader._uploadChunked(brief.filePath, 'kurz.bin', brief.fileSize)).clouddropJob.jobId, 'job-1');
    assert.equal(sha256(sessionBody(cloud, 'sess-1')), sha256(brief.payload));
    await assert.rejects(uploader._uploadChunked(locked.filePath, 'dauerhaft.bin', locked.fileSize), error => (
      error.code === 'EACCES' && error.message === 'Clouddrop: Datei nicht lesbar: dauerhaft.bin (EACCES)'
    ));
    assert.equal(state.sleeps, 0);
  });

  runForModes('A file changed between two attempts of a chunk is sent again from the start', async (t, mode) => {
    const dir = await createTempDir(t);
    const file = await writeRandomFile(dir, 'geaendert.bin', 2 * CHUNK + 1000);
    const changed = Buffer.from(file.payload);
    changed.fill(0x5a, CHUNK + 10, CHUNK + 5000);
    const cloud = await startCloud(t, {
      onChunk: async ({ session, index, attempt, phase, body, announcedSha256, drop }) => {
        if (phase !== 'end') return null;
        if (session === 'sess-1' && index === 1 && attempt === 1) {
          await fsp.writeFile(file.filePath, changed);
          drop();
          return false;
        }
        if (sha256(body) !== announcedSha256) return { status: 422, payload: { error: 'Prüfsumme falsch', code: 'CHUNK_HASH_MISMATCH' } };
        return null;
      }
    });
    const { uploader, state } = await createUploader(t, { url: cloud.url, dir, mode });
    await uploader._uploadChunked(file.filePath, 'geaendert.bin', file.fileSize);
    assert.deepEqual(cloud.inits.map(init => init.forceNew === true), [false, true]);
    assert.equal(sha256(sessionBody(cloud, 'sess-2')), sha256(changed));
    assert.equal(cloud.completed.at(-1).clientSha256, sha256(changed));
    assert.equal(state.sleeps, 2);
  });

  test('A file that changed its size between two attempts ends the attempt as a changed file', async (t) => {
    const dir = await createTempDir(t);
    const file = await writeRandomFile(dir, 'gewachsen.bin', 2 * CHUNK + 1000);
    const cloud = await startCloud(t, {
      onChunk: async ({ index, attempt, phase, body, announcedSha256, drop }) => {
        if (phase !== 'end') return null;
        if (index === 1 && attempt === 1) {
          await fsp.writeFile(file.filePath, Buffer.concat([Buffer.alloc(file.fileSize, 0x33), Buffer.alloc(500, 0x44)]));
          drop();
          return false;
        }
        if (sha256(body) !== announcedSha256) return { status: 422, payload: { error: 'Prüfsumme falsch', code: 'CHUNK_HASH_MISMATCH' } };
        return null;
      }
    });
    const { uploader } = await createUploader(t, { url: cloud.url, dir, mode: 'worker' });
    await assert.rejects(uploader._uploadChunked(file.filePath, 'gewachsen.bin', file.fileSize), error => {
      assert.equal(error.code, 'FILE_CHANGED_MID_UPLOAD');
      assert.equal(error.message, 'Clouddrop: Datei wurde während des Uploads verändert');
      assert.equal(new UploadManager({}, {})._isTransientNetworkError(error), false);
      return true;
    });
    assert.equal(cloud.inits.length, 1);
  });

  runForModes('A chunk damaged on the way is sent again without restarting the file', async (t, mode) => {
    const dir = await createTempDir(t);
    const file = await writeRandomFile(dir, 'heil.bin', 2 * CHUNK + 1000);
    const cloud = await startCloud(t, {
      onChunk: ({ index, attempt, phase }) => (
        phase === 'end' && index === 0 && attempt === 1
          ? { status: 422, payload: { error: 'Prüfsumme falsch', code: 'CHUNK_HASH_MISMATCH' } }
          : null
      )
    });
    const { uploader, state } = await createUploader(t, { url: cloud.url, dir, mode });
    await uploader._uploadChunked(file.filePath, 'heil.bin', file.fileSize);
    assert.equal(cloud.inits.length, 1);
    assert.equal(state.sleeps, 1);
    assert.deepEqual(cloud.chunks.map(chunk => chunk.index), [0, 0, 1, 2]);
    assert.equal(sha256(sessionBody(cloud, 'sess-1')), sha256(file.payload));
    assert.equal(cloud.completed[0].clientSha256, sha256(file.payload));
  });

  test('The next Express chunk is read from disk while the previous one is still being sent', async (t) => {
    const dir = await createTempDir(t);
    const file = await writeRandomFile(dir, 'voraus.bin', 3 * CHUNK + 1000);
    const readMarker = offset => path.join(dir, `gelesen-${offset}`);
    const readAhead = [];
    const cloud = await startCloud(t, {
      onChunk: async ({ index, phase }) => {
        if (phase !== 'end' || index === 3) return null;
        const next = readMarker((index + 1) * CHUNK);
        await waitFor(() => fs.existsSync(next), 1500).catch(() => {});
        readAhead.push(fs.existsSync(next));
        return null;
      }
    });
    const { uploader } = await createUploader(t, {
      url: cloud.url,
      dir,
      mode: 'worker',
      prelude: `
        const fs = require('node:fs');
        const originalOpen = fs.promises.open;
        fs.promises.open = async (...args) => {
          const handle = await originalOpen(...args);
          const originalRead = handle.read.bind(handle);
          handle.read = (buffer, offset, length, position) => {
            fs.writeFileSync(${JSON.stringify(readMarker(''))} + position, '');
            return originalRead(buffer, offset, length, position);
          };
          return handle;
        };
      `
    });
    await uploader._uploadChunked(file.filePath, 'voraus.bin', file.fileSize);
    assert.deepEqual(readAhead, [true, true, true]);
    assert.equal(sha256(sessionBody(cloud, 'sess-1')), sha256(file.payload));
    assert.equal(cloud.completed[0].clientSha256, sha256(file.payload));
  });
});

function createManager({ settings = {}, globalSettings = {}, accounts = 1 } = {}) {
  const pool = Array.from({ length: accounts }, (_, index) => ({ id: `cd-${index + 1}`, label: `Konto ${index + 1}`, authType: 'api', apiKey: API_KEY }));
  const manager = new UploadManager({ 'clouddrop.cc': { parallelCount: 1, retries: 0, ...settings } }, globalSettings, { 'clouddrop.cc': pool });
  const events = [];
  const summaries = [];
  manager.on('progress', event => events.push(event));
  manager.on('batch-done', summary => summaries.push(summary));
  const start = file => manager.startBatch([{
    jobId: 'job-1',
    hoster: 'clouddrop.cc',
    accountId: pool[0].id,
    accountLabel: pool[0].label,
    authType: 'api',
    apiKey: API_KEY,
    file
  }]);
  return { manager, events, summaries, start };
}

test('A slow confirmation of the last chunk never triggers the speed restart', async (t) => {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'bestaetigung.bin', 2 * CHUNK + 1000);
  const lastChunkArrived = createDeferred();
  const confirm = createDeferred();
  const cloud = await startCloud(t, {
    express: false,
    onChunk: async ({ index, phase }) => {
      if (phase !== 'end' || index !== 2) return null;
      lastChunkArrived.resolve();
      await confirm.promise;
      return null;
    }
  });
  const { uploader } = await createUploader(t, { url: cloud.url, dir, mode: 'inline' });
  const { manager, events, summaries, start } = createManager({ settings: { restartBelowKbs: 500 } });
  let attempts = 0;
  let reported = 0;
  manager._executeUpload = async (task, progressCb, signal, throttle) => {
    attempts += 1;
    const report = (sent, total) => {
      reported = sent;
      progressCb(sent, total);
    };
    return { file_code: await uploader._uploadChunked(task.file, 'bestaetigung.bin', file.fileSize, report, signal, throttle), download_url: 'https://clouddrop.cc/share/datei-1' };
  };
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const batch = start(file.filePath);
  await lastChunkArrived.promise;
  await waitFor(() => reported > 2 * CHUNK);
  for (let step = 0; step < 10; step += 1) {
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
  }
  confirm.resolve();
  await batch;
  assert.equal(attempts, 1);
  assert.equal(summaries[0].succeeded, 1);
  assert.ok(events.some(event => event.status === 'uploading' && event.progress === 1));
  assert.deepEqual(cloud.chunks.map(chunk => chunk.index), [0, 1, 2]);
});

test('Hoster and global speed limit together report the lower rate, on the first and on a rotated account', async (t) => {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'limits.bin', 10_000);
  const { manager, summaries, start } = createManager({
    settings: { maxSpeedKbs: 150 },
    globalSettings: { globalMaxSpeedKbs: 5000 },
    accounts: 2
  });
  const rates = [];
  manager._executeUpload = async (task, _progressCb, signal, throttle) => {
    rates.push([task.accountId, throttle.maxBps]);
    manager.globalThrottle.updateRate(100_000);
    rates.push([task.accountId, throttle.maxBps]);
    manager.globalThrottle.updateRate(0);
    rates.push([task.accountId, throttle.maxBps]);
    await throttle.consume(1000, signal);
    if (task.accountId === 'cd-1') throw Object.assign(new Error('Speicher voll'), { storageFull: true, accountError: true });
    return { file_code: 'datei-1', download_url: 'https://clouddrop.cc/share/datei-1' };
  };
  await start(file.filePath);
  assert.equal(summaries[0].succeeded, 1);
  assert.deepEqual(rates, ['cd-1', 'cd-2'].flatMap(id => [[id, 150_000], [id, 100_000], [id, 150_000]]));
});

test('A file restart never shows a negative speed, on the first and on a rotated account', async (t) => {
  const dir = await createTempDir(t);
  const file = await writeRandomFile(dir, 'neustart.bin', 10_000);
  const { manager, events, summaries, start } = createManager({ accounts: 2 });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  manager._executeUpload = async (task, progressCb) => {
    for (const sent of [4000, 9000, 1000, 6000]) {
      t.mock.timers.tick(1100);
      progressCb(sent, file.fileSize);
    }
    if (task.accountId === 'cd-1') throw Object.assign(new Error('Speicher voll'), { storageFull: true, accountError: true });
    return { file_code: 'datei-1', download_url: 'https://clouddrop.cc/share/datei-1' };
  };
  await start(file.filePath);
  assert.equal(summaries[0].succeeded, 1);
  for (const accountId of ['cd-1', 'cd-2']) {
    const uploading = events.filter(event => event.accountId === accountId && event.status === 'uploading');
    assert.deepEqual(uploading.map(event => event.bytesUploaded), [4000, 9000, 1000, 6000]);
    assert.ok(uploading.every(event => event.speedKbs >= 0 && event.remaining >= 0));
    assert.equal(uploading[2].speedKbs, 0);
    assert.equal(uploading[3].speedKbs, 5);
  }
});
