'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const ConfigStore = require('../lib/config-store');
const FolderMonitor = require('../lib/folder-monitor');

async function createStore(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-load-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return new ConfigStore({ isPackaged: false, commandLine: { hasSwitch: () => true }, getPath: () => dir });
}

function queue(id) {
  return {
    savedAt: 123,
    queueJobs: [{
      id,
      fileName: 'Folge "Ä" ' + id + '.mkv',
      sourceType: 'mega',
      megaMeta: { canonicalFileKey: 'mega://file/' + id, fileSize: 41 },
      status: 'error',
      autoRetryRoundsUsed: 2,
      autoRetryExhausted: true,
      sourceCleanupRequiredHosters: ['voe.sx', 'byse.sx'],
      sourceCleanupCompletedHosters: ['byse.sx']
    }],
    selectedFiles: [],
    completedKeys: ['one'],
    suppressedKeys: ['two']
  };
}

test('adding jobs reads isolated account and hoster settings without queue, history or proxy data', async t => {
  const store = await createStore(t);
  const accounts = { 'byse.sx': [{ id: 'one', label: 'Erster' }] };
  const hosterSettings = { 'byse.sx': { parallelCount: 6 } };
  store._cache = {
    hosters: accounts, hosterSettings,
    get globalSettings() { throw Error('unnecessary global settings clone'); },
    get history() { throw Error('unnecessary history clone'); }
  };
  store._pendingQueueCache = queue('unused');
  store._scheduleConfigRefresh = () => {};
  const view = store.getUploadAccountSnapshot();
  assert.deepEqual(view, { hosters: accounts, hosterSettings });
  view.hosters['byse.sx'][0].label = 'Changed';
  view.hosterSettings['byse.sx'].parallelCount = 1;
  assert.equal(accounts['byse.sx'][0].label, 'Erster');
  assert.equal(hosterSettings['byse.sx'].parallelCount, 6);
});

test('queue IPC retains every recovery field, coalesces queued saves and publishes only durable snapshots', async t => {
  const store = await createStore(t);
  const receipts = [];
  const onCommitted = value => receipts.push(value);
  let clones = 0;
  const clone = store._clone.bind(store);
  store._clone = value => { clones++; return clone(value); };
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const blocker = store._enqueuePendingQueueWrite(() => blocked);
  const first = store.savePendingQueue(JSON.stringify(queue('first')), { onCommitted });
  const next = store.savePendingQueue(JSON.stringify(queue('last')), { onCommitted });
  assert.equal(receipts.length, 0);
  release();
  await Promise.all([blocker, first, next]);
  assert.equal(clones, 0);
  assert.deepEqual(receipts, [queue('last')]);
  const disk = JSON.parse(await fs.readFile(store.pendingQueuePath, 'utf8'));
  assert.deepEqual(disk, { version: 1, pendingQueue: queue('last') });
  assert.deepEqual(store.getGlobalSetting('pendingQueue'), queue('last'));
  await store.savePendingQueue(null, { onCommitted });
  assert.deepEqual(receipts, [queue('last'), null]);
  assert.equal((await store._readPendingQueueFile()).value, null);
});

test('bad IPC data, failed atomic writes and quiescing never acknowledge or overwrite the previous queue', async t => {
  const store = await createStore(t);
  const previous = queue('keep');
  const first = store.savePendingQueue(previous);
  previous.queueJobs[0].id = 'mutated';
  await first;
  const original = await fs.readFile(store.pendingQueuePath, 'utf8');
  let receipts = 0;
  const onCommitted = () => { receipts++; };
  for (const bad of ['{', '{}', 'false', 'null', '[]', '{"queueJobs":1}', '{"queueJobs":[]}, "extra": 1']) {
    await assert.rejects(async () => store.savePendingQueue(bad, { onCommitted }));
  }
  const rename = store._renameWithRetry;
  store._renameWithRetry = async () => { throw Error('EBUSY'); };
  await assert.rejects(store.savePendingQueue(JSON.stringify(queue('fail')), { onCommitted }), /EBUSY/);
  store._renameWithRetry = rename;
  store._writesQuiesced = true;
  await assert.rejects(store.savePendingQueue(JSON.stringify(queue('late')), { onCommitted }));
  assert.equal(receipts, 0);
  assert.deepEqual(store.getGlobalSetting('pendingQueue'), queue('keep'));
  assert.equal(await fs.readFile(store.pendingQueuePath, 'utf8'), original);
  assert.deepEqual(await fs.readdir(path.dirname(store.pendingQueuePath)), ['pending-queue.json']);
  store._writesQuiesced = false;
  await store.savePendingQueue(JSON.stringify(queue('retry')), { onCommitted });
  assert.equal(receipts, 1);
  assert.deepEqual(store.getGlobalSetting('pendingQueue'), queue('retry'));
});

