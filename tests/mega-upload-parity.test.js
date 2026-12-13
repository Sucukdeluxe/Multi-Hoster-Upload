'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const UploadManager = require('../lib/upload-manager');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMegaTask(index, hoster, account, extra = {}) {
  const nodeId = `PARITY${String(index).padStart(4, '0')}`;
  const canonicalFileKey = `mega://file/${nodeId}`;
  return {
    jobId: `job-${index}-${hoster}`,
    hoster,
    accountId: account.id,
    accountLabel: account.label || '',
    authType: account.authType || '',
    username: account.username,
    password: account.password,
    apiKey: account.apiKey,
    file: canonicalFileKey,
    sourceType: 'mega',
    megaMeta: {
      nodeId,
      folderId: null,
      fileName: `Episode_${String(index).padStart(2, '0')}.mkv`,
      fileSize: 4096,
      sourceKind: 'file',
      canonicalFileKey,
      rawUrl: `https://mega.nz/file/${nodeId}#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      redactedUrl: `https://mega.nz/file/${nodeId}#<redacted>`
    },
    ...extra
  };
}

function makeVoeConfirmation(fileCode) {
  return {
    file_code: fileCode,
    download_url: `https://voe.sx/${fileCode}`,
    embed_url: `https://voe.sx/e/${fileCode}`
  };
}

function makeByseConfirmation(fileCode) {
  return {
    file_code: fileCode,
    download_url: `https://byse.sx/${fileCode}`,
    embed_url: `https://byse.sx/e/${fileCode}`
  };
}

test('VOE Native: preflight storage full marks storage-exhausted and rotates to Acc 2 without local download', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const voeAcc2 = { id: 'voe-2', label: 'VOE 2', authType: 'login', username: 'u2@example.com', password: 'p2' };
  const submittedAccounts = [];
  const pausedEvents = [];
  const failedEvents = [];
  let downloadCalls = 0;

  const manager = new UploadManager(
    { 'voe.sx': { parallelCount: 2, retries: 1 } },
    { mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc1, voeAcc2] },
    {
      checkVoeStorage: async (account) => ({ isFull: account.id === 'voe-1' }),
      deriveVoeApiKey: async (account) => `key-${account.id}`,
      submitVoeRemoteUpload: async (account) => {
        submittedAccounts.push(account.id);
        return { queueId: `q-${account.id}`, fileCode: `fc${account.id.replace('-', '')}`, submittedAt: Date.now() };
      },
      createVoeRemotePoller: () => ({
        track: async ({ fileCode }) => makeVoeConfirmation(fileCode),
        stop: () => {}
      }),
      downloadMegaFileToPath: async () => {
        downloadCalls++;
        throw new Error('local download must not be called');
      }
    }
  );

  manager.on('account-paused', (ev) => pausedEvents.push(ev));
  manager.on('account-failed', (ev) => failedEvents.push(ev));

  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([makeMegaTask(1, 'voe.sx', voeAcc1)]);

  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(downloadCalls, 0);
  assert.deepEqual(submittedAccounts, ['voe-2']);
  assert.equal(pausedEvents.length, 1);
  assert.deepEqual(pausedEvents[0], { hoster: 'voe.sx', accountId: 'voe-1', mode: 'storage-exhausted' });
  assert.deepEqual(failedEvents, [{ hoster: 'voe.sx', accountId: 'voe-1' }]);
  assert.equal(summary.files[0].results[0].accountId, 'voe-2');
});

