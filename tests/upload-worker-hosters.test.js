'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { request: undiciRequest } = require('undici');

const { getDefaultUploadWorkerPool, shutdownUploadWorkerPool } = require('../lib/upload-worker-host');
const UploadManager = require('../lib/upload-manager');
const DoodstreamUploader = require('../lib/doodstream-upload');
const VidmolyUploader = require('../lib/vidmoly-upload');
const VoeUploader = require('../lib/voe-upload');
const Throttle = require('../lib/throttle');
const { classifyAccountFailure } = require('../lib/account-rotation');
const {
  cleanUp,
  waitFor,
  createTempDir,
  writeRandomFile,
  startServer,
  startRawServer,
  answerAfterRequest
} = require('./helpers/upload-loopback.cjs');

function loadHostersWithUrlRewrite(rewriteUrl) {
  const hostersPath = require.resolve('../lib/hosters');
  const cached = require.cache[hostersPath];
  const originalLoad = Module._load;
  delete require.cache[hostersPath];
  Module._load = function mockedLoad(name, parent, isMain) {
    const actual = originalLoad.call(this, name, parent, isMain);
    if (name !== 'undici') return actual;
    return { ...actual, request: (url, options) => undiciRequest(rewriteUrl(String(url)), options) };
  };
  try {
    return require(hostersPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[hostersPath] = cached;
    else delete require.cache[hostersPath];
  }
}

function createDoodstream(uploadUrl) {
  const uploader = new DoodstreamUploader();
  uploader.sessId = 'sess-1';
  uploader._getUploadServer = async () => `${uploadUrl}/upload/01`;
  uploader.results = [];
  uploader._handleUploadResult = async url => {
    uploader.results.push(url);
    return { file_code: 'dood12345678' };
  };
  return uploader;
}

function createVidmoly(uploadUrl) {
  const uploader = new VidmolyUploader({ cookies: [['vidmoly_session', 's1']], csrfToken: 'c1', userId: '1' });
  uploader.getUploadParams = async () => ({ uploadUrl: `${uploadUrl}/upload`, params: { sess_id: 's1' }, fileFieldName: 'file' });
  uploader._captureVmFileCodes = async () => new Set();
  uploader.lookups = 0;
  uploader._resolveUploadedFileFromVmApi = async () => {
    uploader.lookups += 1;
    return null;
  };
  uploader.fetched = [];
  uploader._fetch = async url => {
    uploader.fetched.push(url);
    return { status: 200, headers: {}, url, text: async () => '' };
  };
  return uploader;
}

async function startCrashServer(t) {
  cleanUp(t, () => shutdownUploadWorkerPool());
  let uploads = 0;
  const url = await startServer(t, (req, res) => {
    if (req.url.includes('/file/list')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 200, msg: 'OK', result: { files: [{ file_code: 'gefunden1234', title: 'fertig' }] } }));
      return;
    }
    req.resume();
    req.once('end', async () => {
      uploads += 1;
      const pool = getDefaultUploadWorkerPool();
      const slot = Array.from(pool.slots).find(entry => entry.pending.size > 0);
      await new Promise(resolve => setTimeout(resolve, 60));
      await slot.worker.terminate();
    });
  });
  return { url, uploads: () => uploads };
}

test('A cut-off redirect after the upload still counts as success at Doodstream and Vidmoly', async (t) => {
  cleanUp(t, () => shutdownUploadWorkerPool());
  const file = await writeRandomFile(await createTempDir(t), 'fertig.mkv', 150_000);
  let uploads = 0;
  const url = await startRawServer(t, socket => answerAfterRequest(socket, client => {
    uploads += 1;
    client.write('HTTP/1.1 302 Found\r\nLocation: /ergebnis?st=OK&fn=redir1234567\r\nContent-Length: 500\r\n\r\n<html>');
    setTimeout(() => client.destroy(), 40);
  }));

  const doodstream = createDoodstream(url);
  assert.equal((await doodstream.upload(file.filePath)).file_code, 'dood12345678');
  assert.deepEqual(doodstream.results, [`${url}/ergebnis?st=OK&fn=redir1234567`]);

  const vidmoly = createVidmoly(url);
  assert.equal((await vidmoly.upload(file.filePath)).file_code, 'redir1234567');
  assert.deepEqual(vidmoly.fetched, [`${url}/ergebnis?st=OK&fn=redir1234567`]);
  assert.equal(vidmoly.lookups, 0);
  assert.equal(uploads, 2);
});