test('watcher skips excluded regular files early, preserving unknown entries, directories and temporary-file protection', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-watch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const filterMode of ['include', 'exclude']) {
    let ignored;
    const fm = new FolderMonitor({
      watch(_, options) {
        ignored = options.ignored;
        return Object.assign(new EventEmitter(), { close: async () => {} });
      }
    });
    try {
      fm.start({ enabled: true, hosters: ['voe.sx'], recursive: true, folderPath: root, filterMode, extensions: 'mkv, mp4' });
      const file = { isFile: () => true };
      const directory = { isFile: () => false };
      assert.equal(ignored(path.join(root, 'Show.nfo'), directory), false);
      assert.equal(ignored(path.join(root, 'Show.nfo')), false);
      assert.equal(ignored(path.join(root, 'Show.nfo'), file), filterMode === 'include');
      assert.equal(ignored(path.join(root, 'Show.MKV'), file), filterMode === 'exclude');
      assert.equal(ignored(path.join(root, 'Show.mp4.part'), file), true);
    } finally {
      await fm.pause();
    }
  }
});

test('history revisions skip repeat IPC payloads only after a fresh disk check and invalidate on changes', async t => {
  const store = await createStore(t);
  const old = [{ id: 'one', files: [] }];
  await fs.writeFile(store.historyPath, JSON.stringify(old));
  store._migrateHistory();
  const first = await store.loadHistorySnapshot('');
  assert.deepEqual(first.history, old);
  assert.ok(first.revision);
  assert.deepEqual(await store.loadHistorySnapshot(first.revision), { revision: first.revision, unchanged: true });
  const changed = old.concat({ id: 'external', files: [] });
  await fs.writeFile(store.historyPath, JSON.stringify(changed));
  const next = await store.loadHistorySnapshot(first.revision);
  assert.deepEqual(next.history, changed);
  assert.notEqual(next.revision, first.revision);
  await store._writeHistoryFileAtomic(old);
  const rewritten = await store.loadHistorySnapshot(next.revision);
  assert.deepEqual(rewritten.history, old);
  assert.notEqual(rewritten.revision, first.revision);
  await fs.writeFile(store.historyPath, 'incomplete');
  await assert.rejects(() => store.loadHistorySnapshot(rewritten.revision), { code: 'HISTORY_CORRUPT' });
  await fs.unlink(store.historyPath);
  const empty = await store.loadHistorySnapshot(rewritten.revision);
  assert.deepEqual(empty.history, []);
});

test('history loaded during a concurrent cache replacement never confirms a mismatched revision', async t => {
  const store = await createStore(t);
  store._historyMigrated = true;
  store._historyCache = [{ id: 'new' }];
  store._historyCacheKey = 'new';
  const previous = [{ id: 'old' }];
  store.loadHistory = async () => previous;
  const snapshot = await store.loadHistorySnapshot('');
  assert.equal(snapshot.revision, null);
  assert.deepEqual(snapshot.history, previous);
});

test('mass pause cancels admission immediately, settles in slices and never grants a cancelled slot', async () => {
  const UploadManager = require('../lib/upload-manager');
  const manager = new UploadManager({ 'voe.sx': { parallelCount: 1 } }, { parallelUploadCount: 1 }, {});
  const slots = manager._getSemaphore('voe.sx');
  const gate = manager._getMegaStageGate('voe.sx');
  await slots.acquire();
  const permits = await Promise.all(Array.from({ length: gate.limit }, () => gate.acquire()));
  const stops = [];
  let rejected = 0;
  let admitted = 0;
  const waiting = Array.from({ length: 1250 }, (_, i) => {
    const controller = new AbortController();
    stops.push(controller);
    const task = i % 2 ? slots.acquire(controller.signal) : gate.acquire(controller.signal, String(i));
    return task.then(() => { admitted++; }, err => {
      assert.match(err.message, /Aborted/);
      rejected++;
    });
  });
  for (const controller of stops) controller.abort();
  assert.equal(slots.queue.size, 0);
  assert.equal(gate.pending, 0);
  slots.release();
  permits.forEach(permit => permit.release());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(rejected < waiting.length, 'all cancellations settled in a single event loop turn');
  await Promise.all(waiting);
  assert.equal(rejected, waiting.length);
  assert.equal(admitted, 0);
  assert.equal(slots.active, 0);
  assert.equal(gate.active, 0);
  await slots.acquire();
  slots.release();
  (await gate.acquire()).release();
});