test('VOE Native: runtime storageFull in poller marks storage-exhausted, clears cache, re-acquires slots, and rotates to Acc 2 without local download', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const voeAcc2 = { id: 'voe-2', label: 'VOE 2', authType: 'login', username: 'u2@example.com', password: 'p2' };
  const submittedAccounts = [];
  const clearedVoeCache = [];
  const activeSlotsOnSubmit = [];
  let downloadCalls = 0;

  const manager = new UploadManager(
    { 'voe.sx': { parallelCount: 1, retries: 1 } },
    { parallelUploadCount: 1, mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc1, voeAcc2] },
    {
      clearVoeStorageCache: (accountId) => clearedVoeCache.push(accountId),
      deriveVoeApiKey: async (account) => `key-${account.id}`,
      submitVoeRemoteUpload: async (account) => {
        submittedAccounts.push(account.id);
        activeSlotsOnSubmit.push({
          accountId: account.id,
          hosterActive: manager.semaphores['voe.sx'].active,
          globalActive: manager.globalSemaphore.active
        });
        return { queueId: `q-${account.id}`, fileCode: `fc${account.id.replace('-', '')}`, submittedAt: Date.now() };
      },
      createVoeRemotePoller: () => ({
        track: async ({ account, fileCode }) => {
          if (account.id === 'voe-1') {
            const err = new Error('Speicherplatz voll');
            err.storageFull = true;
            err.accountError = true;
            throw err;
          }
          return makeVoeConfirmation(fileCode);
        },
        stop: () => {}
      }),
      downloadMegaFileToPath: async () => {
        downloadCalls++;
        throw new Error('local download must not be called');
      }
    }
  );

  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([makeMegaTask(2, 'voe.sx', voeAcc1)]);

  assert.equal(summary.succeeded, 1);
  assert.equal(downloadCalls, 0);
  assert.deepEqual(submittedAccounts, ['voe-1', 'voe-2']);
  assert.deepEqual(clearedVoeCache, ['voe-1']);
  assert.deepEqual(activeSlotsOnSubmit, [
    { accountId: 'voe-1', hosterActive: 1, globalActive: 1 },
    { accountId: 'voe-2', hosterActive: 1, globalActive: 1 }
  ]);
  assert.equal(manager.semaphores['voe.sx'].active, 0);
  assert.equal(manager.globalSemaphore.active, 0);
});

test('VOE Native: untagged VoeUploader.login error and 429 rate-limit rotate to Acc 2 instead of falling back onto Acc 1', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const voeAcc2 = { id: 'voe-2', label: 'VOE 2', authType: 'login', username: 'u2@example.com', password: 'p2' };
  const voeAcc3 = { id: 'voe-3', label: 'VOE 3', authType: 'login', username: 'u3@example.com', password: 'p3' };
  const pausedEvents = [];
  let downloadCalls = 0;

  const manager = new UploadManager(
    { 'voe.sx': { parallelCount: 2, retries: 1 } },
    { mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc1, voeAcc2, voeAcc3] },
    {
      deriveVoeApiKey: async (account) => {
        if (account.id === 'voe-1') {
          throw new Error('VOE Login fehlgeschlagen: Falscher Username oder Passwort');
        }
        if (account.id === 'voe-2') {
          throw new Error('HTTP 429 Too Many Requests');
        }
        return `key-${account.id}`;
      },
      submitVoeRemoteUpload: async (account) => ({
        queueId: `q-${account.id}`,
        fileCode: 'voeacc3ok01',
        submittedAt: Date.now()
      }),
      createVoeRemotePoller: () => ({
        track: async ({ fileCode }) => makeVoeConfirmation(fileCode),
        stop: () => {}
      }),
      downloadMegaFileToPath: async () => {
        downloadCalls++;
        throw new Error('local download must not be called');
      }
    }
  );

  manager.on('account-paused', (ev) => pausedEvents.push(ev));
  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([makeMegaTask(3, 'voe.sx', voeAcc1)]);

  assert.equal(summary.succeeded, 1);
  assert.equal(downloadCalls, 0);
  assert.equal(summary.files[0].results[0].accountId, 'voe-3');
  assert.deepEqual(pausedEvents, [
    { hoster: 'voe.sx', accountId: 'voe-1', mode: 'manual' },
    { hoster: 'voe.sx', accountId: 'voe-2', mode: 'cooldown' }
  ]);
});

