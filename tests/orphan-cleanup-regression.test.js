const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createEarlySourceCleanup } = require('../lib/early-source-cleanup');
const { createSourceFileCleanup, createCompletedSourceSelfHealer } = require('../lib/source-file-cleanup');
const SourceCleanupPolicy = require('../lib/source-cleanup-policy');
const AutomationControl = require('../lib/automation-control');
const QueueDedup = require('../lib/queue-dedup');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'main.js'), 'utf8');
const RENDERER_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'app.js'), 'utf8');

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `Missing ${signature}`);
  const openParen = source.indexOf('(', start);
  assert.notEqual(openParen, -1, `Missing opening paren for ${signature}`);
  let parenDepth = 0;
  let closeParen = -1;
  for (let i = openParen; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  assert.notEqual(closeParen, -1, `Missing closing paren for ${signature}`);
  const openBrace = source.indexOf('{', closeParen);
  assert.notEqual(openBrace, -1, `Missing opening brace for ${signature}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${signature}`);
}

function makeJournal() {
  const planned = new Map();
  return {
    planned,
    async plan(entry) {
      planned.set(entry.token, entry);
    },
    async clear(token) {
      planned.delete(token);
    }
  };
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, 'Timed out waiting for async condition');
}

function createFakeScheduler() {
  const scheduled = [];
  let nextId = 1;
  return {
    scheduled,
    schedule(callback, ms) {
      const task = { id: nextId++, callback, ms, cancelled: false, ran: false };
      scheduled.push(task);
      return task;
    },
    cancel(task) {
      if (task) task.cancelled = true;
    },
    async runNext() {
      const next = scheduled.find((item) => !item.cancelled && !item.ran);
      assert.ok(next, 'Expected a scheduled callback');
      next.ran = true;
      next.callback();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      return next.ms;
    },
    pendingCount() {
      return scheduled.filter((item) => !item.cancelled && !item.ran).length;
    }
  };
}

function fileIdentityFromStat(stat) {
  return `v1:${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}`;
}