test('progress bursts publish only the latest scalar update without hiding terminal, retry or heartbeat events', () => {
  const { createProgressBatch } = require('../lib/upload-progress');
  const batch = createProgressBatch();
  const messages = [];
  const send = events => { messages.push(structuredClone(events)); return true; };
  const event = { jobId: 'one', uploadId: 'transfer', status: 'uploading', bytesUploaded: 0, attempt: 1 };
  for (let i = 0; i < 5000; i++) batch.push({ ...event, bytesUploaded: i });
  batch.flush(send, 0);
  assert.deepEqual(messages[0], [{ ...event, bytesUploaded: 4999 }]);
  batch.push({ ...messages[0][0] });
  batch.flush(send, 200);
  assert.equal(messages.length, 1);
  batch.push({ ...messages[0][0] });
  batch.flush(send, 1100);
  assert.equal(messages.length, 2);
  batch.push({ ...event, status: 'error' });
  batch.push({ ...event, status: 'aborted', jobId: 'two' });
  batch.push({ ...event, status: 'done', jobId: 'three' });
  batch.push({ ...event, status: 'skipped', jobId: 'four' });
  batch.push({ ...event, attempt: 2 });
  batch.flush(send, 1150);
  assert.deepEqual(messages.at(-1).map(m => m.status), ['error', 'aborted', 'done', 'skipped', 'uploading']);
  assert.equal(messages.at(-1).at(-1).attempt, 2);
});

test('progress flush retries failed delivery, preserves metadata and detects changed speed at identical byte count', () => {
  const { createProgressBatch } = require('../lib/upload-progress');
  const batch = createProgressBatch();
  const sent = [];
  const send = events => { sent.push(structuredClone(events)); return true; };
  const update = { jobId: 'x', uploadId: 'a', status: 'uploading', bytesUploaded: 42, speedKbs: 100 };
  batch.push(update);
  batch.flush(send, 1);
  update.speedKbs = 0;
  batch.push(update);
  batch.flush(send, 50);
  assert.equal(sent.at(-1)[0].speedKbs, 0);
  const retry = { ...update, remoteJobMeta: { attempt: 1 } };
  batch.push(retry);
  batch.flush(send, 90);
  retry.remoteJobMeta.attempt = 2;
  batch.push(retry);
  batch.flush(send, 120);
  assert.equal(sent.at(-1)[0].remoteJobMeta.attempt, 2);
  batch.push({ ...update, status: 'done' });
  assert.equal(batch.flush(() => false, 150), false);
  assert.equal(batch.flush(send, 170), true);
  assert.deepEqual(sent.at(-1).map(item => item.status), ['done']);
  batch.push({ status: 'queued' });
  batch.push({ status: 'starting' });
  batch.flush(send, 190);
  assert.deepEqual(sent.at(-1).map(item => item.status), ['queued', 'starting']);
});

test('busy file readers bound chunk size and check for source growth after the last exact byte', async () => {
  const { createUploadFileReader } = require('../lib/upload-file-io');
  const limits = [];
  const reader = createUploadFileReader({
    open: async file => {
      let reads = 0;
      return {
        async read(buffer) {
          limits.push(buffer.length);
          buffer[0] = file.length;
          return { bytesRead: reads++ === 0 || file === 'grew' ? 1 : 0 };
        },
        async close() {}
      };
    }
  });
  const holders = Array.from({ length: 64 }, (_, i) => reader.read('file-' + i)[Symbol.asyncIterator]());
  for (const stream of holders) await stream.next();
  const busy = reader.read('file-busy');
  await busy.next();
  assert.ok(limits.at(-1) <= 1536 * 1024);
  await busy.return();
  await Promise.all(holders.map(stream => stream.return()));
  const normal = reader.read('single');
  await normal.next();
  assert.equal(limits.at(-1), 2 * 1024 * 1024);
  await normal.return();
  const grew = reader.read('grew', undefined, { expectedSize: 1 });
  const first = await grew.next();
  assert.equal(first.value[0], 4);
  await assert.rejects(grew.next(), { code: 'FILE_CHANGED_MID_UPLOAD' });
  assert.equal(limits.at(-1), 1);
  assert.equal(first.value[0], 4);
  assert.equal(reader.snapshot().active, 0);
});