test('VOE Native: skips remoteResume on already-failed account and clears remoteJobMeta on fallback', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const voeAcc2 = { id: 'voe-2', label: 'VOE 2', authType: 'login', username: 'u2@example.com', password: 'p2' };
  const trackedCalls = [];
  const submittedAccounts = [];

  const manager = new UploadManager(
    { 'voe.sx': { parallelCount: 2, retries: 0 } },
    { mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc1, voeAcc2] },
    {
      deriveVoeApiKey: async (account) => `key-${account.id}`,
      submitVoeRemoteUpload: async (account) => {
        submittedAccounts.push(account.id);
        return { queueId: 'q-fresh', fileCode: 'voefresh001', submittedAt: Date.now() };
      },
      createVoeRemotePoller: () => ({
        track: async ({ account, queueId, fileCode }) => {
          trackedCalls.push({ accountId: account.id, queueId, fileCode });
          return makeVoeConfirmation(fileCode);
        },
        stop: () => {}
      })
    }
  );

  const task = makeMegaTask(4, 'voe.sx', voeAcc2, {
    remoteResume: { remoteJobId: 'q-stale', fileCode: 'voestale01', accountId: 'voe-1', submittedAt: Date.now() - 1000 }
  });

  await manager.startBatch([task], { primeFailedAccounts: ['voe.sx:voe-1'] });

  assert.deepEqual(submittedAccounts, ['voe-2']);
  assert.deepEqual(trackedCalls, [{ accountId: 'voe-2', queueId: 'q-fresh', fileCode: 'voefresh001' }]);

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-voe-fb-'));
  try {
    const progressEvents = [];
    const manager2 = new UploadManager(
      { 'voe.sx': { parallelCount: 1, retries: 0 } },
      { mega: { preferVoeNative: true, byseViaVoeChain: false, smartProxyEnabled: false, tempDir: tempRoot } },
      { 'voe.sx': [voeAcc2] },
      {
        deriveVoeApiKey: async () => 'key-voe-2',
        submitVoeRemoteUpload: async () => ({ queueId: 'q-fb', fileCode: 'voefb0001', submittedAt: Date.now() }),
        createVoeRemotePoller: () => ({
          track: async () => {
            const err = new Error('remote source unreachable');
            err.remoteErrorCode = 'remoteFailed';
            throw err;
          },
          stop: () => {}
        }),
        downloadMegaFileToPath: async (meta, destPath) => {
          await fsp.mkdir(path.dirname(destPath), { recursive: true });
          await fsp.writeFile(destPath, Buffer.alloc(4096, 0x42));
          return { filePath: destPath, fileSize: 4096, fileName: meta.fileName };
        }
      }
    );
    manager2._executeUpload = async () => makeVoeConfirmation('voelocal01');
    manager2.on('progress', (ev) => progressEvents.push(ev));

    await manager2.startBatch([makeMegaTask(5, 'voe.sx', voeAcc2)]);

    const clearedMeta = progressEvents.some((ev) => Object.prototype.hasOwnProperty.call(ev, 'remoteJobMeta') && ev.remoteJobMeta === null);
    assert.equal(clearedMeta, true);
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test('BYSE Chain: Acc 1 marked storage-exhausted while waiting on VOE swaps immediately to Acc 2 before BYSE submit', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const byseAcc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'byse-key-1' };
  const byseAcc2 = { id: 'byse-2', label: 'BYSE 2', authType: 'api', apiKey: 'byse-key-2' };
  const voeGate = createDeferred();
  const byseSubmittedAccounts = [];
  const byseCheckedAccounts = [];
  const rotLogs = [];
  let activeCountDuringByse = 0;
  const transferEvents = [];

  const manager = new UploadManager(
    {
      'voe.sx': { parallelCount: 2, retries: 0 },
      'byse.sx': { parallelCount: 2, retries: 0 }
    },
    { mega: { preferVoeNative: true, byseViaVoeChain: true } },
    {
      'voe.sx': [voeAcc1],
      'byse.sx': [byseAcc1, byseAcc2]
    },
    {
      checkByseStorage: async (account) => {
        byseCheckedAccounts.push(account.id);
        return { isFull: false };
      },
      deriveVoeApiKey: async () => 'voe-key-1',
      submitVoeRemoteUpload: async () => ({ queueId: 'q-1', fileCode: 'voechain01', submittedAt: Date.now() }),
      createVoeRemotePoller: () => ({
        track: async () => {
          await voeGate.promise;
          return makeVoeConfirmation('voechain01');
        },
        stop: () => {}
      }),
      waitForVoeEncodingReady: async () => makeVoeConfirmation('voechain01'),
      submitByseRemoteUpload: async (account) => {
        byseSubmittedAccounts.push(account.id);
        activeCountDuringByse = manager.getActiveJobCount();
        return { fileCode: 'bysechain1', submittedAt: Date.now() };
      },
      pollByseRemoteUpload: async () => makeByseConfirmation('bysechain1')
    }
  );

  manager.on('rot-log', (ev) => rotLogs.push(ev));
  manager.on('statistics-transfer', (ev) => transferEvents.push(ev));

  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  const voeTask = makeMegaTask(6, 'voe.sx', voeAcc1);
  const byseTask = makeMegaTask(6, 'byse.sx', byseAcc1);

  const batchPromise = manager.startBatch([voeTask, byseTask]);
  await new Promise((r) => setTimeout(r, 30));
  manager.primeFailedAccount('byse.sx', 'byse-1');
  voeGate.resolve();
  await batchPromise;

  assert.equal(summary.succeeded, 2);
  assert.deepEqual(byseCheckedAccounts, ['byse-2']);
  assert.deepEqual(byseSubmittedAccounts, ['byse-2']);
  assert.ok(activeCountDuringByse >= 1);
  assert.equal(manager.getActiveJobCount(), 0);
  assert.equal(manager.sessionBytes, 8192);
  assert.equal(
    transferEvents.filter((e) => e.hoster === 'byse.sx').reduce((sum, e) => sum + e.bytes, 0),
    4096
  );
  assert.ok(rotLogs.some((e) => e.event === 'pre-job-swap' && e.stage === 'mega-byse-chain' && e.toAccountId === 'byse-2'));
});