describe('Task 1: No silent token drop in earlySourceCleanup and sourceFileCleanup', () => {
  it('requeues with exponential backoff on prepare null and queuePersisted false, then deletes on recovery', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-early-backoff-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const file = path.join(tmpDir, 'episode.mkv');
    await fsp.writeFile(file, Buffer.from('video-payload-1'));
    const audits = [];
    const retries = [];
    const drops = [];
    const scheduler = createFakeScheduler();

    const cleanup = createSourceFileCleanup({
      fs,
      path,
      isEnabled: () => true,
      audit: (event) => {
        audits.push(event);
        return true;
      },
      journal: makeJournal()
    });

    await cleanup.registerGroups([{
      token: 'tok-recover',
      file,
      requiredHosters: ['voe.sx'],
      jobs: [{ jobId: 'job-1', hoster: 'voe.sx', status: 'pending' }]
    }]);
    cleanup.settle({ token: 'tok-recover', jobId: 'job-1', hoster: 'voe.sx', file, status: 'done' });

    const prepareResults = [
      null,
      { queuePersisted: false, reason: 'queue-persist-timeout' },
      null,
      { queuePersisted: false, reason: 'upload-log-flush-failed' },
      { queuePersisted: false, reason: 'queue-persist-timeout' },
      { queuePersisted: true, isDurable: (job) => job.jobId === 'job-1' }
    ];
    let prepareCalls = 0;

    const early = createEarlySourceCleanup({
      cleanup,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      prepare: async () => prepareResults[prepareCalls++],
      onRetry: (info) => retries.push(info),
      onDrop: (info) => drops.push(info)
    });

    early.request('tok-recover');
    const observedDelays = [];
    for (let i = 0; i < prepareResults.length; i += 1) {
      observedDelays.push(await scheduler.runNext());
    }
    await waitUntil(() => !fs.existsSync(file) && audits.some((event) => event.outcome === 'deleted'));

    assert.deepEqual(observedDelays, [2000, 2000, 4000, 8000, 16000, 30000]);
    assert.equal(retries.length, 5);
    assert.equal(drops.length, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(audits.some((event) => event.outcome === 'deleted'), true);
    assert.equal(scheduler.pendingCount(), 0);
    await early.close();
  });

  it('defaults to 12 retries and emits explicit drop event instead of dropping silently', async () => {
    const scheduler = createFakeScheduler();
    const drops = [];
    const errors = [];
    let prepareCalls = 0;

    const early = createEarlySourceCleanup({
      cleanup: { finalizeReady: async () => [] },
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      prepare: async () => {
        prepareCalls += 1;
        return { queuePersisted: false, reason: 'queue-persist-timeout' };
      },
      onError: (err) => errors.push(err),
      onDrop: (info) => drops.push(info)
    });

    early.request('tok-exhaust');
    while (scheduler.pendingCount() > 0) {
      await scheduler.runNext();
    }

    assert.equal(prepareCalls, 13);
    assert.equal(drops.length, 1);
    assert.equal(drops[0].token, 'tok-exhaust');
    assert.equal(drops[0].retries, 12);
    assert.equal(drops[0].reason, 'queue-persist-timeout');
    assert.equal(errors.length, 0);
    await early.close();
  });

  it('defers ready tokens when durable results are not yet flushed and deletes once durable', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-defer-durable-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const fileA = path.join(tmpDir, 'ready-later.mkv');
    const fileB = path.join(tmpDir, 'ready-now.mkv');
    await fsp.writeFile(fileA, Buffer.from('payload-a'));
    await fsp.writeFile(fileB, Buffer.from('payload-b'));

    const scheduler = createFakeScheduler();
    const durableJobs = new Set(['job-b']);
    const audits = [];
    const retries = [];

    const cleanup = createSourceFileCleanup({
      fs,
      path,
      isEnabled: () => true,
      audit: (event) => {
        audits.push(event);
        return true;
      },
      journal: makeJournal()
    });

    await cleanup.registerGroups([
      { token: 'tok-a', file: fileA, requiredHosters: ['voe.sx'], jobs: [{ jobId: 'job-a', hoster: 'voe.sx', status: 'pending' }] },
      { token: 'tok-b', file: fileB, requiredHosters: ['voe.sx'], jobs: [{ jobId: 'job-b', hoster: 'voe.sx', status: 'pending' }] }
    ]);
    cleanup.settle({ token: 'tok-a', jobId: 'job-a', hoster: 'voe.sx', file: fileA, status: 'done' });
    cleanup.settle({ token: 'tok-b', jobId: 'job-b', hoster: 'voe.sx', file: fileB, status: 'done' });

    assert.equal(cleanup.hasActivePath(fileA), true);
    assert.equal(cleanup.describeToken('tok-a').file, path.resolve(fileA));

    const early = createEarlySourceCleanup({
      cleanup,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      prepare: async () => ({ queuePersisted: true, isDurable: (job) => durableJobs.has(job.jobId) }),
      onRetry: (info) => retries.push(info)
    });

    early.request('tok-a');
    early.request('tok-b');
    await scheduler.runNext();
    await waitUntil(() => !fs.existsSync(fileB) && scheduler.pendingCount() === 1);

    assert.equal(fs.existsSync(fileB), false);
    assert.equal(fs.existsSync(fileA), true);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].token, 'tok-a');
    assert.equal(retries[0].reason, 'results-not-durable');
    assert.equal(scheduler.pendingCount(), 1);

    durableJobs.add('job-a');
    await scheduler.runNext();
    await waitUntil(() => !fs.existsSync(fileA) && cleanup.describeToken('tok-a') === null);

    assert.equal(fs.existsSync(fileA), false);
    assert.equal(cleanup.hasActivePath(fileA), false);
    assert.equal(cleanup.describeToken('tok-a'), null);
    assert.equal(audits.filter((event) => event.outcome === 'deleted').length, 2);
    await early.close();
  });

  it('does not retry when prepare signals setting disabled', async () => {
    const scheduler = createFakeScheduler();
    const drops = [];
    const retries = [];
    let calls = 0;

    const early = createEarlySourceCleanup({
      cleanup: { finalizeReady: async () => [] },
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      prepare: async () => {
        calls += 1;
        return { disabled: true };
      },
      onRetry: (info) => retries.push(info),
      onDrop: (info) => drops.push(info)
    });

    early.request('tok-disabled');
    await scheduler.runNext();

    assert.equal(calls, 1);
    assert.equal(retries.length, 0);
    assert.equal(drops.length, 0);
    assert.equal(scheduler.pendingCount(), 0);
    await early.close();
  });
});