test('pausing after the MEGA part file opens exits the worker starter and cleans up the file', async t => {
  const { Worker } = require('node:worker_threads');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-start-'));
  const worker = new Worker(path.join(__dirname, 'performance', 'abort-start.cjs'), {
    workerData: { target: path.join(dir, 'file.bin') }
  });
  t.after(async () => {
    await worker.terminate();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const result = await new Promise((resolve, reject) => {
    let timer = setTimeout(() => reject(Error('fixture startup timeout')), 15000);
    worker.on('message', data => {
      clearTimeout(timer);
      if (data === 'opened') timer = setTimeout(() => reject(Error('direct worker startup did not stop after abort')), 1200);
      else resolve(data);
    });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('exit', code => { clearTimeout(timer); reject(Error('unexpected fixture exit ' + code)); });
  });
  assert.deepEqual(result, { requests: 0, stopped: true });
  assert.deepEqual(await fs.readdir(dir), []);
});

test('NTFS preparation starts at most two helpers, cancels queued work and never truncates an aborted file', async () => {
  const { prepareSparsePart } = require('../lib/mega-downloader');
  const controllers = Array.from({ length: 7 }, () => new AbortController());
  const started = [];
  const completed = [];
  const truncated = [];
  let active = 0;
  let peak = 0;
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const mark = async (index, ms) => {
    started.push([index, ms]);
    peak = Math.max(peak, ++active);
    await gate;
    active--;
    completed.push(index);
    if (index === 3) throw Error('unavailable');
    return index !== 4;
  };
  const jobs = controllers.map(({ signal }, index) => prepareSparsePart({
    truncate: async bytes => {
      if (index === 5) throw Error('unsupported');
      truncated.push([index, bytes]);
    }
  }, index, index + 10, signal, mark));
  await new Promise(resolve => setImmediate(resolve));
  controllers[0].abort();
  controllers[2].abort();
  const firstWave = started.map(([i]) => i);
  unblock();
  await Promise.all(jobs);
  assert.deepEqual(firstWave, [0, 1]);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.deepEqual(completed, [0, 1, 3, 4, 5, 6]);
  assert.ok(started.every(([, ms]) => ms > 0 && ms <= 1500));
  assert.deepEqual(truncated, [[1, 11], [6, 16]]);
});

test('renderer merges only queued snapshots and preserves force, import, reset and flush barriers', async () => {
  const src = await fs.readFile(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const vm = require('node:vm');
  const start = src.indexOf('let configWriteQueue = Promise.resolve();');
  const end = src.indexOf('let _restoredSnapshotSavedAt = null;');
  assert.ok(start > 0 && end > start);
  const puts = [];
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const context = {
    structuredClone,
    window: { api: { savePendingQueue: async value => {
      const current = value ? JSON.parse(value) : null;
      puts.push(current?.queueJobs[0].id || null);
      if (puts.length === 1) {
        entered();
        await blocked;
      }
    } } }
  };
  vm.runInNewContext(src.slice(start, end), context);
  const save = (id, force = false) => context.savePendingQueueTracked(
    { savedAt: 123 }, JSON.stringify({ queueJobs: [{ id }] }), force
  );
  const first = save('a');
  await started;
  const burst = [save('b'), save('c'), save('d')];
  const force = save('force', true);
  const before = save('before');
  const barrier = context.flushPendingQueueWrites();
  const after = save('after');
  const empty = context.savePendingQueueTracked(null);
  const changed = save('changed');
  vm.runInNewContext('configWriteEpoch++', context);
  const next = save('after-import');
  assert.deepEqual(puts, ['a']);
  release();
  await Promise.all([first, ...burst, force, before, barrier, after, empty, changed, next]);
  assert.deepEqual(puts, ['a', 'd', 'force', 'before', 'after', null, 'changed', 'after-import']);
  let fail = true;
  context.window.api.savePendingQueue = async value => {
    puts.push(JSON.parse(value).queueJobs[0].id);
    if (fail) throw Error('EBUSY');
  };
  const failed = await Promise.allSettled([save('old'), save('latest')]);
  assert.deepEqual(failed.map(x => x.status), ['rejected', 'rejected']);
  assert.ok(failed.every(x => x.reason.message === 'EBUSY'));
  fail = false;
  await context.flushPendingQueueWrites();
  assert.deepEqual(puts.slice(-2), ['latest', 'latest']);
  assert.ok(!puts.includes('old'));
});

test('pausing after a second worker wave observes every rejection before slower workers finish', { timeout: 10000 }, async t => {
  const { Worker } = require('node:worker_threads');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-mega-waves-'));
  const worker = new Worker(path.join(__dirname, 'performance', 'abort-start.cjs'), {
    workerData: { target: path.join(dir, 'file.bin'), waves: true }
  });
  t.after(async () => {
    await worker.terminate();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(Error('unexpected fixture exit ' + code)));
  });
  assert.ok(result.attempts >= 10);
  assert.equal(result.active, 0);
  assert.equal(result.unhandled, 0);
  assert.equal(result.late, 0);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('a large pause stops active and waiting jobs synchronously with bounded listeners and distinct cancel reasons', { timeout: 10000 }, async t => {
  const { getEventListeners } = require('node:events');
  const { setImmediate: nextTurn } = require('node:timers/promises');
  const UploadManager = require('../lib/upload-manager');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-pause-load-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'payload.mkv');
  await fs.writeFile(file, Buffer.alloc(512, 0x41));
  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'a', authType: 'api', apiKey: 'fixture' }] }
  );
  let entered = 0;
  let continueUpload;
  const wait = new Promise(resolve => { continueUpload = resolve; });
  let active;
  manager._executeUpload = async (_task, _cb, signal) => {
    entered++;
    active = signal;
    await wait;
    signal.throwIfAborted();
    throw new Error('transfer unexpectedly continued');
  };
  const jobs = Array.from({ length: 384 }, (_, i) => ({
    jobId: 'item-' + i, hoster: 'byse.sx', accountId: 'a', apiKey: 'fixture', file
  }));
  const settled = new Set();
  const messages = new Map();
  manager.on('job-settled', item => settled.add(item.jobId));
  manager.on('progress', item => { if (item.status === 'aborted') messages.set(item.jobId, item.error); });
  const batch = manager.startBatch(jobs);
  try {
    const until = Date.now() + 5000;
    while ((!active || manager.jobAbortControllers.size < jobs.length) && Date.now() < until) await nextTurn();
    assert.ok(active);
    assert.equal(manager.jobAbortControllers.size, jobs.length);
    const listenerCount = getEventListeners(manager.abortController.signal, 'abort').length
      + getEventListeners(manager.queueAdmissionAbortController.signal, 'abort').length;
    manager.cancelJobs(['item-300']);
    manager.pauseImmediately();
    assert.equal(manager._getSemaphore('byse.sx').queue.size, 0);
    assert.ok(active.aborted);
    assert.equal(active.reason.name, 'AbortError');
    const resumed = manager.resumeAfterActive();
    await nextTurn();
    assert.equal(manager.isStoppingAfterActive(), true);
    continueUpload();
    await Promise.all([resumed, batch]);
    assert.equal(entered, 1);
    assert.equal(settled.size, jobs.length);
    assert.equal(messages.get('item-300'), 'Abgebrochen');
    assert.equal(messages.get('item-0'), 'Warteschlange angehalten');
    assert.equal(messages.get('item-320'), 'Warteschlange angehalten');
    assert.equal(manager._getSemaphore('byse.sx').active, 0);
    assert.ok(listenerCount < 16, 'per-job listener fanout: ' + listenerCount);
    assert.equal(manager.isStoppingAfterActive(), false);
  } finally {
    continueUpload();
    manager.cancel();
    await batch;
  }
});