test('BYSE Chain: runtime storageFull clears BYSE storage cache, logs mega-byse-remote-rotate, and rotates to Acc 2', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const byseAcc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'byse-key-1' };
  const byseAcc2 = { id: 'byse-2', label: 'BYSE 2', authType: 'api', apiKey: 'byse-key-2' };
  const clearedByseCache = [];
  const rotLogs = [];
  const byseSubmitted = [];

  const manager = new UploadManager(
    {
      'voe.sx': { parallelCount: 2, retries: 0 },
      'byse.sx': { parallelCount: 2, retries: 0 }
    },
    { mega: { preferVoeNative: true, byseViaVoeChain: true } },
    {
      'voe.sx': [voeAcc1],
      'byse.sx': [byseAcc1, byseAcc2]
    },
    {
      clearByseStorageCache: (accountId) => clearedByseCache.push(accountId),
      deriveVoeApiKey: async () => 'voe-key-1',
      submitVoeRemoteUpload: async () => ({ queueId: 'q-1', fileCode: 'voechain02', submittedAt: Date.now() }),
      createVoeRemotePoller: () => ({
        track: async () => makeVoeConfirmation('voechain02'),
        stop: () => {}
      }),
      waitForVoeEncodingReady: async () => makeVoeConfirmation('voechain02'),
      submitByseRemoteUpload: async (account) => {
        byseSubmitted.push(account.id);
        if (account.id === 'byse-1') {
          throw new Error('not enough disk space');
        }
        return { fileCode: 'bysechain2', submittedAt: Date.now() };
      },
      pollByseRemoteUpload: async () => makeByseConfirmation('bysechain2')
    }
  );

  manager.on('rot-log', (ev) => rotLogs.push(ev));
  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([
    makeMegaTask(7, 'voe.sx', voeAcc1),
    makeMegaTask(7, 'byse.sx', byseAcc1)
  ]);

  assert.equal(summary.succeeded, 2);
  assert.deepEqual(byseSubmitted, ['byse-1', 'byse-2']);
  assert.deepEqual(clearedByseCache, ['byse-1']);
  assert.ok(rotLogs.some((e) => e.event === 'mega-byse-remote-rotate' && e.fromAccountId === 'byse-1' && e.toAccountId === 'byse-2'));
});