describe('Task 2: I/O stall elimination in main.js and renderer/app.js', () => {
  it('batches 20 clearAutomationCompletions deletions into 1 write, flushes immediately at 100 and on explicit flush', async () => {
    const batcherSrc = extractFunctionSource(MAIN_SOURCE, 'function createAutomationCompletionRemovalBatcher');
    const context = { setTimeout, clearTimeout, Set, Promise, Math, Number };
    vm.runInNewContext(`${batcherSrc}; this.createAutomationCompletionRemovalBatcher = createAutomationCompletionRemovalBatcher;`, context);

    const scheduler = createFakeScheduler();
    const calls = [];
    const batcher = context.createAutomationCompletionRemovalBatcher({
      delayMs: 3000,
      maxBatchSize: 100,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      clear: async (removals) => {
        calls.push(removals);
      }
    });

    for (let i = 0; i < 20; i += 1) {
      batcher.add(`C:\\Watch\\file-${i}.mkv`);
    }
    assert.equal(calls.length, 0);
    assert.equal(scheduler.pendingCount(), 1);
    const delay = await scheduler.runNext();
    assert.equal(delay, 3000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 20);

    for (let i = 0; i < 100; i += 1) {
      batcher.add(`C:\\Watch\\burst-${i}.mkv`);
    }
    await batcher.flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].length, 100);
    assert.equal(scheduler.pendingCount(), 0);

    batcher.add('C:\\Watch\\quit-1.mkv');
    batcher.add('C:\\Watch\\quit-2.mkv');
    assert.equal(scheduler.pendingCount(), 1);
    await batcher.flush();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].length, 2);
    assert.equal(scheduler.pendingCount(), 0);

    const finishCloseSrc = extractFunctionSource(MAIN_SOURCE, "ipcMain.handle('app:finish-close'");
    assert.ok(
      finishCloseSrc.indexOf('_automationCompletionRemovalBatcher.flush()') !== -1 &&
      finishCloseSrc.indexOf('_automationCompletionRemovalBatcher.flush()') < finishCloseSrc.indexOf('acquireCloseQuiesce(')
    );
    assert.ok(MAIN_SOURCE.includes('await _automationCompletionRemovalBatcher.flush();'));
  });

  it('flushUploadLogDurably succeeds by sequence number under continuous concurrent upload log appends', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-log-seq-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
    const logPath = path.join(tmpDir, 'fileuploader.log');

    const flushSrc = extractFunctionSource(MAIN_SOURCE, 'function _flushUploadLog()');
    const durableSrc = extractFunctionSource(MAIN_SOURCE, 'async function flushUploadLogDurably()');

    let writeCount = 0;
    let injectContinuous = true;
    let failWrites = false;

    const context = {
      fs: {
        promises: {
          mkdir: fsp.mkdir,
          appendFile: async (target, chunk, enc) => {
            writeCount += 1;
            if (failWrites) throw new Error('EACCES');
            await fsp.appendFile(target, chunk, enc);
            if (injectContinuous && writeCount <= 10) {
              context._uploadLogQueuedSeq += 1;
              context._uploadLogBuffer.push(`concurrent-line-${writeCount}\r\n`);
            }
          }
        }
      },
      path,
      Set,
      Error,
      Promise,
      setTimeout,
      clearTimeout,
      setImmediate,
      UPLOAD_LOG_MAX_BYTES: 50 * 1024 * 1024,
      UPLOAD_LOG_MAX_BACKUPS: 3,
      UPLOAD_LOG_FALLBACK_FS_CODES: new Set(['EACCES']),
      _uploadLogBuffer: [],
      _uploadLogInFlight: '',
      _uploadLogInFlightSeq: 0,
      _uploadLogFlushTimer: null,
      _uploadLogWriting: false,
      _uploadLogWrite: Promise.resolve(),
      _uploadLogQueuedSeq: 0,
      _uploadLogFlushedSeq: 0,
      _uploadLogFallbackWarned: false,
      runtimePerformance: { measure: (_name, fn) => fn() },
      _resolveUploadLogTargetAsync: async () => ({ path: logPath, isFallback: false }),
      maybeRotateLogFileAsync: async () => {},
      _invalidateUploadLogEvidenceCache: () => {},
      _invalidateUploadLogTargetCache: () => {},
      _persistFallbackLogPath: async () => {},
      _capLogBufferBytes: () => {},
      safeSend: () => {},
      debugLog: () => {}
    };

    vm.runInNewContext(`${flushSrc}\n${durableSrc}\nthis._flushUploadLog = _flushUploadLog; this.flushUploadLogDurably = flushUploadLogDurably;`, context);

    context._uploadLogQueuedSeq += 1;
    context._uploadLogBuffer.push('target-line-1\r\n');
    const firstFlush = context._flushUploadLog();
    context._uploadLogQueuedSeq += 1;
    context._uploadLogBuffer.push('target-line-2\r\n');

    const durableOk = await context.flushUploadLogDurably();
    await firstFlush;
    injectContinuous = false;
    if (context._uploadLogFlushTimer) clearTimeout(context._uploadLogFlushTimer);
    await context._uploadLogWrite;

    assert.equal(durableOk, true);
    assert.ok(context._uploadLogFlushedSeq >= 2);
    const content = await fsp.readFile(logPath, 'utf8');
    assert.ok(content.includes('target-line-1'));
    assert.ok(content.includes('target-line-2'));

    failWrites = true;
    context._uploadLogQueuedSeq += 1;
    context._uploadLogBuffer.push('failing-line\r\n');
    const failedOk = await context.flushUploadLogDurably();
    if (context._uploadLogFlushTimer) clearTimeout(context._uploadLogFlushTimer);
    assert.equal(failedOk, false);
    assert.ok(context._uploadLogFlushedSeq < context._uploadLogQueuedSeq);
  });

  it('decouples savePendingQueueTracked from blocked configWriteQueue while keeping serialization and flushConfigWrites', async () => {
    const startIdx = RENDERER_SOURCE.indexOf('let configWriteQueue = Promise.resolve();');
    const endIdx = RENDERER_SOURCE.indexOf('let _restoredSnapshotSavedAt = null;');
    assert.ok(startIdx !== -1 && endIdx > startIdx);
    const slice = RENDERER_SOURCE.slice(startIdx, endIdx);

    let releaseTelemetry;
    const telemetryBlocked = new Promise((resolve) => {
      releaseTelemetry = resolve;
    });
    const events = [];
    let failNextQueueSave = false;

    const context = {
      Promise,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      structuredClone,
      Object,
      window: {
        api: {
          saveGlobalSettings: async (settings) => {
            events.push(`global:start:${settings.tag}`);
            await telemetryBlocked;
            events.push(`global:end:${settings.tag}`);
            return true;
          },
          savePendingQueue: async (pq) => {
            events.push(`queue:start:${pq.seq}`);
            if (failNextQueueSave) {
              failNextQueueSave = false;
              throw new Error('EBUSY');
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
            events.push(`queue:end:${pq.seq}`);
            return true;
          },
          saveConfig: async () => true,
          saveHosterSettings: async () => true,
          setAlwaysOnTop: async () => true
        }
      }
    };

    vm.runInNewContext(`${slice}\nthis.saveGlobalSettingsTracked = saveGlobalSettingsTracked; this.savePendingQueueTracked = savePendingQueueTracked; this.flushConfigWrites = flushConfigWrites;`, context);

    const telemetryPromise = context.saveGlobalSettingsTracked({ tag: 'telemetry-1m' });
    const q1 = context.savePendingQueueTracked({ seq: 1 });
    const q2 = context.savePendingQueueTracked({ seq: 2 });

    await Promise.all([q1, q2]);
    assert.equal(events.includes('queue:end:1'), true);
    assert.equal(events.includes('queue:end:2'), true);
    assert.equal(events.includes('global:end:telemetry-1m'), false);
    assert.ok(events.indexOf('queue:start:1') < events.indexOf('queue:end:1'));
    assert.ok(events.indexOf('queue:end:1') < events.indexOf('queue:start:2'));
    assert.ok(events.indexOf('queue:start:2') < events.indexOf('queue:end:2'));

    failNextQueueSave = true;
    await assert.rejects(() => context.savePendingQueueTracked({ seq: 3 }), /EBUSY/);

    releaseTelemetry();
    await telemetryPromise;
    await context.flushConfigWrites();
    assert.equal(events.includes('global:end:telemetry-1m'), true);
    assert.equal(events.at(-1), 'queue:end:3');
  });
});

