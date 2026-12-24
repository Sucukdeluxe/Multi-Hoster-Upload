'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { Agent } = require('undici');

const {
  UploadWorkerPool,
  uploadStreamInWorker,
  shutdownUploadWorkerPool,
  getUploadWorkerPoolStats,
  setUploadDiskReadLimit
} = require('../lib/upload-worker-host');
const Throttle = require('../lib/throttle');
const {
  wait,
  sha256,
  cleanUp,
  createDeferred,
  waitFor,
  settlesWithin,
  createTempDir,
  writeRandomFile,
  startServer,
  startTlsServer,
  startRawServer,
  answerAfterRequest,
  multipartFraming,
  multipartOptions,
  rawOptions,
  writeWorkerScript,
  hangingReadWorker
} = require('./helpers/upload-loopback.cjs');

const MIB = 1024 * 1024;
const SOCKET_BUFFER = 256 * 1024;

function createPool(t, options) {
  const pool = new UploadWorkerPool(options);
  cleanUp(t, () => pool.shutdown());
  return pool;
}

const CRASH_ON_REQUEST = `
  const { parentPort } = require('node:worker_threads');
  parentPort.on('message', message => {
    if (message.type === 'upload' && message.spec.url.endsWith('/crash')) process.exit(7);
  });
`;

const SLOW_READER_CASES = [
  { limitKbs: 900, serverKbs: 400, throttleSliceBytes: 112_500 },
  { limitKbs: 1500, serverKbs: 700, throttleSliceBytes: 187_500 }
];

async function runSlowReaderUpload(t, { kind, limitKbs, serverKbs, throttleSliceBytes }) {
  const file = await writeRandomFile(await createTempDir(t), 'slow-reader.bin', 6 * MIB + 4321);
  const throttle = new Throttle(limitKbs * 1000);
  const slowBytes = 2 * MIB + 512 * 1024;
  const received = [];

  const url = await startTlsServer(t, (req, res) => {
    const startedAt = Date.now();
    let total = 0;
    req.on('data', chunk => {
      received.push(chunk);
      total += chunk.length;
      if (total >= slowBytes) {
        throttle.updateRate(0);
        return;
      }
      const delayMs = startedAt + total / serverKbs - Date.now();
      if (delayMs > 1) {
        req.pause();
        setTimeout(() => req.resume(), delayMs);
      }
    });
    req.once('end', () => res.end('{}'));
  });

  const pool = createPool(t, { maxWorkers: 1 });
  if (kind === 'multipart') {
    const { preamble, epilogue } = multipartFraming(path.basename(file.filePath));
    const result = await pool.upload({ ...multipartOptions(url, file), throttle, throttleSliceBytes, rejectUnauthorized: false });
    assert.equal(result.statusCode, 200);
    const body = Buffer.concat(received);
    assert.equal(body.length, preamble.length + file.fileSize + epilogue.length);
    assert.equal(sha256(body.subarray(preamble.length, preamble.length + file.fileSize)), sha256(file.payload));
    return;
  }
  const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize });
  try {
    const rangeOffset = 1000;
    const rangeLength = file.fileSize - rangeOffset;
    const result = await session.uploadChunk({
      url,
      method: 'PUT',
      rangeOffset,
      rangeLength,
      headers: { 'Content-Length': String(rangeLength) },
      throttle,
      throttleSliceBytes,
      rejectUnauthorized: false
    });
    assert.equal(result.statusCode, 200);
    assert.equal(sha256(Buffer.concat(received)), sha256(file.payload.subarray(rangeOffset)));
  } finally {
    await session.close();
  }
}

function createSlowSocketAgent({ contentLength, delayMs = 0, bytesPerMs = Infinity, received, writes = [] }) {
  return new Agent({
    connect: (_options, callback) => {
      let headerSeen = false;
      let total = 0;
      const socket = new Duplex({
        writableHighWaterMark: SOCKET_BUFFER,
        read() {},
        write(chunk, _encoding, done) {
          if (headerSeen) writes.push({ bytes: chunk.length, memoryBytes: chunk.buffer.byteLength });
          setTimeout(() => {
            if (headerSeen) {
              received.push(Buffer.from(chunk));
              total += chunk.length;
              if (total === contentLength) socket.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
            }
            headerSeen = true;
            done();
          }, delayMs + chunk.length / bytesPerMs);
        }
      });
      setImmediate(callback, null, socket);
    }
  });
}

function startCountingServer(t) {
  const received = new Map();
  return startServer(t, (req, res) => {
    const parts = [];
    req.on('data', chunk => parts.push(chunk));
    req.once('end', () => {
      received.set(req.url, Buffer.concat(parts));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ sha256: sha256(Buffer.concat(parts)) }));
    });
  }).then(url => ({ url, received }));
}