test('capacity runs isolate the mock server and reject missing cores, mixed workers and stale counters', () => {
  const { remainingCpus, summarize } = require('./performance/capacity.cjs');
  assert.equal(remainingCpus(4294967295, 65280), 4294902015);
  assert.throws(() => remainingCpus(15, 15), /CPU/);
  assert.throws(() => remainingCpus(29, 6), /CPU/);
  assert.throws(() => remainingCpus(15, 0), /CPU/);
  const counters = n => ({ user: n * 1000000, system: 0 });
  const point = n => ({ main: counters(n), pool: [counters(n * 2), counters(n)], ids: [3, 5] });
  const run = {
    resources: { cpu0: point(2), cpu1: point(3), bg0: [], bg1: [] },
    main: { elapsed: 2000, cpu: counters(6) },
    traffic: { before: { up: 0, down: 1e9 }, after: { up: 2e9, down: 3e9 } }
  };
  const summary = summarize([run, run]);
  assert.equal(summary.workers, 150);
  assert.equal(summary.mainThread, 50);
  assert.equal(summary.workerSecondsPerGB, 1.5);
  assert.equal(summary.processSecondsPerGB, 1.5);
  run.resources.cpu1.ids[0] = 4;
  assert.throws(() => summarize([run]), /worker/i);
  run.resources.cpu1 = point(1);
  assert.throws(() => summarize([run]), /counter/i);
});

