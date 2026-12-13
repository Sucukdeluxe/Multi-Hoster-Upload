'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ConfigStore = require('../lib/config-store');
const {
  fetchVoeFileInfo,
  createVoeRemotePoller
} = require('../lib/voe-remote-upload');

function makeJsonResponse(body, status = 200) {
  const textBody = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new globalThis.Headers({ 'content-type': 'application/json' }),
    async text() {
      return textBody;
    }
  };
}

test('fetchVoeFileInfo rejects VOE HTTP 200 envelope with result[0].status 404', async () => {
  const payload = {
    status: 200,
    success: true,
    result: [{ status: 404, fileCode: 'tgfeogwsd4al' }]
  };

  const info = await fetchVoeFileInfo('test-api-key-12345678', 'tgfeogwsd4al', {
    fetchImpl: async () => makeJsonResponse(payload, 200)
  });

  assert.equal(info.exists, false);
  assert.equal(info.status, 200);
  assert.equal(info.itemStatus, 404);
  assert.equal(info.fileSize, 0);
  assert.equal(info.hasContent, false);
  assert.equal(info.fileCode, 'tgfeogwsd4al');
});

test('fetchVoeFileInfo distinguishes 0-byte stub from populated file and rejects deleted/error items', async () => {
  const zeroByteInfo = await fetchVoeFileInfo('test-api-key-12345678', 'stubcode1234', {
    fetchImpl: async () => makeJsonResponse({
      status: 200,
      success: true,
      result: [{ status: 200, fileCode: 'stubcode1234', file_size: 0, length: 0 }]
    }, 200)
  });

  assert.equal(zeroByteInfo.exists, true);
  assert.equal(zeroByteInfo.itemStatus, 200);
  assert.equal(zeroByteInfo.fileSize, 0);
  assert.equal(zeroByteInfo.hasContent, false);

  const validInfo = await fetchVoeFileInfo('test-api-key-12345678', 'goodcode1234', {
    fetchImpl: async () => makeJsonResponse({
      status: 200,
      success: true,
      result: [{ status: 200, fileCode: 'goodcode1234', file_size: 434000000, length: 1800, title: 'clip.mp4' }]
    }, 200)
  });

  assert.equal(validInfo.exists, true);
  assert.equal(validInfo.itemStatus, 200);
  assert.equal(validInfo.fileSize, 434000000);
  assert.equal(validInfo.length, 1800);
  assert.equal(validInfo.hasContent, true);
  assert.equal(validInfo.name, 'clip.mp4');

  const sizeAliasInfo = await fetchVoeFileInfo('test-api-key-12345678', 'sizecode1234', {
    fetchImpl: async () => makeJsonResponse({
      status: 200,
      success: true,
      result: [{ status: 200, file_code: 'sizecode1234', size: 125000000 }]
    }, 200)
  });

  assert.equal(sizeAliasInfo.exists, true);
  assert.equal(sizeAliasInfo.fileSize, 125000000);
  assert.equal(sizeAliasInfo.hasContent, true);

  const deletedInfo = await fetchVoeFileInfo('test-api-key-12345678', 'delcode12345', {
    fetchImpl: async () => makeJsonResponse({
      status: 200,
      success: true,
      result: [{ status: 200, fileCode: 'delcode12345', file_size: 434000000, deleted: true }]
    }, 200)
  });

  assert.equal(deletedInfo.exists, false);
  assert.equal(deletedInfo.hasContent, false);

  const erroredInfo = await fetchVoeFileInfo('test-api-key-12345678', 'errcode12345', {
    fetchImpl: async () => makeJsonResponse({
      status: 200,
      success: true,
      result: [{ status: 200, fileCode: 'errcode12345', file_size: 434000000, error: 'File unavailable' }]
    }, 200)
  });

  assert.equal(erroredInfo.exists, false);
  assert.equal(erroredInfo.hasContent, false);
});

