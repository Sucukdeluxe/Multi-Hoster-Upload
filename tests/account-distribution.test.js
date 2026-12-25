'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createAccountCooldownController,
  createAccountPicker,
  createStorageRecheck,
  selectFallbackAccount
} = require('../lib/account-rotation');
const { getVoeStorageBytes } = require('../lib/voe-account-storage');
const UploadManager = require('../lib/upload-manager');

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const HOSTER = 'byse.sx';
const accounts = ['a', 'b', 'c'].map(id => ({ id, enabled: true, authType: 'api', apiKey: `key-${id}` }));

function storage(freeBytes, totalBytes = 10 * TIB) {
  return { totalBytes, freeBytes, usedBytes: totalBytes - freeBytes };
}

function setupRecheck(readings) {
  const cleared = [];
  const recovered = [];
  const failures = [];
  const cooldowns = createAccountCooldownController({ onClearAccount: (hoster, id) => cleared.push(`${hoster}:${id}`) });
  const recheck = createStorageRecheck({
    cooldowns,
    readStorage: async (hoster, id) => {
      const value = readings[id];
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? value() : value;
    },
    onRecovered: (hoster, id) => recovered.push(`${hoster}:${id}`),
    onError: (hoster, id, error) => failures.push(`${id}: ${error.message}`)
  });
  return { cooldowns, recheck, cleared, recovered, failures };
}

test('a full account gets files again as soon as it has room', async () => {
  const readings = { a: storage(0) };
  const { cooldowns, recheck, cleared, recovered } = setupRecheck(readings);
  cooldowns.markFailure({ hoster: HOSTER, accountId: 'a', mode: 'storage-exhausted' });
  const pick = createAccountPicker({
    hosters: { [HOSTER]: accounts },
    hosterSettings: { [HOSTER]: { rotateAccounts: true } },
    hasCreds: () => true,
    cooldownController: cooldowns
  });
  const take = count => Array.from({ length: count }, () => pick(HOSTER).id).sort().join('');

  await recheck();
  assert.equal(take(6), 'bbbccc');
  assert.deepEqual(recovered, []);

  readings.a = storage(2 * TIB);
  await recheck();
  assert.equal(take(6), 'aabbcc');
  assert.deepEqual(recovered, [`${HOSTER}:a`]);
  assert.deepEqual(cleared, [`${HOSTER}:a`]);
  cooldowns.dispose();
});

test('a nearly full account stays out until there is room for more than a few files', async () => {
  const readings = { a: storage(8 * GIB), b: storage(8 * GIB, 100 * GIB) };
  const { cooldowns, recheck, recovered } = setupRecheck(readings);
  for (const id of ['a', 'b']) cooldowns.markFailure({ hoster: HOSTER, accountId: id, mode: 'storage-exhausted' });
  await recheck();
  assert.deepEqual(recovered, [`${HOSTER}:b`]);
  readings.a = storage(60 * GIB);
  await recheck();
  assert.deepEqual(recovered, [`${HOSTER}:b`, `${HOSTER}:a`]);
  cooldowns.dispose();
});

test('without a known limit an account returns only after files were deleted', async () => {
  const readings = { a: { usedBytes: 5 * TIB, totalBytes: null, freeBytes: null } };
  const { cooldowns, recheck, recovered } = setupRecheck(readings);
  cooldowns.markFailure({ hoster: HOSTER, accountId: 'a', mode: 'storage-exhausted' });
  await recheck();
  await recheck();
  assert.deepEqual(recovered, []);
  readings.a = { usedBytes: 4 * TIB, totalBytes: null, freeBytes: null };
  await recheck();
  assert.deepEqual(recovered, [`${HOSTER}:a`]);
  cooldowns.dispose();
});

test('only full accounts are checked, and one failing check does not stop the others', async () => {
  const readings = { a: new Error('HTTP 502'), b: storage(TIB), c: storage(TIB) };
  const { cooldowns, recheck, recovered, failures } = setupRecheck(readings);
  cooldowns.markFailure({ hoster: HOSTER, accountId: 'a', mode: 'storage-exhausted' });
  cooldowns.markFailure({ hoster: HOSTER, accountId: 'b', mode: 'storage-exhausted' });
  cooldowns.markFailure({ hoster: HOSTER, accountId: 'c', mode: 'manual' });
  await Promise.all([recheck(), recheck()]);
  assert.deepEqual(recovered, [`${HOSTER}:b`]);
  assert.deepEqual(failures, ['a: HTTP 502']);
  assert.equal(cooldowns.getState(HOSTER, 'a').mode, 'storage-exhausted');
  assert.equal(cooldowns.getState(HOSTER, 'c').mode, 'manual');
  cooldowns.dispose();
});

test('VOE storage is readable in bytes', () => {
  assert.deepEqual(getVoeStorageBytes({ used: { value: 1, unit: 'TB' }, total: { value: 3, unit: 'TB' }, unitBase: 1024 }), {
    usedBytes: TIB, totalBytes: 3 * TIB, freeBytes: 2 * TIB
  });
  assert.equal(getVoeStorageBytes(null), null);
});

test('without rotation the fallback stays the preferred account', () => {
  const options = { accounts, hoster: HOSTER, currentAccountId: 'a', failedKeys: new Set([`${HOSTER}:a`]) };
  assert.equal(selectFallbackAccount({ ...options, preferredAccountId: 'c' }).id, 'c');
  assert.equal(selectFallbackAccount(options).id, 'b');
});

async function uploadWhileFirstAccountIsFull(rotateAccounts) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mhu-distribution-'));
  const uploaded = {};
  const manager = new UploadManager(
    { [HOSTER]: { rotateAccounts, parallelCount: 5, retries: 0 } },
    {},
    { [HOSTER]: accounts },
    { checkByseStorage: async account => ({ isFull: account.id === 'a' }) }
  );
  manager._executeUpload = async task => {
    uploaded[task.accountId] = (uploaded[task.accountId] || 0) + 1;
    return { download_url: `https://byse.sx/d/${uploaded[task.accountId]}${task.accountId}`, embed_url: null, file_code: `${task.accountId}${uploaded[task.accountId]}` };
  };
  manager.on('account-failed', () => manager.switchAccount(HOSTER, accounts[1]));
  try {
    const tasks = Array.from({ length: 30 }, (_, index) => {
      const file = path.join(directory, `video-${index}.mkv`);
      fs.writeFileSync(file, Buffer.alloc(64, index + 1));
      const account = accounts[index % 3];
      return { file, jobId: `job-${index}`, hoster: HOSTER, accountId: account.id, authType: 'api', apiKey: account.apiKey };
    });
    await manager.startBatch(tasks, { primeOverrides: [[HOSTER, accounts[1]]] });
  } finally {
    manager.dispose?.();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return uploaded;
}

test('files of an account that is full are split evenly between the others', async () => {
  assert.deepEqual(await uploadWhileFirstAccountIsFull(true), { b: 15, c: 15 });
});

test('with rotation switched off they all go to the next account', async () => {
  assert.deepEqual(await uploadWhileFirstAccountIsFull(false), { b: 20, c: 10 });
});
