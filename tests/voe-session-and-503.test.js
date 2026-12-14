'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const VoeUploader = require('../lib/voe-upload');
const UploadManager = require('../lib/upload-manager');

function makeHtmlRes(status, html, headers = {}, finalUrl = '') {
  const h = new globalThis.Headers({ 'content-type': 'text/html; charset=utf-8', ...headers });
  const res = {
    status,
    headers: h,
    url: finalUrl,
    async text() {
      return html;
    }
  };
  return res;
}

function makeJsonRes(status, payload, headers = {}) {
  const textBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    status,
    headers: new globalThis.Headers({ 'content-type': 'application/json', ...headers }),
    async text() {
      return textBody;
    }
  };
}

test('VoeUploader.login recovers from transient HTTP 503 on GET and POST /login', async () => {
  const voe = new VoeUploader();
  voe._controlRetryDelaysMs = [5, 5, 5];
  const calls = [];
  let postAttempt = 0;

  voe._fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'GET' && calls.length === 1) {
      return makeHtmlRes(503, 'Service Unavailable');
    }
    if (method === 'GET') {
      return makeHtmlRes(200, '<meta name="csrf-token" content="tok123">');
    }
    postAttempt += 1;
    if (postAttempt === 1) {
      return makeHtmlRes(503, 'Service Unavailable');
    }
    voe.cookies.set('voe_session', 'sess-ok');
    return makeHtmlRes(200, '<html>dashboard</html>', {}, 'https://voe.sx/dashboard');
  };

  await voe.login('user@example.test', 'secret');
  assert.equal(voe.hasValidSession(), true);
  assert.equal(postAttempt, 2);
  assert.equal(calls.length, 5);
});

test('VoeUploader.login exhausts HTTP 503 retries with httpStatus and hosterTransient flags', async () => {
  const voe = new VoeUploader();
  voe._controlRetryDelaysMs = [2, 2, 2];
  let fetches = 0;

  voe._fetch = async () => {
    fetches += 1;
    return makeHtmlRes(503, 'Service Unavailable');
  };

  await assert.rejects(
    () => voe.login('user@example.test', 'secret'),
    (err) => {
      assert.equal(err.httpStatus, 503);
      assert.equal(err.transientNetwork, true);
      assert.equal(err.hosterTransient, true);
      return true;
    }
  );
  assert.equal(fetches, 4);
});

test('VoeUploader.login does not retry HTTP 422 wrong credentials', async () => {
  const voe = new VoeUploader();
  voe._controlRetryDelaysMs = [2, 2, 2];
  let postCount = 0;

  voe._fetch = async (_url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') {
      return makeHtmlRes(200, '<meta name="csrf-token" content="tok422">');
    }
    postCount += 1;
    return makeHtmlRes(422, 'These credentials do not match our records.');
  };

  await assert.rejects(
    () => voe.login('user@example.test', 'wrong'),
    (err) => {
      assert.equal(err.accountError, true);
      return true;
    }
  );
  assert.equal(postCount, 1);
});

test('VoeUploader._getUploadParams and _getDeliveryNode recover from HTTP 503', async () => {
  const voe = new VoeUploader({ cookies: [['voe_session', 'cached']] });
  voe._controlRetryDelaysMs = [2, 2, 2];
  let uploadPageCalls = 0;
  let deliveryCalls = 0;

  voe._fetch = async (url) => {
    if (url.endsWith('/file-upload')) {
      uploadPageCalls += 1;
      if (uploadPageCalls <= 2) return makeHtmlRes(503, 'Busy');
      return makeHtmlRes(200, '<meta name="csrf-token" content="up-csrf">', {}, 'https://voe.sx/file-upload');
    }
    deliveryCalls += 1;
    if (deliveryCalls === 1) return makeHtmlRes(503, '<html>Busy</html>');
    return makeJsonRes(200, { success: true, server: 'https://node1.voe.sx/upload', session_id: 'sid-1' });
  };

  const params = await voe._getUploadParams();
  assert.equal(params.csrfToken, 'up-csrf');
  assert.equal(uploadPageCalls, 3);

  const node = await voe._getDeliveryNode(params.csrfToken);
  assert.equal(node.uploadServer, 'https://node1.voe.sx/upload');
  assert.equal(node.sessionId, 'sid-1');
  assert.equal(deliveryCalls, 2);
});

test('UploadManager deduplicates concurrent VOE logins and reuses cached sessions', async () => {
  let loginCalls = 0;
  let uploadCalls = 0;

  class FakeVoeUploader {
    constructor(session = null) {
      this.cookies = new Map(session && session.cookies ? session.cookies : []);
    }
    hasValidSession() {
      return this.cookies.has('voe_session');
    }
    cloneSession() {
      return new FakeVoeUploader({ cookies: Array.from(this.cookies.entries()) });
    }
    async login() {
      loginCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      this.cookies.set('voe_session', `sess-${loginCalls}`);
    }
    async upload(filePath) {
      uploadCalls += 1;
      assert.equal(this.hasValidSession(), true);
      return { download_url: `https://voe.sx/code-${uploadCalls}`, file_code: `code-${uploadCalls}`, filePath };
    }
  }

  const mgr = new UploadManager({}, {}, {}, { VoeUploader: FakeVoeUploader });
  const makeTask = (idx) => ({
    hoster: 'voe.sx',
    accountId: 'voe-acc-1',
    username: 'acc1@example.test',
    password: 'pw1',
    file: `episode-${idx}.mkv`
  });

  const firstWave = await Promise.all(
    Array.from({ length: 10 }, (_, i) => mgr._executeVoeUpload(makeTask(i), () => {}, null, null))
  );
  assert.equal(firstWave.length, 10);
  assert.equal(loginCalls, 1);
  assert.equal(uploadCalls, 10);

  await mgr._executeVoeUpload(makeTask(11), () => {}, null, null);
  assert.equal(loginCalls, 1);
  assert.equal(uploadCalls, 11);
});

test('UploadManager transparently re-logs in once when cached VOE session expires', async () => {
  let loginCalls = 0;
  let uploadCalls = 0;

  class ExpiringVoeUploader {
    constructor(session = null) {
      this.cookies = new Map(session && session.cookies ? session.cookies : []);
    }
    hasValidSession() {
      return this.cookies.has('voe_session');
    }
    cloneSession() {
      return new ExpiringVoeUploader({ cookies: Array.from(this.cookies.entries()) });
    }
    async login() {
      loginCalls += 1;
      this.cookies.set('voe_session', `sess-${loginCalls}`);
    }
    async upload() {
      uploadCalls += 1;
      if (this.cookies.get('voe_session') === 'sess-1' && uploadCalls === 2) {
        const err = new Error('VOE Upload: Session abgelaufen');
        err.accountError = true;
        throw err;
      }
      return { download_url: `https://voe.sx/ok-${uploadCalls}`, file_code: `ok-${uploadCalls}` };
    }
  }

  const mgr = new UploadManager({}, {}, {}, { VoeUploader: ExpiringVoeUploader });
  const task = {
    hoster: 'voe.sx',
    accountId: 'voe-acc-2',
    username: 'acc2@example.test',
    password: 'pw2',
    file: 'ep.mkv'
  };

  await mgr._executeVoeUpload(task, () => {}, null, null);
  assert.equal(loginCalls, 1);

  const res2 = await mgr._executeVoeUpload(task, () => {}, null, null);
  assert.equal(res2.file_code, 'ok-3');
  assert.equal(loginCalls, 2);
  assert.equal(uploadCalls, 3);
});