test('createVoeRemotePoller waits through grace window on !item + 404 and rejects with remoteFailed instead of returning ghost link', async () => {
  let clock = 1000;
  let listCalls = 0;
  let infoCalls = 0;
  let deleteCalls = 0;

  const poller = createVoeRemotePoller({
    pollIntervalMs: 10,
    maxWaitMs: 60000,
    now: () => clock,
    fetchImpl: async (url) => {
      if (url.includes('/api/upload/url/list')) {
        listCalls += 1;
        if (listCalls === 1) clock = 3000;
        else if (listCalls === 2) clock = 10000;
        else clock = 16500;
        return makeJsonResponse({ status: 200, success: true, result: [] }, 200);
      }
      if (url.includes('/api/file/info')) {
        infoCalls += 1;
        return makeJsonResponse({
          status: 200,
          success: true,
          result: [{ status: 404, fileCode: 'tgfeogwsd4al' }]
        }, 200);
      }
      if (url.includes('/api/upload/url/delete')) {
        deleteCalls += 1;
        return makeJsonResponse({ status: 200, success: true }, 200);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  try {
    await assert.rejects(
      () => poller.track({
        apiKey: 'test-api-key-12345678',
        account: { id: 'voe-acc-1' },
        queueId: 'q-404',
        fileCode: 'tgfeogwsd4al'
      }),
      (err) => {
        assert.equal(err.remoteErrorCode, 'remoteFailed');
        assert.match(err.message, /404/);
        return true;
      }
    );

    assert.equal(listCalls, 3);
    assert.equal(infoCalls, 3);
    assert.equal(deleteCalls, 1);
  } finally {
    poller.dispose();
  }
});

test('createVoeRemotePoller rejects 0-byte stub on status 3 confirmation with remoteFailed', async () => {
  let infoCalls = 0;
  let deleteCalls = 0;

  const poller = createVoeRemotePoller({
    pollIntervalMs: 10,
    maxWaitMs: 60000,
    fetchImpl: async (url) => {
      if (url.includes('/api/upload/url/list')) {
        return makeJsonResponse({
          status: 200,
          success: true,
          result: [{ id: 'q-zero', file_code: 'zerocode1234', status: 3 }]
        }, 200);
      }
      if (url.includes('/api/file/info')) {
        infoCalls += 1;
        return makeJsonResponse({
          status: 200,
          success: true,
          result: [{ status: 200, fileCode: 'zerocode1234', file_size: 0 }]
        }, 200);
      }
      if (url.includes('/api/upload/url/delete')) {
        deleteCalls += 1;
        return makeJsonResponse({ status: 200, success: true }, 200);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  try {
    await assert.rejects(
      () => poller.track({
        apiKey: 'test-api-key-12345678',
        account: { id: 'voe-acc-2' },
        queueId: 'q-zero',
        fileCode: 'zerocode1234'
      }),
      (err) => {
        assert.equal(err.remoteErrorCode, 'remoteFailed');
        assert.match(err.message, /0 Bytes/);
        return true;
      }
    );

    assert.equal(infoCalls, 2);
    assert.equal(deleteCalls, 1);
  } finally {
    poller.dispose();
  }
});

test('createVoeRemotePoller resolves when file appears with fileSize > 0 during grace window', async () => {
  let clock = 1000;
  let listCalls = 0;

  const poller = createVoeRemotePoller({
    pollIntervalMs: 10,
    maxWaitMs: 60000,
    now: () => clock,
    fetchImpl: async (url) => {
      if (url.includes('/api/upload/url/list')) {
        listCalls += 1;
        clock += 2000;
        return makeJsonResponse({ status: 200, success: true, result: [] }, 200);
      }
      if (url.includes('/api/file/info')) {
        if (listCalls === 1) {
          return makeJsonResponse({
            status: 200,
            success: true,
            result: [{ status: 404, fileCode: 'livecode1234' }]
          }, 200);
        }
        return makeJsonResponse({
          status: 200,
          success: true,
          result: [{ status: 200, fileCode: 'livecode1234', file_size: 434000000, name: 'ready.mp4' }]
        }, 200);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  try {
    const result = await poller.track({
      apiKey: 'test-api-key-12345678',
      account: { id: 'voe-acc-3' },
      queueId: 'q-live',
      fileCode: 'livecode1234'
    });

    assert.equal(result.file_code, 'livecode1234');
    assert.equal(result.download_url, 'https://voe.sx/livecode1234');
    assert.equal(result.name, 'ready.mp4');
    assert.equal(listCalls, 2);
  } finally {
    poller.dispose();
  }
});

test('createVoeRemotePoller rejects immediately when previously seen queue item vanishes with 404', async () => {
  let clock = 1000;
  let listCalls = 0;
  let deleteCalls = 0;

  const poller = createVoeRemotePoller({
    pollIntervalMs: 10,
    maxWaitMs: 60000,
    now: () => clock,
    fetchImpl: async (url) => {
      if (url.includes('/api/upload/url/list')) {
        listCalls += 1;
        clock += 500;
        if (listCalls === 1) {
          return makeJsonResponse({
            status: 200,
            success: true,
            result: [{ id: 'q-seen', file_code: 'seencode1234', status: 2, percent: 50 }]
          }, 200);
        }
        return makeJsonResponse({ status: 200, success: true, result: [] }, 200);
      }
      if (url.includes('/api/file/info')) {
        return makeJsonResponse({
          status: 200,
          success: true,
          result: [{ status: 404, fileCode: 'seencode1234' }]
        }, 200);
      }
      if (url.includes('/api/upload/url/delete')) {
        deleteCalls += 1;
        return makeJsonResponse({ status: 200, success: true }, 200);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  try {
    await assert.rejects(
      () => poller.track({
        apiKey: 'test-api-key-12345678',
        account: { id: 'voe-acc-4' },
        queueId: 'q-seen',
        fileCode: 'seencode1234'
      }),
      (err) => {
        assert.equal(err.remoteErrorCode, 'remoteFailed');
        return true;
      }
    );

    assert.equal(listCalls, 2);
    assert.equal(deleteCalls, 1);
  } finally {
    poller.dispose();
  }
});

test('config-store defaults preferVoeNative to false and supports explicit opt-in true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-voe-default-'));
  const fakeApp = {
    isPackaged: true,
    getPath: (name) => (name === 'userData' ? tmpDir : tmpDir)
  };

  try {
    const store = new ConfigStore(fakeApp);
    const initial = store.load();
    assert.equal(initial.globalSettings.mega.preferVoeNative, false);

    assert.equal(store._normalizeMegaSettings({}, {}).preferVoeNative, false);
    assert.equal(store._normalizeMegaSettings({ preferVoeNative: 'yes' }, {}).preferVoeNative, false);
    assert.equal(store._normalizeMegaSettings({ preferVoeNative: true }, {}).preferVoeNative, true);
    assert.equal(store._normalizeMegaSettings({ maxDiskGb: 50 }, { preferVoeNative: true }).preferVoeNative, true);

    await store.saveMegaSettings({ preferVoeNative: true });
    const optedIn = store.load();
    assert.equal(optedIn.globalSettings.mega.preferVoeNative, true);

    await store.saveMegaSettings({ preferVoeNative: false });
    const optedOut = store.load();
    assert.equal(optedOut.globalSettings.mega.preferVoeNative, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
