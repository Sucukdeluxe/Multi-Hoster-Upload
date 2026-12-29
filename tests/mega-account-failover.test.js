'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  classifyAccountFailure,
  isStorageExhaustedMessage
} = require('../lib/account-rotation');
const hosters = require('../lib/hosters');
const VoeUploader = require('../lib/voe-upload');
const {
  classifyVoeRemoteError,
  deriveVoeApiKey,
  checkVoeRemoteStorage,
  clearVoeApiKeyCache
} = require('../lib/voe-remote-upload');
const {
  classifyByseRemoteError
} = require('../lib/byse-remote-upload');
const VidmolyUploader = require('../lib/vidmoly-upload');

function makeResponse(body, status = 200, headers = {}) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new globalThis.Headers(headers),
    async text() {
      return textBody;
    }
  };
}

function makeVoeSidebarHtml(usedText, totalText, apiKey = 'abcdefghijklmnop12345678') {
  return [
    '<html><body>',
    '<nav id="sidebarMenu">',
    `<small><span>${usedText}</span><span class="float-end">${totalText}</span></small>`,
    '</nav>',
    `<input name="api_key" value="${apiKey}">`,
    '</body></html>'
  ].join('');
}

test('classifyAccountFailure classifies Vidmoly HTTP 429 login error as cooldown, not manual', () => {
  assert.equal(classifyAccountFailure(new Error('Vidmoly Login fehlgeschlagen: HTTP 429')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('Login fehlgeschlagen: Too Many Requests')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('Login fehlgeschlagen: rate-limit exceeded')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('Vidmoly Login fehlgeschlagen: Falscher Username oder Passwort')), 'manual');
});

test('classifyAccountFailure classifies HTTP 403 and Vidmoly UPLOAD_DISABLED as manual', () => {
  assert.equal(classifyAccountFailure(new Error('Vidmoly: Upload-Konfiguration HTTP 403')), 'manual');
  assert.equal(classifyAccountFailure(new Error('Kein Upload-Server erhalten: 403 Wrong Auth')), 'manual');
  assert.equal(classifyAccountFailure(new Error('Vidmoly: Upload für diesen Account deaktiviert')), 'manual');
  assert.equal(classifyAccountFailure(new Error('Account deaktiviert')), 'manual');
});

test('classifyAccountFailure preserves storage-exhausted vs non-storage quota precedence', () => {
  assert.equal(classifyAccountFailure(new Error('403 Maximum storage space of the account used up')), 'storage-exhausted');
  assert.equal(classifyAccountFailure(new Error('Disk quota exceeded')), 'storage-exhausted');
  assert.equal(classifyAccountFailure(new Error('Speicherplatz voll')), 'storage-exhausted');
  assert.equal(classifyAccountFailure(new Error('API quota exceeded')), 'cooldown');
  assert.equal(classifyAccountFailure(new Error('Bandwidth quota exceeded')), 'cooldown');
  assert.equal(isStorageExhaustedMessage('API quota exceeded'), false);
  assert.equal(isStorageExhaustedMessage('Disk quota exceeded'), true);
});

test('shouldRetryServerLookup returns false for storage, quota, 429, auth, 401/403, and disabled errors', () => {
  const { shouldRetryServerLookup } = hosters.__test;
  const nonRetryable = [
    'not enough disk space',
    'Maximum storage space of the account used up',
    'storage full',
    'disk full',
    'Speicherplatz voll',
    'quota exceeded',
    'HTTP 429',
    'Too Many Requests',
    'Rate limit exceeded',
    'Wrong Auth',
    '403 Wrong Auth',
    'HTTP 401 Unauthorized',
    'Account banned',
    'User suspended',
    'Account disabled'
  ];
  for (const msg of nonRetryable) {
    assert.equal(shouldRetryServerLookup(msg), false, `expected false for: ${msg}`);
  }
  assert.equal(shouldRetryServerLookup('No servers available for uploads'), true);
  assert.equal(shouldRetryServerLookup('Server busy, try again'), true);
  assert.equal(shouldRetryServerLookup(''), true);
});