test('Staged Mega (BYSE and Vidmoly): Acc 1 storage-exhausted immediately rotates to Acc 2 using the SAME staged file without re-downloading', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-staged-parity-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const byseAcc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'bk1' };
  const byseAcc2 = { id: 'byse-2', label: 'BYSE 2', authType: 'api', apiKey: 'bk2' };
  const vidAcc1 = { id: 'vid-1', label: 'Vid 1', authType: 'login', username: 'v1', password: 'p1' };
  const vidAcc2 = { id: 'vid-2', label: 'Vid 2', authType: 'login', username: 'v2', password: 'p2' };

  let downloadCalls = 0;
  const clearedByseCache = [];
  const pausedEvents = [];
  const attempts = [];

  const manager = new UploadManager(
    {
      'byse.sx': { parallelCount: 1, retries: 2 },
      'vidmoly.me': { parallelCount: 1, retries: 2 }
    },
    {
      mega: {
        preferVoeNative: false,
        byseViaVoeChain: false,
        smartProxyEnabled: false,
        tempDir: tempRoot
      }
    },
    {
      'byse.sx': [byseAcc1, byseAcc2],
      'vidmoly.me': [vidAcc1, vidAcc2]
    },
    {
      clearByseStorageCache: (accountId) => clearedByseCache.push(accountId),
      downloadMegaFileToPath: async (meta, destPath) => {
        downloadCalls++;
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        await fsp.writeFile(destPath, Buffer.alloc(4096, 0x43));
        return { filePath: destPath, fileSize: 4096, fileName: meta.fileName };
      }
    }
  );

  manager._executeUpload = async (task) => {
    attempts.push({ hoster: task.hoster, accountId: task.accountId, file: task.file });
    if (task.hoster === 'byse.sx' && task.accountId === 'byse-1') {
      const err = new Error('not enough disk space');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    if (task.hoster === 'vidmoly.me' && task.accountId === 'vid-1') {
      const err = new Error('DISK_FULL: Speicherplatz voll');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    if (task.hoster === 'byse.sx') return makeByseConfirmation('bysestgd01');
    return { file_code: 'vidstgd01', download_url: 'https://vidmoly.me/w/vidstgd01', embed_url: 'https://vidmoly.me/embed-vidstgd01.html' };
  };

  manager.on('account-paused', (ev) => pausedEvents.push(ev));
  let summary = null;
  manager.on('batch-done', (s) => { summary = s; });

  await manager.startBatch([
    makeMegaTask(8, 'byse.sx', byseAcc1),
    makeMegaTask(8, 'vidmoly.me', vidAcc1)
  ]);

  assert.equal(summary.succeeded, 2);
  assert.equal(downloadCalls, 1);
  assert.deepEqual(clearedByseCache, ['byse-1']);
  const byseAttempts = attempts.filter((a) => a.hoster === 'byse.sx');
  const vidAttempts = attempts.filter((a) => a.hoster === 'vidmoly.me');
  assert.deepEqual(byseAttempts.map((a) => a.accountId), ['byse-1', 'byse-2']);
  assert.deepEqual(vidAttempts.map((a) => a.accountId), ['vid-1', 'vid-2']);
  assert.equal(byseAttempts[0].file, byseAttempts[1].file);
  assert.equal(vidAttempts[0].file, vidAttempts[1].file);
  assert.equal(byseAttempts[0].file, vidAttempts[0].file);
  assert.deepEqual(pausedEvents.sort((a, b) => a.hoster.localeCompare(b.hoster)), [
    { hoster: 'byse.sx', accountId: 'byse-1', mode: 'storage-exhausted' },
    { hoster: 'vidmoly.me', accountId: 'vid-1', mode: 'storage-exhausted' }
  ]);
});