describe('Task 3: Dedup-Sync marks SourceCleanupPolicy completed in _autoDeduplicateFromLog and importUploadLog', () => {
  it('propagates completed hosters to remaining siblings in _autoDeduplicateFromLog and allows deletion when last hoster finishes', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-dedup-sync-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const filePath = path.join(tmpDir, 'Complications.S01E07.mkv');
    await fsp.writeFile(filePath, Buffer.from('mkv-bytes-dedup-test'));
    const stat = await fsp.lstat(filePath);
    const identity = fileIdentityFromStat(stat);

    const autoDedupSrc = extractFunctionSource(RENDERER_SOURCE, 'async function _autoDeduplicateFromLog()');
    const persistCalls = [];
    const queueJobs = [
      {
        id: 'j-clouddrop',
        file: filePath,
        fileName: 'Complications.S01E07.mkv',
        hoster: 'clouddrop.cc',
        status: 'preview',
        sourceSize: stat.size,
        sourceMtimeMs: stat.mtimeMs,
        sourceFileIdentity: identity,
        sourceCleanupToken: 'tok-dedup-1',
        sourceCleanupRequiredHosters: ['clouddrop.cc', 'voe.sx'],
        sourceCleanupCompletedHosters: []
      },
      {
        id: 'j-voe',
        file: filePath,
        fileName: 'Complications.S01E07.mkv',
        hoster: 'voe.sx',
        status: 'preview',
        sourceSize: stat.size,
        sourceMtimeMs: stat.mtimeMs,
        sourceFileIdentity: identity,
        sourceCleanupToken: 'tok-dedup-1',
        sourceCleanupRequiredHosters: ['clouddrop.cc', 'voe.sx'],
        sourceCleanupCompletedHosters: []
      }
    ];

    const context = {
      Array,
      Set,
      Promise,
      queueJobs,
      selectedFiles: [],
      _completedUploadKeys: new Set(),
      _restoredSnapshotSavedAt: Date.now(),
      _startupQueueEvidenceAvailable: false,
      getSelectedHosters: () => ['clouddrop.cc', 'voe.sx'],
      rebuildJobIndex: () => {},
      syncSelectedFilesFromQueue: () => {},
      persistQueueStateSoon: (immediate) => persistCalls.push(immediate),
      window: {
        SourceCleanupPolicy,
        AutomationControl,
        QueueDedup,
        api: {
          readOwnUploadLog: async () => [],
          getAutomationCompletions: async () => [{
            path: filePath,
            hoster: 'clouddrop.cc',
            size: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs),
            fileIdentity: identity,
            completedAt: Date.now()
          }],
          debugLog: () => {}
        }
      }
    };

    vm.runInNewContext(`${autoDedupSrc}\nthis._autoDeduplicateFromLog = _autoDeduplicateFromLog;`, context);
    const ok = await context._autoDeduplicateFromLog();

    assert.equal(ok, true);
    assert.equal(context.queueJobs.length, 1);
    assert.equal(context.queueJobs[0].hoster, 'voe.sx');
    assert.deepEqual(context.queueJobs[0].sourceCleanupCompletedHosters, ['clouddrop.cc']);
    assert.deepEqual(persistCalls, [true]);

    const prepared = SourceCleanupPolicy.prepareGroups(context.queueJobs, context.queueJobs, () => 'unused', 'win32');
    assert.equal(prepared.groups.length, 1);
    assert.deepEqual(prepared.groups[0].completedHosters, ['clouddrop.cc']);

    const audits = [];
    const cleanup = createSourceFileCleanup({
      fs,
      path,
      isEnabled: () => true,
      audit: (event) => {
        audits.push(event);
        return true;
      },
      journal: makeJournal()
    });
    await cleanup.registerGroups(prepared.groups);
    cleanup.settle({ token: 'tok-dedup-1', jobId: 'j-voe', hoster: 'voe.sx', file: filePath, status: 'done' });
    await cleanup.finalizeReady(['tok-dedup-1'], {
      queuePersisted: true,
      isDurable: (job) => job.jobId === 'j-voe'
    });

    assert.equal(fs.existsSync(filePath), false);
    assert.equal(audits.some((event) => event.outcome === 'deleted'), true);
  });

  it('propagates completed hosters in importUploadLog before removing jobs', async () => {
    const importSrc = extractFunctionSource(RENDERER_SOURCE, 'async function importUploadLog()');
    const persistCalls = [];
    const filePath = 'C:\\Watch\\Show.S01E01.mkv';
    const queueJobs = [
      {
        id: 'j-1',
        file: filePath,
        fileName: 'Show.S01E01.mkv',
        hoster: 'byse.sx',
        status: 'preview',
        sourceSize: 1000,
        sourceMtimeMs: 1700000000000,
        sourceCleanupToken: 'tok-import-1',
        sourceCleanupRequiredHosters: ['byse.sx', 'voe.sx'],
        sourceCleanupCompletedHosters: []
      },
      {
        id: 'j-2',
        file: filePath,
        fileName: 'Show.S01E01.mkv',
        hoster: 'voe.sx',
        status: 'preview',
        sourceSize: 1000,
        sourceMtimeMs: 1700000000000,
        sourceCleanupToken: 'tok-import-1',
        sourceCleanupRequiredHosters: ['byse.sx', 'voe.sx'],
        sourceCleanupCompletedHosters: []
      }
    ];

    const context = {
      Array,
      Set,
      Map,
      Date,
      Number,
      _importLogInFlight: false,
      queueJobs,
      selectedJobIds: new Set(),
      selectionAnchorJobId: null,
      _completedUploadKeys: new Set(),
      normalizeAutomationPath: (value) => String(value || '').toLowerCase(),
      invalidateAutomationEvidenceSnapshot: () => {},
      removeJobFromIndex: () => {},
      syncSelectedFilesFromQueue: () => {},
      rebuildJobIndex: () => {},
      renderQueueTable: () => {},
      updateUploadView: () => {},
      updateStatusBar: () => {},
      persistQueueStateSoon: (immediate) => persistCalls.push(immediate),
      showCopyToast: () => {},
      _formatUiInteger: (n) => String(n),
      window: {
        SourceCleanupPolicy,
        api: {
          importUploadLog: async () => ({
            canceled: false,
            entries: [{ fileName: 'Show.S01E01.mkv', hoster: 'byse.sx', confirmed: true }]
          }),
          recordAutomationCompletions: async () => true,
          cancelSelectedJobs: async () => true,
          inspectImportFiles: async () => ({ accepted: [] })
        }
      }
    };

    vm.runInNewContext(`${importSrc}\nthis.importUploadLog = importUploadLog;`, context);
    await context.importUploadLog();

    assert.equal(context.queueJobs.length, 1);
    assert.equal(context.queueJobs[0].hoster, 'voe.sx');
    assert.deepEqual(context.queueJobs[0].sourceCleanupCompletedHosters, ['byse.sx']);
    assert.deepEqual(persistCalls, [true]);
  });
});