test('An early 413 whose body arrives separately rejects the file at Doodstream', async (t) => {
  cleanUp(t, () => shutdownUploadWorkerPool());
  const file = await writeRandomFile(await createTempDir(t), 'zu-gross.mkv', 1_500_000);
  const url = await startServer(t, (req, res) => {
    req.once('data', () => {
      req.resume();
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      setTimeout(() => res.end('{"msg":"Datei zu groß"}'), 80);
    });
  });
  await assert.rejects(createDoodstream(url).upload(file.filePath, null, null, new Throttle(3_000_000)), error => {
    assert.equal(error.httpStatus, 413);
    assert.equal(error.fileRejected, true);
    assert.notEqual(error.transientNetwork, true);
    assert.match(error.message, /Datei zu groß/);
    return true;
  });
});

test('A worker crash during a Doodstream web upload is transient and keeps the account', async (t) => {
  const file = await writeRandomFile(await createTempDir(t), 'absturz.mkv', 150_000);
  const { url } = await startCrashServer(t);
  await assert.rejects(createDoodstream(url).upload(file.filePath), error => {
    assert.equal(error.code, 'UPLOAD_WORKER_CRASHED');
    assert.equal(error.transientNetwork, true);
    assert.match(error.message, /^Doodstream Upload-POST .*: Der Upload-Worker wurde unerwartet beendet$/);
    assert.equal(new UploadManager({}, {})._isTransientNetworkError(error), true);
    assert.equal(classifyAccountFailure(error), 'none');
    return true;
  });
});

test('A worker crash after the last byte looks for the finished file before uploading again', async (t) => {
  const file = await writeRandomFile(await createTempDir(t), 'fertig.mkv', 150_000);
  const { url, uploads } = await startCrashServer(t);
  const originalFetch = global.fetch;
  cleanUp(t, () => { global.fetch = originalFetch; });
  global.fetch = async (targetUrl) => {
    const s = String(targetUrl);
    if (s.includes('/v2/uploads')) {
      const answer = JSON.stringify({
        data: {
          id: 'up-crash-1',
          part_size: 262144,
          parts: 1,
          parts_at_once: 1,
          part_url: `${url}/upload/part?n={n}`,
          state_url: `${url}/upload/state`,
          cancel_url: `${url}/upload/cancel`
        }
      });
      return {
        status: 201,
        ok: true,
        headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json' : null), getSetCookie: () => [] },
        text: async () => answer,
        json: async () => JSON.parse(answer)
      };
    }
    if (s.includes('/upload/state')) {
      const answer = JSON.stringify({ state: 'done', file_code: 'gefunden1234' });
      return {
        status: 200,
        ok: true,
        headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json' : null), getSetCookie: () => [] },
        text: async () => answer,
        json: async () => JSON.parse(answer)
      };
    }
    const answer = JSON.stringify({ status: 200, msg: 'OK', result: `${url}/upload/01` });
    return {
      status: 200,
      ok: true,
      headers: { get: name => (name.toLowerCase() === 'content-type' ? 'application/json' : null), getSetCookie: () => [] },
      text: async () => answer,
      json: async () => JSON.parse(answer)
    };
  };
  const hosters = loadHostersWithUrlRewrite(target => (target.includes('/file/list') ? `${url}/file/list` : target));
  Object.assign(hosters.__test.BYSE_V2_CONFIG, { partRetryBaseDelayMs: 5, statePollIntervalMs: 5 });

  const byse = await hosters.uploadFile('byse.sx', file.filePath, 'schluessel-1', null, null, null, { byseBaseline: new Set() });
  assert.equal(byse.file_code, 'gefunden1234');
  const doodstream = await hosters.uploadFile('doodstream.com', file.filePath, 'schluessel-2', null, null, null, { doodBaseline: new Set() });
  assert.equal(doodstream.file_code, 'gefunden1234');

  const voe = new VoeUploader({ cookies: [['voe_sess', 's1']] });
  voe._captureFileCodes = async () => new Set(['alt']);
  voe._getUploadParams = async () => ({ csrfToken: 'csrf-1', storage: null });
  voe._getDeliveryNode = async () => ({ uploadServer: `${url}/upload`, sessionId: 'sess-1' });
  voe._resolveUploadedFile = async () => ({ file_code: 'voe123456789' });
  assert.equal((await voe.upload(file.filePath)).file_code, 'voe123456789');
  assert.equal(uploads(), 3);
  await waitFor(() => getDefaultUploadWorkerPool().getStats().pending === 0);
});