test('selectUploadAuth is applied on failover so API accounts stay in API mode without leftover username/password', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-auth-parity-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const localFile = path.join(tempRoot, 'clip.mp4');
  await fsp.writeFile(localFile, Buffer.alloc(1024, 0x00));

  const doodAcc1 = { id: 'dood-1', label: 'Dood 1', authType: 'login', username: 'd1', password: 'p1' };
  const doodAcc2 = { id: 'dood-2', label: 'Dood 2', authType: 'api', apiKey: 'dood-api-2', username: 'leftover-u2', password: 'leftover-p2' };
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'v1', password: 'p1' };
  const voeAcc2 = { id: 'voe-2', label: 'VOE 2', authType: 'api', apiKey: 'voe-api-2', username: 'leftover-v2', password: 'leftover-vp2' };

  const observedDood = [];
  const manager = new UploadManager(
    { 'doodstream.com': { parallelCount: 1, retries: 0 } },
    {},
    { 'doodstream.com': [doodAcc1, doodAcc2], 'voe.sx': [voeAcc1, voeAcc2] }
  );

  manager._executeUpload = async (task) => {
    observedDood.push({
      accountId: task.accountId,
      accountLabel: task.accountLabel,
      authType: task.authType,
      username: task.username,
      password: task.password,
      apiKey: task.apiKey
    });
    if (task.accountId === 'dood-1') {
      const err = new Error('Maximum storage space reached');
      err.storageFull = true;
      err.accountError = true;
      throw err;
    }
    return { file_code: 'doodok001', download_url: 'https://dood.to/d/doodok001', embed_url: 'https://dood.to/e/doodok001' };
  };

  await manager.startBatch([{
    jobId: 'job-dood-auth',
    hoster: 'doodstream.com',
    accountId: doodAcc1.id,
    accountLabel: doodAcc1.label,
    authType: doodAcc1.authType,
    username: doodAcc1.username,
    password: doodAcc1.password,
    file: localFile
  }]);

  assert.equal(observedDood.length, 2);
  assert.deepEqual(observedDood[1], {
    accountId: 'dood-2',
    accountLabel: 'Dood 2',
    authType: 'api',
    username: undefined,
    password: undefined,
    apiKey: 'dood-api-2'
  });

  const voeTask = makeMegaTask(9, 'voe.sx', voeAcc1);
  manager.primeFailedAccount('voe.sx', 'voe-1');
  const swapped = manager._swapIfAccountFailed(voeTask, 'pre-job-swap', { jobId: voeTask.jobId });
  assert.equal(swapped, true);
  assert.equal(voeTask.accountId, 'voe-2');
  assert.equal(voeTask.accountLabel, 'VOE 2');
  assert.equal(voeTask.authType, 'api');
  assert.equal(voeTask.apiKey, 'voe-api-2');
  assert.equal(voeTask.username, undefined);
  assert.equal(voeTask.password, undefined);
});