test('getUploadServer includes non-200 status, tags accountError, and never reuses LAST_UPLOAD_SERVERS or sets hosterTransient', async () => {
  const { getUploadServer, LAST_UPLOAD_SERVERS } = hosters.__test;
  const originalFetch = global.fetch;
  const hosterName = 'doodstream.com';
  const config = hosters.HOSTER_CONFIGS[hosterName];
  LAST_UPLOAD_SERVERS.set(hosterName, 'https://cached-other-account.example/upload');

  try {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return makeResponse({ status: 403, msg: 'Wrong Auth' }, 200);
    };

    await assert.rejects(
      () => getUploadServer(hosterName, config, 'bad-key'),
      (err) => {
        assert.match(err.message, /\b403\b/);
        assert.match(err.message, /Wrong Auth/);
        assert.equal(err.accountError, true);
        assert.notEqual(err.hosterTransient, true);
        assert.equal(classifyAccountFailure(err), 'manual');
        return true;
      }
    );
    assert.equal(calls, 1);

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      return makeResponse({ status: 400, msg: 'Not enough disk space' }, 200);
    };

    await assert.rejects(
      () => getUploadServer(hosterName, config, 'full-key'),
      (err) => {
        assert.equal(err.accountError, true);
        assert.equal(err.storageFull, true);
        assert.notEqual(err.hosterTransient, true);
        assert.equal(classifyAccountFailure(err), 'storage-exhausted');
        return true;
      }
    );
    assert.equal(calls, 1);

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      return makeResponse({ status: 429, msg: 'Too Many Requests' }, 429);
    };

    await assert.rejects(
      () => getUploadServer(hosterName, config, 'limited-key'),
      (err) => {
        assert.match(err.message, /\b429\b/);
        assert.equal(err.accountError, true);
        assert.notEqual(err.hosterTransient, true);
        assert.equal(classifyAccountFailure(err), 'cooldown');
        return true;
      }
    );
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
    LAST_UPLOAD_SERVERS.delete(hosterName);
  }
});

test('getUploadServer keeps hosterTransient for genuine transient server lookup failures', async () => {
  const { getUploadServer, LAST_UPLOAD_SERVERS, SERVER_LOOKUP_RETRY } = hosters.__test;
  const originalFetch = global.fetch;
  const prevAttempts = SERVER_LOOKUP_RETRY.attempts;
  const prevDelay = SERVER_LOOKUP_RETRY.delayMs;
  const hosterName = 'doodstream.com';
  const config = hosters.HOSTER_CONFIGS[hosterName];
  LAST_UPLOAD_SERVERS.delete(hosterName);
  SERVER_LOOKUP_RETRY.attempts = 2;
  SERVER_LOOKUP_RETRY.delayMs = 1;

  try {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return makeResponse({ status: 200, msg: 'No servers available for uploads', result: null }, 200);
    };

    await assert.rejects(
      () => getUploadServer(hosterName, config, 'valid-key'),
      (err) => {
        assert.equal(err.hosterTransient, true);
        assert.notEqual(err.accountError, true);
        assert.equal(classifyAccountFailure(err), 'none');
        return true;
      }
    );
    assert.equal(calls, 2);
  } finally {
    global.fetch = originalFetch;
    SERVER_LOOKUP_RETRY.attempts = prevAttempts;
    SERVER_LOOKUP_RETRY.delayMs = prevDelay;
    LAST_UPLOAD_SERVERS.delete(hosterName);
  }
});