test.describe('Uploads through the worker pool', { concurrency: 4 }, () => {
  test('A speed limit above the server speed never changes the uploaded bytes', { concurrency: true }, async (t) => {
    await Promise.all(['multipart', 'session range'].flatMap(kind => SLOW_READER_CASES.map(options =>
      t.test(`${kind}: limit ${options.limitKbs} KB/s, server ${options.serverKbs} KB/s`, subtest => (
        runSlowReaderUpload(subtest, { kind, ...options })
      ))
    )));
  });

  for (const kind of ['multipart', 'session range']) {
    for (const { throttleSliceBytes } of SLOW_READER_CASES) {
      test(`Slices waiting in the socket are never overwritten (${kind}, ${throttleSliceBytes} bytes)`, async (t) => {
        const file = await writeRandomFile(await createTempDir(t), 'queued.bin', 6 * MIB + 4321);
        const pool = createPool(t, { maxWorkers: 1 });
        const throttle = { consume: async () => {} };
        const received = [];
        const writes = [];
        const options = kind === 'multipart'
          ? multipartOptions('http://127.0.0.1:1/upload', file)
          : { url: 'http://127.0.0.1:1/upload', method: 'PUT', rangeOffset: 1000, rangeLength: file.fileSize - 1000, headers: { 'Content-Length': String(file.fileSize - 1000) } };
        const dispatcher = createSlowSocketAgent({ contentLength: Number(options.headers['Content-Length']), delayMs: 15, received, writes });
        cleanUp(t, () => dispatcher.destroy());
        const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize, dispatcher });
        try {
          const result = kind === 'multipart'
            ? await pool.upload({ ...options, throttle, throttleSliceBytes, dispatcher })
            : await session.uploadChunk({ ...options, throttle, throttleSliceBytes });
          assert.equal(result.statusCode, 200);
        } finally {
          await session.close();
        }
        const body = Buffer.concat(received);
        const { preamble } = multipartFraming('queued.bin');
        const sent = kind === 'multipart' ? body.subarray(preamble.length, preamble.length + file.fileSize) : body;
        const expected = kind === 'multipart' ? file.payload : file.payload.subarray(1000);
        assert.equal(sha256(sent), sha256(expected));
        const shortWrites = writes.filter(({ bytes }) => bytes < SOCKET_BUFFER);
        assert.ok(shortWrites.length > 0);
        assert.ok(shortWrites.every(({ memoryBytes }) => memoryBytes <= SOCKET_BUFFER));
      });
    }
  }

  for (const [label, throttle] of [['without a limit', null], ['with a limit of unknown rate', { consume: async () => {} }]]) {
    test(`A session range on a slow line never sends more than 256 KB between two signs of life (${label})`, async (t) => {
      const file = await writeRandomFile(await createTempDir(t), 'slow-line.bin', 4 * MIB + 4321);
      const pool = createPool(t, { maxWorkers: 1 });
      const received = [];
      const writes = [];
      const rangeOffset = 1000;
      const rangeLength = file.fileSize - rangeOffset;
      const dispatcher = createSlowSocketAgent({ contentLength: rangeLength, bytesPerMs: 2500, received, writes });
      cleanUp(t, () => dispatcher.destroy());
      const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize, dispatcher });
      cleanUp(t, () => session.close());
      const result = await session.uploadChunk({
        url: 'http://127.0.0.1:1/chunk',
        method: 'PUT',
        rangeOffset,
        rangeLength,
        headers: { 'Content-Length': String(rangeLength) },
        stallTimeoutMs: 600,
        throttle
      });
      assert.equal(result.statusCode, 200);
      assert.equal(Math.max(...writes.map(({ bytes }) => bytes)), SOCKET_BUFFER);
      assert.equal(sha256(Buffer.concat(received)), sha256(file.payload.subarray(rangeOffset)));
    });
  }

  for (const inline of [false, true]) {
    const label = inline ? 'inline' : 'worker';

    test(`A cut-off redirect body keeps status and target when the caller only needs the redirect (${label})`, async (t) => {
      const file = await writeRandomFile(await createTempDir(t), 'redirect.bin', 200_000);
      const url = await startRawServer(t, socket => answerAfterRequest(socket, client => {
        client.write('HTTP/1.1 302 Found\r\nLocation: /fertig?fn=abc\r\nContent-Length: 500\r\n\r\n<html>');
        setTimeout(() => client.destroy(), 40);
      }));
      const pool = createPool(t, { maxWorkers: 1 });

      const result = await pool.upload({ ...multipartOptions(url, file), inline, ignoreRedirectBodyError: true });
      assert.equal(result.statusCode, 302);
      assert.equal(result.headers.location, '/fertig?fn=abc');
      assert.equal(result.bodyText, '');
      assert.equal(result.bodyTransmitted, true);

      await assert.rejects(pool.upload({ ...multipartOptions(url, file), inline }), error => error.phase === 'response-body');
    });

    test(`A stalled redirect body keeps status and target, an abort still wins (${label})`, async (t) => {
      const file = await writeRandomFile(await createTempDir(t), 'redirect.bin', 1000);
      const url = await startRawServer(t, socket => answerAfterRequest(socket, client => {
        client.write('HTTP/1.1 302 Found\r\nLocation: /fertig\r\nContent-Length: 500\r\n\r\n<html>');
      }));
      const pool = createPool(t, { maxWorkers: 1 });
      const options = { ...multipartOptions(url, file), inline, ignoreRedirectBodyError: true, keepStallTimerForResponse: true };

      const result = await pool.upload({ ...options, stallTimeoutMs: 1500 });
      assert.equal(result.statusCode, 302);
      assert.equal(result.headers.location, '/fertig');

      const controller = new AbortController();
      const aborted = pool.upload({ ...options, stallTimeoutMs: 20_000, signal: controller.signal });
      setTimeout(() => controller.abort(), 250);
      await assert.rejects(aborted, error => error.name === 'AbortError');
    });

    test(`An early error answer survives when its body arrives later (${label})`, async (t) => {
      const file = await writeRandomFile(await createTempDir(t), 'early.bin', 3 * MIB);
      const url = await startServer(t, (req, res) => {
        req.once('data', () => {
          req.resume();
          if (req.url === '/login') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.flushHeaders();
            setTimeout(() => res.end('{"error":"Konto gesperrt"}'), 80);
            return;
          }
          res.writeHead(500, { 'Content-Type': 'text/html' });
          res.end('<p>Serverfehler</p>'.padEnd(600 * 1024, 'x'));
        });
      });
      const pool = createPool(t, { maxWorkers: 1 });
      const options = target => ({ ...multipartOptions(`${url}${target}`, file), inline, throttle: new Throttle(3_000_000) });

      const unauthorized = await pool.upload(options('/login'));
      assert.equal(unauthorized.statusCode, 401);
      assert.deepEqual(JSON.parse(unauthorized.bodyText), { error: 'Konto gesperrt' });
      assert.equal(unauthorized.bodyTransmitted, false);
      assert.ok(unauthorized.bytesSent < file.fileSize);

      const failed = await pool.upload(options('/broken'));
      assert.equal(failed.statusCode, 500);
      assert.match(failed.bodyText, /^<p>Serverfehler<\/p>/);
      assert.equal(failed.bodyText.length, 256 * 1024);
    });

    test(`An error status is kept when its body never arrives, a success without a body is not accepted (${label})`, async (t) => {
      const file = await writeRandomFile(await createTempDir(t), 'withheld.bin', 2 * MIB);
      const url = await startServer(t, (req, res) => {
        req.once('data', () => {
          req.resume();
          res.writeHead(Number(req.url.slice(1)), { 'Content-Type': 'application/json', 'Content-Length': '20' });
          res.flushHeaders();
        });
      });
      const pool = createPool(t, { maxWorkers: 1 });
      const options = status => ({
        ...multipartOptions(`${url}/${status}`, file),
        inline,
        throttle: new Throttle(1_000_000),
        responseBodyTimeoutMs: 400,
        responseBodyTimeoutMessage: 'Antwort Zeitüberschreitung'
      });

      const rejected = await pool.upload(options(413));
      assert.equal(rejected.statusCode, 413);
      assert.equal(rejected.bodyText, '');
      assert.equal(rejected.bodyTransmitted, false);

      await assert.rejects(pool.upload(options(200)), error => (
        error.code === 'RESPONSE_BODY_TIMEOUT' && error.message === 'Antwort Zeitüberschreitung' && error.transientNetwork === true
      ));

      const controller = new AbortController();
      const aborted = pool.upload({ ...options(413), responseBodyTimeoutMs: 20_000, signal: controller.signal });
      setTimeout(() => controller.abort(), 200);
      await assert.rejects(aborted, error => error.name === 'AbortError');
    });
  }

  test('An abort that hangs in a read spares every other upload and session on the same worker', async (t) => {
    const dir = await createTempDir(t);
    const hanging = await hangingReadWorker(t, dir);
    const { url } = await startCountingServer(t);
    const messages = [];
    const pool = createPool(t, { maxWorkers: 1, workerPath: hanging.workerPath, logger: message => messages.push(message) });

    const hung = await writeRandomFile(dir, 'hang.bin', 300_000);
    const healthy = await writeRandomFile(dir, 'healthy.bin', 5 * MIB);
    const chunked = await writeRandomFile(dir, 'chunked.bin', 300_000);
    const slow = () => new Throttle(900_000);

    const session = pool.createSession({ filePath: chunked.filePath, fileSize: chunked.fileSize, enableFileHash: true });
    const chunk = (index) => session.uploadChunk({
      url: `${url}/chunk/${index}`,
      method: 'PUT',
      rangeOffset: index * 150_000,
      rangeLength: 150_000,
      computeChunkSha256: true,
      updateFileHash: true,
      headers: { 'Content-Length': '150000' }
    });
    assert.equal((await chunk(0)).statusCode, 200);

    const controller = new AbortController();
    const aborted = pool.upload({ ...rawOptions(`${url}/hang`, hung), signal: controller.signal });
    const neighbours = [pool.upload({ ...rawOptions(`${url}/a`, healthy), throttle: slow() }), pool.upload({ ...rawOptions(`${url}/b`, healthy), throttle: slow() })];
    await hanging.waitUntilHanging();
    const firstWorker = Array.from(pool.slots)[0].worker;
    let firstWorkerExited = false;
    firstWorker.once('exit', () => { firstWorkerExited = true; });
    controller.abort();

    const outcome = await settlesWithin(aborted, 5000);
    assert.equal(outcome.error?.name, 'AbortError');
    assert.equal(pool.getStats().draining, 1);
    assert.equal(messages.filter(message => message.includes('bestätigt einen Abbruch nicht')).length, 1);

    const replacement = await pool.upload(rawOptions(`${url}/replacement`, healthy));
    assert.equal(replacement.statusCode, 200);
    assert.equal(pool.getStats().workers, 2);
    assert.equal(firstWorkerExited, false);

    for (const result of await Promise.all(neighbours)) {
      assert.equal(JSON.parse(result.bodyText).sha256, sha256(healthy.payload));
    }
    assert.equal((await chunk(1)).statusCode, 200);
    assert.equal(await session.finalizeHash(chunked.fileSize), sha256(chunked.payload));
    assert.equal(pool.getStats().draining, 1);

    await session.close();
    assert.equal(pool.getStats().draining, 0);
    assert.equal(pool.getStats().workers, 1);
    await hanging.release();
    await waitFor(() => firstWorkerExited);
  });

  test('A session whose read hangs settles quickly on abort and close while neighbours finish', async (t) => {
    const dir = await createTempDir(t);
    const hanging = await hangingReadWorker(t, dir);
    const { url } = await startCountingServer(t);
    const pool = createPool(t, { maxWorkers: 1, workerPath: hanging.workerPath });

    const hung = await writeRandomFile(dir, 'hang.bin', 300_000);
    const healthy = await writeRandomFile(dir, 'healthy.bin', 6 * MIB);
    const neighbour = pool.upload({ ...rawOptions(`${url}/a`, healthy), throttle: new Throttle(900_000) });
    const session = pool.createSession({ filePath: hung.filePath, fileSize: hung.fileSize });
    const controller = new AbortController();
    const chunk = session.uploadChunk({
      url: `${url}/chunk`,
      method: 'PUT',
      rangeOffset: 0,
      rangeLength: hung.fileSize,
      computeChunkSha256: true,
      headers: { 'Content-Length': String(hung.fileSize) },
      signal: controller.signal
    });
    await hanging.waitUntilHanging();
    controller.abort();
    assert.equal((await settlesWithin(chunk, 5000)).error?.name, 'AbortError');

    const closed = await settlesWithin(session.close(), 5000);
    assert.equal(closed.timedOut, undefined);
    assert.ok(closed.elapsedMs < 2500, `close() dauerte ${closed.elapsedMs} ms`);
    assert.equal(pool.getStats().slots[0].readLimit, pool.perWorkerReadLimit + 1);

    const result = await neighbour;
    assert.equal(JSON.parse(result.bodyText).sha256, sha256(healthy.payload));
    assert.equal(pool.getStats().workers, 0);
  });

  test('A read-ahead that hangs neither blocks the session nor the read permits of its worker', async (t) => {
    const dir = await createTempDir(t);
    const hanging = await hangingReadWorker(t, dir, { fromOffset: 150_000 });
    const { url } = await startCountingServer(t);
    const messages = [];
    const pool = createPool(t, { maxWorkers: 1, totalReadLimit: 1, workerPath: hanging.workerPath, logger: message => messages.push(message) });

    const hung = await writeRandomFile(dir, 'hang.bin', 300_000);
    const healthy = await writeRandomFile(dir, 'healthy.bin', 3 * MIB);
    const session = pool.createSession({ filePath: hung.filePath, fileSize: hung.fileSize, enableFileHash: true });
    const reply = await session.uploadChunk({
      url: `${url}/chunk`,
      method: 'PUT',
      rangeOffset: 0,
      rangeLength: 150_000,
      prefetchLength: 150_000,
      computeChunkSha256: true,
      updateFileHash: true,
      headers: { 'Content-Length': '150000' }
    });
    assert.equal(reply.chunkSha256, sha256(hung.payload.subarray(0, 150_000)));
    await hanging.waitUntilHanging();
    const neighbour = pool.upload(rawOptions(`${url}/a`, healthy));

    const closed = await settlesWithin(session.close(), 5000);
    assert.equal(closed.timedOut, undefined);
    assert.ok(closed.elapsedMs < 2500, `close() dauerte ${closed.elapsedMs} ms`);
    const outcome = await settlesWithin(neighbour, 5000);
    assert.equal(JSON.parse(outcome.value.bodyText).sha256, sha256(healthy.payload));
    assert.equal(pool.getStats().workers, 0);
    assert.deepEqual(messages, ['Upload-Worker bestätigt einen Abbruch nicht - er wird ersetzt, dort noch laufende Uploads: 1']);
  });

  test('Closing a session on a slow disk does not cost its worker', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const workerPath = await writeWorkerScript(dir, `
      const { promises } = require('node:fs');
      const originalOpen = promises.open;
      promises.open = async (...args) => {
        const handle = await originalOpen(...args);
        const originalRead = handle.read.bind(handle);
        handle.read = async (buffer, offset, length, position) => {
          await new Promise(resolve => setTimeout(resolve, length / 8000));
          return originalRead(buffer, offset, length, position);
        };
        return handle;
      };
    `);
    const messages = [];
    const pool = createPool(t, { maxWorkers: 1, workerPath, logger: message => messages.push(message) });
    const file = await writeRandomFile(dir, 'slow-disk.bin', 16 * MIB + 50_000);
    const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize });
    const first = await session.uploadChunk({
      url: `${url}/chunk`,
      method: 'PUT',
      rangeOffset: 0,
      rangeLength: 50_000,
      prefetchLength: 16 * MIB,
      computeChunkSha256: true,
      headers: { 'Content-Length': '50000' }
    });
    assert.equal(first.chunkSha256, sha256(file.payload.subarray(0, 50_000)));
    await waitFor(() => pool.getStats().activeReads === 1);
    await session.close();
    assert.deepEqual(messages, []);
    assert.equal(pool.getStats().draining, 0);
    assert.equal(pool.getStats().workers, 1);
    await waitFor(() => pool.getStats().activeReads === 0);
  });

  test('More than 64 uploads to one server run at the same time on one worker', async (t) => {
    const file = await writeRandomFile(await createTempDir(t), 'tiny.bin', 1000);
    const waiting = [];
    const url = await startServer(t, (req, res) => {
      req.resume();
      waiting.push(res);
      if (waiting.length === 70) for (const response of waiting) response.end('{}');
    });
    const pool = createPool(t, { maxWorkers: 1 });
    const uploads = Array.from({ length: 70 }, () => pool.upload(rawOptions(url, file)));
    const outcome = await settlesWithin(Promise.all(uploads), 3000);
    assert.equal(waiting.length, 70);
    assert.ok(outcome.value.every(result => result.statusCode === 200));
  });

  test('Workers that keep crashing hand new uploads to the main process, a finished upload in between resets the count', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const workerPath = await writeWorkerScript(dir, CRASH_ON_REQUEST);
    const messages = [];
    const pool = createPool(t, { maxWorkers: 1, workerPath, logger: message => messages.push(message) });
    const file = await writeRandomFile(dir, 'crash.bin', 1000);
    const crash = async times => {
      for (let index = 0; index < times; index += 1) {
        await assert.rejects(pool.upload(rawOptions(`${url}/crash`, file)), error => error.code === 'UPLOAD_WORKER_CRASHED');
      }
    };
    const upload = async () => assert.equal((await pool.upload(rawOptions(`${url}/ok`, file))).statusCode, 200);

    await crash(2);
    await upload();
    assert.equal(pool.size, 1);
    await crash(2);
    await upload();
    assert.equal(pool.size, 1);
    assert.equal(messages.length, 4);

    await crash(3);
    await upload();
    assert.equal(pool.size, 0);
    assert.equal(messages.length, 8);
    assert.equal(messages.at(-1), 'Upload-Worker stürzen wiederholt ab - Uploads laufen vorerst im Hauptprozess');
  });

  test('A healthy worker that finishes an upload ends the main process phase after repeated crashes', async (t) => {
    const dir = await createTempDir(t);
    const release = createDeferred();
    const arrived = createDeferred();
    const url = await startServer(t, (req, res) => {
      req.resume();
      if (req.url !== '/held') {
        res.end('{}');
        return;
      }
      arrived.resolve();
      void release.promise.then(() => res.end('{}'));
    });
    const pool = createPool(t, { maxWorkers: 2, workerPath: await writeWorkerScript(dir, CRASH_ON_REQUEST), logger: () => {} });
    const file = await writeRandomFile(dir, 'recover.bin', 1000);
    const held = pool.upload(rawOptions(`${url}/held`, file));
    await arrived.promise;
    for (let index = 0; index < 3; index += 1) {
      await assert.rejects(pool.upload(rawOptions(`${url}/crash`, file)), error => error.code === 'UPLOAD_WORKER_CRASHED');
    }
    const dispatched = () => pool.getStats().slots.reduce((sum, slot) => sum + slot.dispatched, 0);
    assert.equal((await pool.upload(rawOptions(`${url}/inline`, file))).statusCode, 200);
    assert.equal(dispatched(), 1);
    release.resolve();
    assert.equal((await held).statusCode, 200);
    assert.equal((await pool.upload(rawOptions(`${url}/worker`, file))).statusCode, 200);
    assert.equal(dispatched(), 2);
  });

  test('A shutdown stops the workers although an upload still runs in the main process', async (t) => {
    const file = await writeRandomFile(await createTempDir(t), 'shutdown.bin', 1000);
    let arrived = 0;
    const url = await startServer(t, req => {
      req.resume();
      arrived += 1;
    });
    const pool = createPool(t, { maxWorkers: 1 });
    const controller = new AbortController();
    const inWorker = settlesWithin(pool.upload(rawOptions(url, file)), 10_000);
    const inMainProcess = settlesWithin(pool.upload({ ...rawOptions(url, file), inline: true, signal: controller.signal }), 10_000);
    await waitFor(() => arrived === 2);
    const stopped = await settlesWithin(pool.shutdown(), 3000);
    controller.abort();
    assert.equal(stopped.timedOut, undefined);
    assert.equal(pool.size, 0);
    assert.equal((await inWorker).error?.code, 'UPLOAD_WORKER_SHUTDOWN');
    assert.equal((await inMainProcess).error?.name, 'AbortError');
  });

  test('Hanging reads do not take the read permits of healthy uploads on the same worker', async (t) => {
    const dir = await createTempDir(t);
    const hanging = await hangingReadWorker(t, dir);
    const { url } = await startCountingServer(t);
    const pool = createPool(t, { maxWorkers: 1, totalReadLimit: 1, workerPath: hanging.workerPath });

    const hung = await writeRandomFile(dir, 'hang.bin', 300_000);
    const healthy = await writeRandomFile(dir, 'healthy.bin', 3 * MIB);
    const controller = new AbortController();
    const aborted = pool.upload({ ...rawOptions(`${url}/hang`, hung), signal: controller.signal });
    await hanging.waitUntilHanging();
    const neighbour = pool.upload(rawOptions(`${url}/a`, healthy));
    controller.abort();
    assert.equal((await settlesWithin(aborted, 5000)).error?.name, 'AbortError');
    const outcome = await settlesWithin(neighbour, 5000);
    assert.equal(outcome.value?.statusCode, 200);
  });

  test('An unexpected exception in the worker is logged once and only stops new uploads there', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const messages = [];
    const triggerFile = path.join(dir, 'throw-now');
    const workerPath = await writeWorkerScript(dir, `
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(triggerFile)})) return;
        clearInterval(timer);
        setImmediate(() => { throw new TypeError('Kaputt in ' + ${JSON.stringify(dir)}); });
        setImmediate(() => { Promise.reject(new Error('Noch einer')); });
      }, 10);
    `);
    const pool = createPool(t, { maxWorkers: 1, workerPath, logger: message => messages.push(message) });
    const file = await writeRandomFile(dir, 'healthy.bin', MIB);
    const running = pool.upload({ ...rawOptions(`${url}/running`, file), throttle: new Throttle(900_000) });
    await waitFor(() => Array.from(pool.slots)[0].ready);
    await fsp.writeFile(triggerFile, '');
    await waitFor(() => pool.getStats().draining === 1);
    await fsp.rm(triggerFile);

    const next = await pool.upload(rawOptions(`${url}/next`, file));
    assert.equal(next.statusCode, 200);
    assert.equal(JSON.parse((await running).bodyText).sha256, sha256(file.payload));
    assert.equal(messages.length, 1);
    assert.match(messages[0], /^Unerwarteter Fehler im Upload-Worker \(TypeError: Kaputt in \[Pfad\], worker-[^\\/]+\.js:\d+\)/);
    await waitFor(() => pool.getStats().draining === 0);
  });

  test('A worker that cannot start sends uploads and sessions through the main process and logs once', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const messages = [];
    const missing = path.join(dir, 'fehlt', 'upload-stream-worker.js');
    const pool = createPool(t, { maxWorkers: 2, workerPath: missing, logger: message => messages.push(message) });
    const file = await writeRandomFile(dir, 'start.bin', 300_000);

    const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize, enableFileHash: true });
    const progress = [];
    const uploads = [0, 1, 2, 3].map(index => pool.upload({
      ...rawOptions(`${url}/${index}`, file),
      onProgress: (sent, total) => progress.push([sent, total])
    }));
    for (let index = 0; index < 2; index += 1) {
      const reply = await session.uploadChunk({
        url: `${url}/chunk/${index}`,
        method: 'PUT',
        rangeOffset: index * 150_000,
        rangeLength: 150_000,
        computeChunkSha256: true,
        updateFileHash: true,
        headers: { 'Content-Length': '150000' }
      });
      assert.equal(JSON.parse(reply.bodyText).sha256, sha256(file.payload.subarray(index * 150_000, (index + 1) * 150_000)));
    }
    assert.equal(await session.finalizeHash(file.fileSize), sha256(file.payload));
    await session.close();
    for (const result of await Promise.all(uploads)) assert.equal(JSON.parse(result.bodyText).sha256, sha256(file.payload));
    assert.deepEqual(progress.at(-1), [file.fileSize, file.fileSize]);

    for (let index = 0; index < 3; index += 1) {
      assert.equal((await pool.upload(rawOptions(`${url}/later/${index}`, file))).statusCode, 200);
    }
    const spawned = pool.startFailures;
    assert.equal((await pool.upload(rawOptions(`${url}/cooldown`, file))).statusCode, 200);
    assert.equal(pool.startFailures, spawned);
    assert.equal(pool.size, 0);

    assert.equal(messages.length, 1);
    assert.match(messages[0], /^Upload-Worker startet nicht \(MODULE_NOT_FOUND: .*\) - Uploads laufen vorerst im Hauptprozess$/);
    assert.equal(messages[0].includes(path.basename(dir)), false);
  });

  test('A worker crash after the start reports a German transient error without local paths', async (t) => {
    const dir = await createTempDir(t);
    const gate = createDeferred();
    const url = await startServer(t, req => {
      req.resume();
      req.once('end', gate.resolve);
    });
    const messages = [];
    const pool = createPool(t, { maxWorkers: 1, logger: message => messages.push(message) });
    const file = await writeRandomFile(dir, 'crash.bin', 200_000);
    const upload = pool.upload(rawOptions(url, file));
    await gate.promise;
    await waitFor(() => Array.from(pool.slots)[0].pending.size === 1);
    await wait(50);
    await Array.from(pool.slots)[0].worker.terminate();
    await assert.rejects(upload, error => {
      assert.equal(error.code, 'UPLOAD_WORKER_CRASHED');
      assert.equal(error.transientNetwork, true);
      assert.equal(error.bytesSent, file.fileSize);
      assert.equal(error.message, 'Der Upload-Worker wurde unerwartet beendet');
      return true;
    });
    assert.equal(messages.length, 1);
    assert.match(messages[0], /betroffene Uploads: 1$/);
  });

  test('An upload order that cannot be handed to the worker fails alone', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const pool = createPool(t, { maxWorkers: 1, logger: () => {} });
    const file = await writeRandomFile(dir, 'clone.bin', MIB);
    const healthy = pool.upload({ ...rawOptions(`${url}/a`, file), throttle: new Throttle(900_000) });
    await assert.rejects(pool.upload({ ...rawOptions(`${url}/b`, file), headers: { broken: () => {} } }), error => (
      error.code === 'UPLOAD_WORKER_CRASHED' && error.transientNetwork === true && /nicht an den Worker übergeben/.test(error.message)
    ));
    assert.equal((await healthy).statusCode, 200);
    assert.equal(pool.size, 1);
  });

  for (const inline of [false, true]) {
    test(`The slice size follows a live change of the speed limit (${inline ? 'inline' : 'worker'})`, async (t) => {
      const dir = await createTempDir(t);
      const { url, received } = await startCountingServer(t);
      const pool = createPool(t, { maxWorkers: 1 });
      const file = await writeRandomFile(dir, 'live.bin', 12 * MIB);
      const { preamble } = multipartFraming('live.bin');
      const slices = [];
      const throttle = {
        maxBps: 200_000,
        async consume(bytes) {
          slices.push(bytes);
          if (slices.length === 4) this.maxBps = 0;
          if (slices.length === 7) this.maxBps = 800_000;
        }
      };
      const result = await pool.upload({ ...multipartOptions(`${url}/live`, file), throttle, inline });
      assert.equal(result.statusCode, 200);
      assert.equal(sha256(received.get('/live').subarray(preamble.length, preamble.length + file.fileSize)), sha256(file.payload));
      assert.deepEqual(slices.slice(0, 4), [50_000, 50_000, 50_000, 50_000]);
      assert.equal(slices[4], 2 * MIB - 200_000);
      assert.deepEqual(slices.slice(5, 7), [2 * MIB, 2 * MIB]);
      assert.equal(slices[7], 200_000);
      assert.equal(slices.reduce((sum, bytes) => sum + bytes, 0), file.fileSize);
    });
  }

  for (const inline of [false, true]) {
    test(`An upload with a speed limit reports every slice once (${inline ? 'inline' : 'worker'})`, async (t) => {
      const dir = await createTempDir(t);
      const file = await writeRandomFile(dir, 'limit.bin', 1_200_000);
      const url = await startServer(t, (req, res) => req.resume().on('end', () => res.end('{}')));
      const pool = createPool(t, { maxWorkers: 1 });
      await pool.upload(multipartOptions(url, await writeRandomFile(dir, 'start.bin', 1_000)));
      const messages = { throttle: 0, progress: 0 };
      Array.from(pool.slots)[0].worker.on('message', ({ type }) => { messages[type] += 1; });
      const reported = [];
      await pool.upload({
        ...multipartOptions(url, file),
        throttle: { maxBps: 800_000, consume: () => wait(60) },
        progressIntervalMs: 50,
        onProgress: uploadedBytes => reported.push(uploadedBytes),
        inline
      });
      assert.deepEqual(reported, [200_000, 400_000, 600_000, 800_000, 1_000_000, 1_200_000]);
      assert.equal(messages.throttle, inline ? 0 : 6);
      assert.equal(messages.progress, inline ? 0 : 1);
    });
  }

  test('A changed read limit reaches running workers and workers started later', async (t) => {
    const dir = await createTempDir(t);
    const hanging = await hangingReadWorker(t, dir);
    const { url } = await startCountingServer(t);
    const pool = createPool(t, { maxWorkers: 1, workerPath: hanging.workerPath });
    const file = await writeRandomFile(dir, 'hang.bin', 100_000);
    pool.setReadLimit(1);

    const uploads = [0, 1, 2, 3].map(index => pool.upload(rawOptions(`${url}/${index}`, file)));
    await waitFor(() => pool.getStats().activeReads === 1 && pool.getStats().waitingReads === 3);
    assert.equal(pool.getStats().perWorkerReadLimit, 1);
    pool.setReadLimit(3);
    await waitFor(() => pool.getStats().activeReads === 3 && pool.getStats().waitingReads === 1);
    assert.equal(pool.getStats().totalReadCap, 3);
    await hanging.release();
    for (const result of await Promise.all(uploads)) assert.equal(result.statusCode, 200);
    await waitFor(() => pool.getStats().activeReads === 0);

    assert.throws(() => pool.setReadLimit(0), /Ungültiges Lese-Limit/);
    assert.throws(() => pool.setReadLimit(33), /Ungültiges Lese-Limit/);
  });

  test('A read limit below the worker count reduces the workers instead of exceeding the limit', async (t) => {
    const dir = await createTempDir(t);
    const { url } = await startCountingServer(t);
    const pool = createPool(t, { maxWorkers: 4 });
    const file = await writeRandomFile(dir, 'limit.bin', 500_000);
    const start = () => [0, 1, 2, 3].map(index => pool.upload({ ...rawOptions(`${url}/${index}`, file), throttle: new Throttle(900_000) }));

    const running = start();
    assert.equal(pool.getStats().workers, 4);
    assert.equal(pool.getStats().perWorkerReadLimit, 2);
    pool.setReadLimit(2);
    assert.equal(pool.getStats().draining, 2);
    assert.equal(pool.getStats().totalReadCap, 2);
    const next = start();
    assert.equal(pool.getStats().workers, 4);
    for (const result of await Promise.all([...running, ...next])) assert.equal(result.statusCode, 200);
    assert.equal(pool.getStats().workers, 2);
  });
});