describe('Task 4: Safe self-healing for missed 5/5 completed source files', () => {
  const FIVE_HOSTERS = ['doodstream.com', 'voe.sx', 'vidmoly.me', 'byse.sx', 'clouddrop.cc'];

  async function buildFixture(tmpDir, name, content, hosters = FIVE_HOSTERS, overrides = {}) {
    const filePath = path.join(tmpDir, name);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, Buffer.from(content));
    const stat = await fsp.lstat(filePath);
    const identity = fileIdentityFromStat(stat);
    const completedAt = overrides.completedAt !== undefined ? overrides.completedAt : stat.mtimeMs;
    const rows = hosters.map((hoster) => ({
      path: filePath,
      hoster,
      size: overrides.rowSize !== undefined ? overrides.rowSize : stat.size,
      mtimeMs: overrides.rowMtimeMs !== undefined ? overrides.rowMtimeMs : Math.trunc(stat.mtimeMs),
      fileIdentity: overrides.rowIdentity !== undefined ? overrides.rowIdentity : identity,
      completedAt
    }));
    return { filePath, stat, identity, rows };
  }

  it('deletes a fully verified 5/5 orphan older than 2 minutes and writes audit events', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-heal-ok-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const fixture = await buildFixture(tmpDir, 'Verified.S01E01.mkv', 'verified-5-of-5-bytes');
    const audits = [];
    const journal = makeJournal();
    const futureNow = fixture.stat.mtimeMs + 180000;

    const healer = createCompletedSourceSelfHealer({
      fs,
      path,
      isEnabled: () => true,
      audit: (event) => {
        audits.push(event);
        return true;
      },
      journal,
      now: () => futureNow,
      minAgeMs: 120000
    });

    const result = await healer.healCandidates({
      candidates: [{ path: fixture.filePath, filterMatched: true }],
      folderPath: tmpDir,
      recursive: false,
      requiredHosters: FIVE_HOSTERS,
      completionRows: fixture.rows,
      openQueueJobs: [],
      queueSnapshotFresh: true
    });

    assert.equal(result.deleted.length, 1);
    assert.equal(result.deleted[0], path.resolve(fixture.filePath));
    assert.equal(fs.existsSync(fixture.filePath), false);
    assert.equal(journal.planned.size, 0);
    assert.equal(audits.some((e) => e.outcome === 'deleted' && e.trigger === 'completed-orphan-self-heal'), true);
  });

  it('blocks deletion on every safety negative case', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-heal-guards-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const missingHoster = await buildFixture(tmpDir, 'only-4-hosters.mkv', 'keep-missing-hoster', FIVE_HOSTERS.slice(0, 4));
    const wrongSize = await buildFixture(tmpDir, 'wrong-size.mkv', 'keep-wrong-size', FIVE_HOSTERS, { rowSize: 999999 });
    const wrongIdentity = await buildFixture(tmpDir, 'wrong-identity.mkv', 'keep-wrong-identity', FIVE_HOSTERS, { rowIdentity: 'v1:0:0:0:0' });
    const openJob = await buildFixture(tmpDir, 'open-job.mkv', 'keep-open-job');
    const activeUpload = await buildFixture(tmpDir, 'active-upload.mkv', 'keep-active-upload');
    const stagePath = await buildFixture(tmpDir, path.join('.mhu-mega-stage', 'b1', 'staged.mkv'), 'keep-stage');
    const dismissedFile = await buildFixture(tmpDir, 'dismissed.mkv', 'keep-dismissed');
    const tooYoung = await buildFixture(tmpDir, 'too-young.mkv', 'keep-too-young');
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-heal-outside-'));
    t.after(() => fsp.rm(outsideDir, { recursive: true, force: true }));
    const outsideFile = await buildFixture(outsideDir, 'outside.mkv', 'keep-outside');

    const baseNow = Math.max(
      missingHoster.stat.mtimeMs,
      wrongSize.stat.mtimeMs,
      wrongIdentity.stat.mtimeMs,
      openJob.stat.mtimeMs,
      activeUpload.stat.mtimeMs,
      stagePath.stat.mtimeMs,
      dismissedFile.stat.mtimeMs,
      tooYoung.stat.mtimeMs,
      outsideFile.stat.mtimeMs
    );
    const recentCompletion = await buildFixture(tmpDir, 'recent-completion.mkv', 'keep-recent-completion', FIVE_HOSTERS, {
      completedAt: baseNow + 150000
    });

    const allRows = [
      ...missingHoster.rows,
      ...wrongSize.rows,
      ...wrongIdentity.rows,
      ...openJob.rows,
      ...activeUpload.rows,
      ...stagePath.rows,
      ...dismissedFile.rows,
      ...recentCompletion.rows,
      ...tooYoung.rows,
      ...outsideFile.rows
    ];

    const healerOld = createCompletedSourceSelfHealer({
      fs,
      path,
      isEnabled: () => true,
      audit: () => true,
      journal: makeJournal(),
      now: () => baseNow + 180000,
      minAgeMs: 120000
    });

    const guardResult = await healerOld.healCandidates({
      candidates: [
        { path: missingHoster.filePath, filterMatched: true },
        { path: wrongSize.filePath, filterMatched: true },
        { path: wrongIdentity.filePath, filterMatched: true },
        { path: openJob.filePath, filterMatched: true },
        { path: activeUpload.filePath, filterMatched: true },
        { path: stagePath.filePath, filterMatched: true },
        { path: dismissedFile.filePath, filterMatched: true },
        { path: recentCompletion.filePath, filterMatched: true },
        { path: outsideFile.filePath, filterMatched: true }
      ],
      folderPath: tmpDir,
      recursive: true,
      requiredHosters: FIVE_HOSTERS,
      completionRows: allRows,
      dismissals: [{ path: dismissedFile.filePath, fileIdentity: dismissedFile.identity }],
      openQueueJobs: [{ file: openJob.filePath, status: 'preview' }],
      activePaths: [activeUpload.filePath],
      queueSnapshotFresh: true
    });

    assert.equal(guardResult.deleted.length, 0);
    const reasonByFile = new Map(guardResult.skipped.map((entry) => [entry.file, entry.reason]));
    assert.equal(reasonByFile.get(missingHoster.filePath), 'missing-hoster');
    assert.equal(reasonByFile.get(wrongSize.filePath), 'size-mismatch');
    assert.equal(reasonByFile.get(wrongIdentity.filePath), 'identity-mismatch');
    assert.equal(reasonByFile.get(openJob.filePath), 'open-queue-job');
    assert.equal(reasonByFile.get(activeUpload.filePath), 'active-upload-or-lease');
    assert.equal(reasonByFile.get(stagePath.filePath), 'protected-stage-path');
    assert.equal(reasonByFile.get(dismissedFile.filePath), 'dismissed');
    assert.equal(reasonByFile.get(recentCompletion.filePath), 'completion-too-recent');
    assert.equal(reasonByFile.get(outsideFile.filePath), 'outside-watched-folder');

    const healerYoung = createCompletedSourceSelfHealer({
      fs,
      path,
      isEnabled: () => true,
      audit: () => true,
      journal: makeJournal(),
      now: () => tooYoung.stat.mtimeMs + 60000,
      minAgeMs: 120000
    });
    const youngResult = await healerYoung.healCandidates({
      candidates: [{ path: tooYoung.filePath, filterMatched: true }],
      folderPath: tmpDir,
      recursive: false,
      requiredHosters: FIVE_HOSTERS,
      completionRows: tooYoung.rows,
      openQueueJobs: [],
      queueSnapshotFresh: true
    });
    assert.equal(youngResult.deleted.length, 0);
    assert.equal(youngResult.skipped[0].reason, 'too-young');

    const healerDisabled = createCompletedSourceSelfHealer({
      fs,
      path,
      isEnabled: () => false,
      audit: () => true,
      journal: makeJournal(),
      now: () => baseNow + 180000,
      minAgeMs: 120000
    });
    const disabledResult = await healerDisabled.healCandidates({
      candidates: [{ path: tooYoung.filePath, filterMatched: true }],
      folderPath: tmpDir,
      recursive: false,
      requiredHosters: FIVE_HOSTERS,
      completionRows: tooYoung.rows,
      openQueueJobs: [],
      queueSnapshotFresh: true
    });
    assert.equal(disabledResult.deleted.length, 0);
    assert.equal(disabledResult.skipped[0].reason, 'setting-disabled');

    const staleSnapshotResult = await healerOld.healCandidates({
      candidates: [{ path: tooYoung.filePath, filterMatched: true }],
      folderPath: tmpDir,
      recursive: false,
      requiredHosters: FIVE_HOSTERS,
      completionRows: tooYoung.rows,
      openQueueJobs: [],
      queueSnapshotFresh: false
    });
    assert.equal(staleSnapshotResult.deleted.length, 0);
    assert.equal(staleSnapshotResult.skipped[0].reason, 'queue-snapshot-unavailable');

    for (const file of [
      missingHoster.filePath,
      wrongSize.filePath,
      wrongIdentity.filePath,
      openJob.filePath,
      activeUpload.filePath,
      stagePath.filePath,
      dismissedFile.filePath,
      recentCompletion.filePath,
      tooYoung.filePath,
      outsideFile.filePath
    ]) {
      assert.equal(fs.existsSync(file), true);
    }
  });
});