test('uploadFile throws immediately without 30s polling on HTTP 200 storage-full payload.msg', async () => {
  const originalFetch = global.fetch;
  const { LAST_UPLOAD_SERVERS } = hosters.__test;
  const tmpFile = path.join(os.tmpdir(), `mhu-failover-${Date.now()}.bin`);
  fs.writeFileSync(tmpFile, Buffer.from('test-video-bytes'));

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 200, msg: 'Not enough disk space' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const uploadEndpoint = `http://127.0.0.1:${port}/upload`;

  try {
    LAST_UPLOAD_SERVERS.delete('doodstream.com');
    global.fetch = async (url) => {
      if (String(url).includes('/v2/uploads')) {
        return makeResponse({ error: { code: 'no_space', message: 'Not enough disk space' } }, 409);
      }
      return makeResponse({ status: 200, result: uploadEndpoint }, 200);
    };

    const startedAt = Date.now();
    await assert.rejects(
      () => hosters.uploadFile('doodstream.com', tmpFile, 'test-key', null, null, null, { doodBaseline: new Set() }),
      (err) => {
        assert.match(err.message, /Not enough disk space/i);
        assert.equal(err.accountError, true);
        assert.equal(err.storageFull, true);
        assert.equal(classifyAccountFailure(err), 'storage-exhausted');
        return true;
      }
    );
    await assert.rejects(
      () => hosters.uploadFile('byse.sx', tmpFile, 'test-key', null, null, null, { byseBaseline: new Set() }),
      (err) => {
        assert.match(err.message, /no_space|Not enough disk space/i);
        assert.equal(err.accountError, true);
        assert.equal(err.storageFull, true);
        assert.equal(classifyAccountFailure(err), 'storage-exhausted');
        return true;
      }
    );
    assert.ok(Date.now() - startedAt < 2000);
  } finally {
    global.fetch = originalFetch;
    LAST_UPLOAD_SERVERS.delete('doodstream.com');
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpFile, { force: true });
  }
});

test('parseByseResult tags storageFull and accountError on per-file disk full status', () => {
  assert.throws(
    () => hosters.__test.parseByseResult({ files: [{ filecode: '', status: 'Not enough disk space' }] }),
    (err) => {
      assert.equal(err.accountError, true);
      assert.equal(err.storageFull, true);
      assert.equal(classifyAccountFailure(err), 'storage-exhausted');
      return true;
    }
  );
});

test('VoeUploader._getDeliveryNode preserves data.message/error and tags storage/account errors', async () => {
  const uploader = new VoeUploader();

  uploader._fetch = async () => makeResponse({
    success: false,
    message: 'Maximum storage space of the account used up.'
  }, 200);

  await assert.rejects(
    () => uploader._getDeliveryNode('csrf-1'),
    (err) => {
      assert.match(err.message, /Maximum storage space/i);
      assert.equal(err.accountError, true);
      assert.equal(err.storageFull, true);
      assert.equal(classifyAccountFailure(err), 'storage-exhausted');
      return true;
    }
  );

  uploader._fetch = async () => makeResponse({
    success: false,
    error: 'Account suspended'
  }, 403);

  await assert.rejects(
    () => uploader._getDeliveryNode('csrf-2'),
    (err) => {
      assert.match(err.message, /Account suspended/i);
      assert.equal(err.accountError, true);
      assert.notEqual(err.storageFull, true);
      assert.equal(classifyAccountFailure(err), 'manual');
      return true;
    }
  );

  uploader._fetch = async () => makeResponse({
    success: false,
    message: 'Too many requests'
  }, 429);

  await assert.rejects(
    () => uploader._getDeliveryNode('csrf-3'),
    (err) => {
      assert.match(err.message, /Too many requests/i);
      assert.equal(err.accountError, true);
      assert.equal(classifyAccountFailure(err), 'cooldown');
      return true;
    }
  );
});