test('A busy main thread is not mistaken for a worker that does not answer', async (t) => {
  const file = await writeRandomFile(await createTempDir(t), 'busy.bin', 1000);
  let arrived = false;
  const url = await startServer(t, req => {
    req.resume();
    arrived = true;
  });
  const messages = [];
  const pool = createPool(t, { maxWorkers: 1, logger: message => messages.push(message) });
  const session = pool.createSession({ filePath: file.filePath, fileSize: file.fileSize });
  const controller = new AbortController();
  const upload = assert.rejects(pool.upload({ ...rawOptions(url, file), signal: controller.signal }), error => error.name === 'AbortError');
  await waitFor(() => arrived);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const closed = session.close();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  t.mock.timers.tick(3000);
  await Promise.all([upload, closed]);
  t.mock.timers.reset();
  assert.deepEqual(messages, []);
  assert.equal(pool.getStats().draining, 0);
  assert.equal(pool.getStats().workers, 1);
});

test('Read limits and diagnostics of the app cover the upload workers', async (t) => {
  const dir = await createTempDir(t);
  const { url } = await startCountingServer(t);
  const file = await writeRandomFile(dir, 'diagnostics.bin', 3 * MIB);
  const { runtimePerformance } = require('../lib/performance-monitor');
  const { createMcpApp } = require('../lib/mcp-app');
  const UploadManager = require('../lib/upload-manager');
  const app = createMcpApp({
    loadConfig: () => ({ hosters: {}, globalSettings: {} }),
    invoke: async () => ({}),
    renderer: async () => ({}),
    collectors: {},
    getGrants: () => [],
    trashFile: async () => {},
    canWrite: () => {},
    getCapabilities: () => ['read', 'control'],
    getProtectedPaths: () => [],
    getInstallationId: () => 'inst-test-1',
    getDiagnosticSources: () => []
  });
  cleanUp(t, () => app.dispose());
  cleanUp(t, async () => {
    setUploadDiskReadLimit(8);
    await shutdownUploadWorkerPool();
  });

  assert.equal(app.mhu_io_limits_get().limit, 8);
  const updated = app.mhu_io_limits_update({ readConcurrency: 2 }, {});
  assert.equal(updated.limit, 2);
  assert.equal(updated.mainProcess.limit, 2);
  assert.equal(updated.workerPool.totalReadCap, 2);

  const readsBefore = runtimePerformance.operations.get('file.read')?.count || 0;
  const uploading = uploadStreamInWorker({ ...rawOptions(url, file), throttle: new Throttle(6_000_000) });
  assert.equal(getUploadWorkerPoolStats().slots[0].readLimit, 1);
  const manager = new UploadManager({}, {});
  const { diskReads } = manager.getDiagnostics();
  assert.equal(diskReads.limit, 2);
  assert.equal(diskReads.workerPool.workers, 1);
  assert.equal(diskReads.workerPool.pending, 1);
  assert.equal(diskReads.active, diskReads.mainProcess.active + diskReads.workerPool.activeReads);

  app.mhu_io_limits_update({ readConcurrency: 16 }, {});
  assert.equal(getUploadWorkerPoolStats().slots[0].readLimit, getUploadWorkerPoolStats().perWorkerReadLimit);
  assert.ok(getUploadWorkerPoolStats().perWorkerReadLimit >= 4);
  assert.equal((await uploading).statusCode, 200);

  const recorded = runtimePerformance.operations.get('file.read');
  assert.equal(recorded.count, readsBefore + 1);
  assert.ok(recorded.totalMs > 0);
});