test('VOE Native success records sessionBytes, emits statistics-transfer > 0, and populates activeJobs while running', async () => {
  const voeAcc1 = { id: 'voe-1', label: 'VOE 1', authType: 'login', username: 'u1@example.com', password: 'p1' };
  const trackGate = createDeferred();
  const transferEvents = [];
  let activeCountWhileRunning = 0;
  let activeDiagnosticsWhileRunning = 0;

  const manager = new UploadManager(
    { 'voe.sx': { parallelCount: 1, retries: 0 } },
    { mega: { preferVoeNative: true, byseViaVoeChain: false } },
    { 'voe.sx': [voeAcc1] },
    {
      deriveVoeApiKey: async () => 'voe-key-1',
      submitVoeRemoteUpload: async () => ({ queueId: 'q-stats', fileCode: 'voestats01', submittedAt: Date.now() }),
      createVoeRemotePoller: () => ({
        track: async ({ fileCode }) => {
          activeCountWhileRunning = manager.getActiveJobCount();
          activeDiagnosticsWhileRunning = manager.getDiagnostics().active;
          await trackGate.promise;
          return makeVoeConfirmation(fileCode);
        },
        stop: () => {}
      })
    }
  );

  manager.on('statistics-transfer', (ev) => transferEvents.push(ev));

  const batchPromise = manager.startBatch([makeMegaTask(10, 'voe.sx', voeAcc1)]);
  await new Promise((r) => setTimeout(r, 20));
  trackGate.resolve();
  await batchPromise;

  assert.equal(activeCountWhileRunning, 1);
  assert.equal(activeDiagnosticsWhileRunning, 1);
  assert.equal(manager.getActiveJobCount(), 0);
  assert.equal(manager.sessionBytes, 4096);
  assert.equal(manager.transferredBytes, 4096);
  assert.deepEqual(transferEvents, [{ hoster: 'voe.sx', bytes: 4096 }]);
});

test('_trySuspectRejectAlternates checks BYSE pre-upload storage and classifies account failures without accountError flag', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-suspect-parity-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  const localFile = path.join(tempRoot, 'video.mp4');
  await fsp.writeFile(localFile, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]));

  const byseAcc1 = { id: 'byse-1', label: 'BYSE 1', authType: 'api', apiKey: 'bk1' };
  const byseAcc2 = { id: 'byse-2', label: 'BYSE 2', authType: 'api', apiKey: 'bk2' };
  const byseAcc3 = { id: 'byse-3', label: 'BYSE 3', authType: 'api', apiKey: 'bk3' };
  const byseAcc4 = { id: 'byse-4', label: 'BYSE 4', authType: 'api', apiKey: 'bk4' };

  const storageChecked = [];
  const uploadAttempted = [];
  const pausedEvents = [];

  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [byseAcc1, byseAcc2, byseAcc3, byseAcc4] },
    {
      checkByseStorage: async (account) => {
        storageChecked.push(account.id);
        return { isFull: account.id === 'byse-2' };
      }
    }
  );

  manager._executeUpload = async (task) => {
    uploadAttempted.push(task.accountId);
    if (task.accountId === 'byse-3') {
      throw new Error('HTTP 429 Too Many Requests');
    }
    return makeByseConfirmation('bysesusp01');
  };

  manager.on('account-paused', (ev) => pausedEvents.push(ev));

  const task = {
    jobId: 'job-suspect',
    hoster: 'byse.sx',
    accountId: byseAcc1.id,
    accountLabel: byseAcc1.label,
    authType: byseAcc1.authType,
    apiKey: byseAcc1.apiKey,
    file: localFile
  };

  const alt = await manager._trySuspectRejectAlternates(task, {
    uploadId: 'u-susp',
    jobId: 'job-suspect',
    fileName: 'video.mp4',
    fileSize: 16,
    settings: { maxSpeedKbs: 0 },
    signal: new AbortController().signal,
    fileProbe: { ok: true, isVideoLike: true }
  });

  assert.ok(alt);
  assert.equal(alt.account.accountId, 'byse-4');
  assert.deepEqual(storageChecked, ['byse-2', 'byse-3', 'byse-4']);
  assert.deepEqual(uploadAttempted, ['byse-3', 'byse-4']);
  assert.deepEqual(pausedEvents, [
    { hoster: 'byse.sx', accountId: 'byse-2', mode: 'storage-exhausted' },
    { hoster: 'byse.sx', accountId: 'byse-3', mode: 'cooldown' }
  ]);
});