describe('upload completion batches', () => {
  it('resolves each local file once per completion batch and never reuses a different path', t => {
    const jobs = Array.from({ length: 300 }, (_, i) => ({
      file: 'C:\\drop\\' + Math.floor(i / 3) + '.mkv',
      hoster: ['a', 'b', 'c'][i % 3],
      sourceCleanupRequiredHosters: ['a', 'b', 'c']
    }));
    const first = SourceCleanupPolicy.createCompletionBatch('win32');
    const resolve = t.mock.method(path.win32, 'resolve');
    try {
      for (const job of jobs.slice(0, 27)) {
        job.status = 'done';
        first(jobs, job);
      }
      assert.equal(resolve.mock.callCount(), 100);
      jobs[0].file = 'C:\\moved\\first.mkv';
      assert.deepEqual(first(jobs, jobs[0]), [jobs[0]]);
      assert.equal(resolve.mock.callCount(), 101);
      SourceCleanupPolicy.createCompletionBatch('win32')(jobs, jobs[1]);
      assert.equal(resolve.mock.callCount(), 202);
    } finally {
      resolve.mock.restore();
    }
  });

  it('matches sequential completion for current paths, aliases and tokens without admitting staged files', () => {
    const browser = {};
    vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'lib/source-cleanup-policy.js'), 'utf8'), { window: browser });
    for (const policy of [SourceCleanupPolicy, browser.SourceCleanupPolicy]) {
      const row = (id, file, token, hoster = 'a') => ({
        id, file, hoster, sourceCleanupToken: token, sourceCleanupRequiredHosters: ['a', 'b', 'c'], status: 'queued'
      });
      const jobs = [
        row('a', 'C:\\drop\\ONE.mkv', 't1'),
        row('b', 'c:/drop/./one.mkv', 't2', 'b'),
        row('c', 'C:\\elsewhere\\two.mkv', 't1', 'c'),
        row('stage', 'C:\\drop\\.mhu-mega-stage\\one.mkv', 't1'),
        row('remote', 'mega://file/F1', 't1'),
        { ...row('meta', 'C:\\drop\\ONE.mkv', 't1'), sourceType: 'mega' },
        row('other', 'C:\\drop\\other.mkv', 'other'),
        row('unnamed', '', 't1')
      ];
      const prior = structuredClone(jobs);
      const mark = policy.createCompletionBatch('win32');
      const check = (idx, expected) => {
        jobs[idx].status = prior[idx].status = 'done';
        const actual = Array.from(mark(jobs, jobs[idx]), job => job.id);
        const individual = Array.from(policy.markCompleted(prior, prior[idx], 'win32'), job => job.id);
        assert.deepEqual(actual, expected);
        assert.deepEqual(actual, individual);
        assert.deepEqual(jobs, prior);
      };
      check(0, ['a', 'b', 'c', 'unnamed']);
      check(3, []);
      check(4, []);
      check(5, []);
      for (const queue of [jobs, prior]) {
        queue[2].sourceCleanupToken = 'changed';
        queue[1].file = 'C:\\drop\\other.mkv';
        queue[5].sourceType = 'local';
        queue.push(row('added', 'C:\\drop\\OTHER.mkv', 't3', 'c'));
      }
      check(1, ['b', 'other', 'added']);
      check(0, ['a', 'meta', 'unnamed']);
      assert.deepEqual(Array.from(jobs[0].sourceCleanupCompletedHosters), ['a']);
      for (const i of [3, 4]) assert.equal(jobs[i].sourceCleanupCompletedHosters, undefined);
      assert.equal(jobs[1].sourceCleanupCompletedHosters.includes('c'), false);
      check(8, ['b', 'other', 'added']);
      assert.deepEqual(Array.from(jobs[1].sourceCleanupCompletedHosters), ['a', 'b', 'c']);
      jobs[1].file = 'mega://file/F2';
      assert.deepEqual(Array.from(policy.createCompletionBatch('win32')(jobs, jobs[1])), []);
    }
  });

  it('allows early source cleanup when a required hoster has logToFile disabled but still blocks empty links', async (t) => {
    const { hosterLogToFileEnabled } = require('../lib/log-policy');
    const mainSource = fs.readFileSync(path.join(REPO_ROOT, 'main.js'), 'utf8');
    assert.match(
      mainSource,
      /if \(shouldLogHosterToFile\(data\.hoster\)\) \{\s*appendUploadLog\(data\.hoster \|\| '', link, data\.fileName \|\| ''\);\s*\} else \{\s*debugLog\(`upload-log: skip \$\{data\.fileName\} @ \$\{data\.hoster\} \(logToFile disabled for hoster\)`\);\s*\}\s*if \(data\.jobId\) _loggedLinkJobIds\.add\(data\.jobId\);/
    );

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-logtofile-disabled-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const fileOk = path.join(tmpDir, 'episode-ok.mkv');
    const fileNoLink = path.join(tmpDir, 'episode-nolink.mkv');
    await fsp.writeFile(fileOk, Buffer.from('payload-ok'));
    await fsp.writeFile(fileNoLink, Buffer.from('payload-nolink'));

    const hosterSettings = {
      'doodstream.com': { logToFile: true },
      'voe.sx': { logToFile: true },
      'byse.sx': { logToFile: true },
      'clouddrop.cc': { logToFile: false }
    };
    const loggedLines = [];
    const loggedLinkJobIds = new Set();
    const recordDone = (jobId, hoster, link) => {
      if (!link) return;
      if (hosterLogToFileEnabled(hosterSettings, hoster)) {
        loggedLines.push(`${hoster}|${link}`);
      }
      loggedLinkJobIds.add(jobId);
    };

    const scheduler = createFakeScheduler();
    const retries = [];
    const cleanup = createSourceFileCleanup({
      fs,
      path,
      isEnabled: () => true,
      audit: () => true,
      journal: makeJournal()
    });
    const hosters = ['doodstream.com', 'voe.sx', 'byse.sx', 'clouddrop.cc'];
    await cleanup.registerGroups([
      {
        token: 'tok-ok',
        file: fileOk,
        requiredHosters: hosters,
        jobs: hosters.map((hoster) => ({ jobId: `ok-${hoster}`, hoster, status: 'pending' }))
      },
      {
        token: 'tok-nolink',
        file: fileNoLink,
        requiredHosters: hosters,
        jobs: hosters.map((hoster) => ({ jobId: `nl-${hoster}`, hoster, status: 'pending' }))
      }
    ]);

    for (const hoster of hosters) {
      recordDone(`ok-${hoster}`, hoster, `https://${hoster}/ok`);
      cleanup.settle({ token: 'tok-ok', jobId: `ok-${hoster}`, hoster, file: fileOk, status: 'done' });
      recordDone(`nl-${hoster}`, hoster, hoster === 'clouddrop.cc' ? '' : `https://${hoster}/nl`);
      cleanup.settle({ token: 'tok-nolink', jobId: `nl-${hoster}`, hoster, file: fileNoLink, status: 'done' });
    }

    assert.equal(loggedLines.some((line) => line.startsWith('clouddrop.cc|')), false);
    assert.equal(loggedLines.length, 6);

    const early = createEarlySourceCleanup({
      cleanup,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      prepare: async () => ({ queuePersisted: true, isDurable: (job) => loggedLinkJobIds.has(job.jobId) }),
      onRetry: (info) => retries.push(info)
    });

    early.request('tok-ok');
    early.request('tok-nolink');
    await scheduler.runNext();
    await waitUntil(() => !fs.existsSync(fileOk) && retries.length === 1);

    assert.equal(fs.existsSync(fileOk), false);
    assert.equal(fs.existsSync(fileNoLink), true);
    assert.equal(retries[0].token, 'tok-nolink');
    assert.equal(retries[0].reason, 'results-not-durable');
    await early.close();
  });
});