test('an active upload survives finish-and-resume and still reports a later immediate pause', { timeout: 10000 }, async t => {
  const UploadManager = require('../lib/upload-manager');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mhu-pause-resume-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'payload.mkv');
  await fs.writeFile(file, Buffer.alloc(512));
  const manager = new UploadManager(
    { 'byse.sx': { parallelCount: 1, retries: 0 } },
    {},
    { 'byse.sx': [{ id: 'a', authType: 'api', apiKey: 'fixture' }] }
  );
  const started = Promise.withResolvers();
  manager._executeUpload = async (_task, _cb, signal) => {
    started.resolve(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  };
  const events = [];
  manager.on('progress', message => { if (message.status === 'aborted') events.push(message.error); });
  const batch = manager.startBatch([{ jobId: 'running', hoster: 'byse.sx', accountId: 'a', apiKey: 'fixture', file }]);
  try {
    const signal = await started.promise;
    manager.finishAfterActive();
    await manager.resumeAfterActive();
    assert.equal(signal.aborted, false);
    manager.pauseImmediately();
    assert.equal(signal.aborted, true);
    await Promise.all([manager.resumeAfterActive(), batch]);
    assert.deepEqual(events, ['Warteschlange angehalten']);
  } finally {
    manager.cancel();
    await batch;
  }
});

test('progress batches keep ordered account results but render each affected card only once', async () => {
  const vm = require('node:vm');
  const src = await fs.readFile(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const start = src.indexOf('function _reportProgressError(');
  const end = src.indexOf('function handleProgress(data', start);
  assert.ok(start >= 0 && end > start);
  const renders = [];
  const events = [];
  const errors = [];
  const context = {
    accountStatuses: {},
    window: { api: { debugLog: message => errors.push(message) } },
    _uiThrottleTimer: 1,
    _scheduleUiFlush: () => events.push('flush'),
    handleProgress(data, pending) {
      events.push(data.status);
      context._recordProgressAccount(data, pending);
    },
    updateAccountCard(id) {
      renders.push([id, context.accountStatuses[id].status]);
      if (id === 'missing') throw Error('missing card');
    }
  };
  vm.runInNewContext(src.slice(start, end), context);
  const result = (accountId, status, extra = {}) => ({ accountId, hoster: 'byse.sx', status, ...extra });
  context.handleProgressBatch([
    result('a', 'done'), result('b', 'uploading'), result('missing', 'error'),
    result('a', 'error', { error: 'expired' }), result('b', 'done'),
    result('b', 'error', { isMegaStageError: true }), result('b', 'done')
  ]);
  assert.deepEqual(events, ['done', 'uploading', 'error', 'error', 'done', 'error', 'done', 'flush']);
  assert.deepEqual(renders, [['a', 'error'], ['missing', 'error'], ['b', 'ok']]);
  assert.equal(errors.length, 1);
  assert.equal(context.accountStatuses.a.message, 'expired');
  assert.ok(context.accountStatuses.a.lastSuccessAt);
  assert.ok(context.accountStatuses.a.lastFailureAt);
  context._recordProgressAccount(result('a', 'done'));
  assert.deepEqual(renders.at(-1), ['a', 'ok']);
  context.handleProgressBatch([result('a', 'done'), result('a', 'done')]);
  assert.equal(renders.length, 5);
});