test('checkVoeRemoteStorage and deriveVoeApiKey throw tagged storageFull error when VOE account is full', async () => {
  clearVoeApiKeyCache();
  const fullHtml = makeVoeSidebarHtml('24.48 TB', '24.48 TB', 'fullkey1234567890abcd');
  const okHtml = makeVoeSidebarHtml('2.00 TB', '12.00 TB', 'goodkey1234567890abcd');

  const fakeUploader = {
    cookies: new Map([['voe_session', 'abc']]),
    _cookieHeader() {
      return 'voe_session=abc';
    }
  };

  await assert.rejects(
    () => checkVoeRemoteStorage(
      { id: 'voe-full-1' },
      1024 * 1024,
      {
        voeUploader: fakeUploader,
        fetchImpl: async () => makeResponse(fullHtml, 200)
      }
    ),
    (err) => {
      assert.equal(err.storageFull, true);
      assert.equal(err.storageExhausted, true);
      assert.equal(err.accountError, true);
      assert.equal(err.remoteErrorCode, 'storageFull');
      assert.equal(classifyAccountFailure(err), 'storage-exhausted');
      return true;
    }
  );

  const okCheck = await checkVoeRemoteStorage(
    { id: 'voe-ok-1' },
    1024 * 1024,
    {
      voeUploader: fakeUploader,
      fetchImpl: async () => makeResponse(okHtml, 200)
    }
  );
  assert.equal(okCheck.checked, true);
  assert.equal(okCheck.isFull, false);

  clearVoeApiKeyCache('voe-full-2');
  await assert.rejects(
    () => deriveVoeApiKey(
      { id: 'voe-full-2' },
      {
        voeUploader: fakeUploader,
        fileSize: 1024 * 1024,
        fetchImpl: async () => makeResponse(fullHtml, 200)
      }
    ),
    (err) => {
      assert.equal(err.storageFull, true);
      assert.equal(err.storageExhausted, true);
      assert.equal(err.accountError, true);
      assert.equal(err.remoteErrorCode, 'storageFull');
      return true;
    }
  );

  clearVoeApiKeyCache();
});

test('classifyVoeRemoteError handles 429, banned/suspended/disabled, Speicherplatz voll, and disk vs non-storage quota', () => {
  const rateErr = classifyVoeRemoteError('Too many requests', { httpStatus: 429 });
  assert.equal(rateErr.accountError, true);
  assert.equal(rateErr.remoteErrorCode, 'rateLimit');
  assert.notEqual(rateErr.storageFull, true);

  const bannedErr = classifyVoeRemoteError('Account banned by admin');
  assert.equal(bannedErr.accountError, true);
  assert.equal(bannedErr.remoteErrorCode, 'accountDisabled');
  assert.notEqual(bannedErr.storageFull, true);

  const disabledErr = classifyVoeRemoteError('Remote upload disabled for user');
  assert.equal(disabledErr.accountError, true);
  assert.equal(disabledErr.remoteErrorCode, 'accountDisabled');

  const deFullErr = classifyVoeRemoteError('Speicherplatz voll');
  assert.equal(deFullErr.storageFull, true);
  assert.equal(deFullErr.storageExhausted, true);
  assert.equal(deFullErr.accountError, true);
  assert.equal(deFullErr.remoteErrorCode, 'storageFull');

  const diskQuotaErr = classifyVoeRemoteError('Disk quota exceeded');
  assert.equal(diskQuotaErr.storageFull, true);
  assert.equal(diskQuotaErr.storageExhausted, true);
  assert.equal(diskQuotaErr.accountError, true);
  assert.equal(diskQuotaErr.remoteErrorCode, 'storageFull');

  const apiQuotaErr = classifyVoeRemoteError('API quota exceeded');
  assert.notEqual(apiQuotaErr.storageFull, true);
  assert.equal(apiQuotaErr.accountError, true);
  assert.equal(apiQuotaErr.remoteErrorCode, 'rateLimit');

  const megaQuotaErr = classifyVoeRemoteError('Mega transfer quota exceeded');
  assert.notEqual(megaQuotaErr.storageFull, true);
  assert.equal(megaQuotaErr.megaQuota, true);
  assert.equal(megaQuotaErr.remoteErrorCode, 'megaQuota');
});

test('classifyByseRemoteError handles account full/banned/disabled/Speicherplatz voll/429 and nonStorageQuota guard', () => {
  for (const msg of ['Account full', 'Account voll', 'Speicherplatz voll', 'Disk quota exceeded', 'Quota exceeded']) {
    const err = classifyByseRemoteError(msg);
    assert.equal(err.storageFull, true, `expected storageFull for: ${msg}`);
    assert.equal(err.storageExhausted, true, `expected storageExhausted for: ${msg}`);
    assert.equal(err.accountError, true, `expected accountError for: ${msg}`);
    assert.equal(err.remoteErrorCode, 'storageFull', `expected storageFull code for: ${msg}`);
  }

  for (const msg of ['Account banned', 'Account suspended', 'Account disabled', 'Account gesperrt']) {
    const err = classifyByseRemoteError(msg);
    assert.equal(err.accountError, true, `expected accountError for: ${msg}`);
    assert.notEqual(err.storageFull, true, `expected non-storageFull for: ${msg}`);
    assert.equal(err.remoteErrorCode, 'accountDisabled', `expected accountDisabled for: ${msg}`);
  }

  const rateErr = classifyByseRemoteError('HTTP 429 rate limit exceeded', { httpStatus: 429 });
  assert.equal(rateErr.accountError, true);
  assert.notEqual(rateErr.storageFull, true);
  assert.equal(rateErr.remoteErrorCode, 'rateLimit');
  assert.equal(classifyAccountFailure(rateErr), 'cooldown');

  for (const msg of ['API quota exceeded', 'Request quota exceeded', 'Bandwidth quota exceeded', 'Daily quota reached']) {
    const err = classifyByseRemoteError(msg);
    assert.notEqual(err.storageFull, true, `expected non-storageFull for: ${msg}`);
    assert.equal(err.accountError, true, `expected accountError for: ${msg}`);
    assert.equal(err.remoteErrorCode, 'rateLimit', `expected rateLimit for: ${msg}`);
    assert.equal(classifyAccountFailure(err), 'cooldown', `expected cooldown for: ${msg}`);
  }
});

test('VidmolyUploader tags UPLOAD_DISABLED and DISK_FULL and classifies login HTTP 429 as cooldown', async () => {
  const uploader = new VidmolyUploader();

  uploader._fetch = async () => makeResponse({ message: 'UPLOAD_DISABLED' }, 403);
  await assert.rejects(
    () => uploader.getUploadParams(),
    (err) => {
      assert.match(err.message, /Upload für diesen Account deaktiviert/);
      assert.equal(err.accountError, true);
      assert.equal(classifyAccountFailure(err), 'manual');
      return true;
    }
  );

  uploader._fetch = async () => makeResponse({ message: 'DISK_FULL' }, 400);
  await assert.rejects(
    () => uploader.getUploadParams(),
    (err) => {
      assert.equal(err.accountError, true);
      assert.equal(err.storageFull, true);
      assert.equal(classifyAccountFailure(err), 'storage-exhausted');
      return true;
    }
  );

  uploader._fetch = async () => makeResponse({ message: 'Forbidden' }, 403);
  await assert.rejects(
    () => uploader.getUploadParams(),
    (err) => {
      assert.equal(err.accountError, true);
      assert.equal(classifyAccountFailure(err), 'manual');
      return true;
    }
  );

  uploader._fetch = async (url) => {
    if (String(url).includes('/api/auth/login')) {
      return makeResponse({ message: 'Too Many Requests' }, 429);
    }
    return makeResponse('', 200);
  };
  await assert.rejects(
    () => uploader.login('user', 'pass'),
    (err) => {
      assert.match(err.message, /HTTP 429/);
      assert.equal(classifyAccountFailure(err), 'cooldown');
      return true;
    }
  );
});
